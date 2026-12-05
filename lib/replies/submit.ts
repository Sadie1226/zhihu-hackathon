// lib/replies/submit.ts —— B8 第3项：POST /api/replies 的事务编排接缝。
// 一条真实 reply 的保存与材料处理在同一个 BEGIN IMMEDIATE 内完成：
//   - 会话在 await request.json() 读 body 期间被撤销时，锁内实时 auth 复验不通过 → 拒绝，
//     不写 reply、也不写 material（不靠已失效的初验快照放行）。
//   - 写 reply（含 duplicate 回读）之前，同一把写锁内核源归属/送达：错主人/错狗/未送达
//     一律拒绝，保护 reply 本身，不只保护材料 0 行。
//   - 显式检测材料表能力：默认 schema8 无 reply_material 时走兼容旧 reply created/duplicate
//     路径，完全不访问新表、不返回 material 字段；显式 schema10/11 能力才接材料链。
//   - 只在最外层开一次事务，内部接缝不嵌套 BEGIN。
//   - reply 成功后材料失败只落台账 failed，不回滚已保存的 reply。

import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext, type AuthContext } from '../auth/session.ts'
import {
  writeReplyInTransaction,
  guardReplySourceInTransaction,
  type ReplySource,
  type WriteReplyResult,
} from './idempotency.ts'
import { materializeReplyInTransaction, type MaterializeResult } from './material-store.ts'

export type SubmitReplyInput = {
  request: Request
  source: ReplySource
  text: string | null
  photoUrl: string | null
  /** 路由在 await request.json() 之前取到的初验快照；仅作快速拒绝，不作放行依据。 */
  initialAuth: AuthContext | null
}

export type SubmitReplyDeps = {
  now?: () => Date
  newId?: () => string
  /** A11 source/photo-policy adapter runs under this transaction before any write/replay. */
  authorizeInTransaction?: () => void
}

export type SubmitReplyResult =
  | {
      ok: true
      reply: WriteReplyResult & { kind: 'created' | 'duplicate' }
      /** 显式10/11材料表存在时出现；默认 schema8 不返回该字段。 */
      material?: MaterializeResult
    }
  | { ok: false; code: 'UNAUTHORIZED' | 'NOT_FOUND' | 'CONFLICT' }

function sameAuth(a: AuthContext | null, b: AuthContext | null): boolean {
  return !!a && !!b && a.ownerId === b.ownerId && a.tokenHash === b.tokenHash && a.namespace === b.namespace
}

/**
 * 显式材料能力检测：只有 opt-in schema10 的两张材料表都在，才允许访问材料链。
 * 默认 schema8 不假建表、不升级到 10，只查 sqlite_schema（所有 schema 都有），
 * 因此不会因读不存在的 reply_material 触发异常而回滚同一事务里的 reply。
 */
function hasReplyMaterialSchema(db: DatabaseSync): boolean {
  const names = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('reply_material', 'reply_material_processing')",
  ).all() as Array<{ name: string }>
  return names.length === 2
}

/**
 * 在单次写事务内提交回应与材料处理。调用方负责在事务外做请求体形状/字段白名单/
 * 图片归属校验；本函数负责锁内 auth 一致性、源归属/送达、reply 幂等与材料处理。
 * 任何 auth/源不一致都返回 ok:false，不写任何行。
 */
export function submitReplyInTransaction(
  db: DatabaseSync,
  input: SubmitReplyInput,
  deps: SubmitReplyDeps = {},
): SubmitReplyResult {
  if (!input.initialAuth) return { ok: false, code: 'UNAUTHORIZED' }
  db.exec('BEGIN IMMEDIATE')
  try {
    // 锁内实时复验会话：与读 body 前的初验必须完全一致（owner/tokenHash/namespace）。
    const live = resolveAuthContext(input.request, db)
    if (!sameAuth(live, input.initialAuth)) {
      db.exec('ROLLBACK')
      return { ok: false, code: 'UNAUTHORIZED' }
    }
    deps.authorizeInTransaction?.()

    // R3：写 reply 或查 duplicate 之前，同一把写锁内核源归属与送达状态。
    const guard = guardReplySourceInTransaction(db, input.source, live!)
    if (!guard.ok) {
      db.exec('ROLLBACK')
      return { ok: false, code: guard.code }
    }

    let written: WriteReplyResult
    try {
      written = writeReplyInTransaction(db, {
        source: input.source, text: input.text, photoUrl: input.photoUrl,
      }, { now: deps.now, newId: deps.newId })
    } catch (error) {
      if (deps.authorizeInTransaction) throw error
      db.exec('ROLLBACK')
      return { ok: false, code: 'CONFLICT' }
    }
    if (written.kind === 'failed') {
      db.exec('ROLLBACK')
      return { ok: false, code: 'CONFLICT' }
    }

    // R1：默认 schema8 无材料表 → 兼容旧路径，仅 reply 的真实 created/duplicate 回执，
    // 不访问 reply_material、不返回 material 字段（与审查基线 833fbd9 语义一致）。
    if (!hasReplyMaterialSchema(db)) {
      db.exec('COMMIT')
      return { ok: true, reply: written }
    }

    // 材料处理用真实保存的 reply.id；A reader 在事务内再次实时认证与复核屏蔽。
    const material = materializeReplyInTransaction(
      db,
      { request: input.request, replyId: written.reply.id },
      deps,
    )
    db.exec('COMMIT')
    return { ok: true, reply: written, material }
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (deps.authorizeInTransaction) throw error
    return { ok: false, code: 'CONFLICT' }
  }
}
