// lib/replies/submit.ts —— B8 第3项：POST /api/replies 的事务编排接缝。
// 一条真实 reply 的保存与材料处理在同一个 BEGIN IMMEDIATE 内完成，天然满足：
//   - 会话在 await request.json() 读 body 期间被撤销时，锁内实时 auth 复验不通过 → 拒绝，
//     不写 reply、也不写 material（不靠已过期的初验快照放行）。
//   - 只在最外层开一次事务，内部 writeReplyInTransaction / materializeReplyInTransaction
//     都要求调用方已开事务，绝不嵌套 BEGIN。
//   - reply 成功后材料失败只落台账 failed，不回滚已保存的 reply。

import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext, type AuthContext } from '../auth/session.ts'
import { writeReplyInTransaction, type ReplySource, type WriteReplyResult } from './idempotency.ts'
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
}

export type SubmitReplyResult =
  | { ok: true; reply: WriteReplyResult & { kind: 'created' | 'duplicate' }; material: MaterializeResult }
  | { ok: false; code: 'UNAUTHORIZED' | 'NOT_FOUND' | 'CONFLICT' }

function sameAuth(a: AuthContext | null, b: AuthContext | null): boolean {
  return !!a && !!b && a.ownerId === b.ownerId && a.tokenHash === b.tokenHash && a.namespace === b.namespace
}

/**
 * 在单次写事务内提交回应与材料处理。调用方负责在事务外做请求体形状/字段白名单/
 * 图片归属校验；本函数负责锁内 auth 一致性、来源归属（交由 A reader 与写前校验）、
 * reply 幂等与材料处理。任何 auth 不一致都返回 ok:false，不写任何行。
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

    let written: WriteReplyResult
    try {
      written = writeReplyInTransaction(db, {
        source: input.source, text: input.text, photoUrl: input.photoUrl,
      }, deps)
    } catch {
      db.exec('ROLLBACK')
      return { ok: false, code: 'CONFLICT' }
    }
    if (written.kind === 'failed') {
      db.exec('ROLLBACK')
      return { ok: false, code: 'CONFLICT' }
    }

    // 材料处理用真实保存的 reply.id；A reader 在事务内再次实时认证与复核屏蔽。
    const material = materializeReplyInTransaction(
      db,
      { request: input.request, replyId: written.reply.id },
      deps,
    )
    db.exec('COMMIT')
    return { ok: true, reply: written, material }
  } catch {
    if (db.isTransaction) db.exec('ROLLBACK')
    return { ok: false, code: 'CONFLICT' }
  }
}
