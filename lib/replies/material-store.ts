// lib/replies/material-store.ts —— B8 第3项写桥。
// 所有写操作都在调用方已开启的 BEGIN IMMEDIATE 内运行；不自行开/提交/回滚事务。
// 来源真实性与实时认证只信 A 的 readReplyMaterialSource（它在事务内以当前 Request
// 重新解析会话，返回库中原 reply、派生 dog/owner 与当前屏蔽）；不信调用方传入的
// Reply/dogId/auth。材料内容由原 reply 确定性提取，坏 JSON/屏蔽 fail closed。
//
// R2：existing 材料回读必须发生在 A reader 实时授权成功之后——错 owner/撤销 session
// 在 reader 处即被拒，拿不到材料文本或 dogId；首次/重放/唯一冲突回读走同一边界。
// R4：台账写入不再 catch 全吞；每次结果都带 ledger 状态，台账写失败可观测、可重试。
// R4 补账：授权通过后，existing/唯一冲突回读发现台账缺失时幂等补写 materialized；
// 已有台账（含 blocked/skipped/failed 等合法终态）一律不刷新 attempt/updatedAt。
// 授权被拒（NOT_FOUND：错 owner/撤销/关系屏蔽）不借 fallback 写任何他人台账。

import type { DatabaseSync } from 'node:sqlite'
import {
  readReplyMaterialSource,
  replyMaterialDto,
  ReplyMaterialContractError,
  type ReplyMaterial,
} from './material-contract.ts'
import type { ReplyMaterialProcessingReason, ReplyMaterialProcessingState } from './material-contract.ts'
import { extractReplyMaterial, isMaterialBlocked, replyMaterialId } from './material.ts'

/** 台账是否真实落盘；unrecorded 表示处理状态不可追踪、需真实重试。 */
export type LedgerState = 'recorded' | 'unrecorded'

export type MaterializeResult =
  | { kind: 'created'; material: ReplyMaterial; ledger: LedgerState }
  | { kind: 'replayed'; material: ReplyMaterial; ledger: LedgerState }
  | { kind: 'skipped'; reason: 'no-searchable-intent' | 'blocked'; ledger: LedgerState }
  | { kind: 'failed'; reason: ReplyMaterialProcessingReason; ledger: LedgerState }

export type MaterializeDeps = { now?: () => Date; newId?: () => string }

type ProcessingRow = {
  reply_id: string; dog_id: string; state: ReplyMaterialProcessingState
  reason: ReplyMaterialProcessingReason; attempt_count: number; updated_at: string
}

const nowIso = (deps: MaterializeDeps) => (deps.now?.() ?? new Date()).toISOString()

/** 读处理台账当前状态；不存在返回 null。 */
function readProcessing(db: DatabaseSync, replyId: string): ProcessingRow | null {
  const row = db.prepare('SELECT * FROM reply_material_processing WHERE reply_id = ?')
    .get(replyId) as ProcessingRow | undefined
  return row ?? null
}

/**
 * 写/更新处理台账：首次撤销的 dog_id 与 reply 不可变，attempt_count 只增不减。
 * 台账是辅助记录：写入失败不回滚已保存的 reply/materials，但如实返回 false，
 * 让调用方在回执里标记 ledger='unrecorded'，不再吞掉后仍声称持久可追踪。
 */
function recordProcessing(
  db: DatabaseSync,
  replyId: string,
  dogId: string,
  state: ReplyMaterialProcessingState,
  reason: ReplyMaterialProcessingReason,
  deps: MaterializeDeps,
): boolean {
  if (!dogId) return false // 无法确定归属时不写台账（dog_id 是外键 NOT NULL），避免污染。
  try {
    const at = nowIso(deps)
    const existing = readProcessing(db, replyId)
    if (!existing) {
      db.prepare(`INSERT INTO reply_material_processing
        (reply_id, dog_id, state, reason, attempt_count, updated_at) VALUES (?, ?, ?, ?, 1, ?)`)
        .run(replyId, dogId, state, reason, at)
      return true
    }
    db.prepare(`UPDATE reply_material_processing SET state = ?, reason = ?, attempt_count = attempt_count + 1, updated_at = ?
      WHERE reply_id = ?`).run(state, reason, at, replyId)
    return true
  } catch {
    return false
  }
}

const ledgerOf = (written: boolean): LedgerState => (written ? 'recorded' : 'unrecorded')

/**
 * R4 补账：仅在授权通过、材料确实已存在后调用。
 * 台账缺失则补写 materialized；已有任何台账都不刷新 attempt/updatedAt，原
 * material 的 id/text/dog/createdAt/revokedAt/consumed 一律不动。
 */
function ensureMaterializedLedger(
  db: DatabaseSync, replyId: string, dogId: string, deps: MaterializeDeps,
): LedgerState {
  if (readProcessing(db, replyId)) return 'recorded'
  return ledgerOf(recordProcessing(db, replyId, dogId, 'materialized', null, deps))
}

function readMaterial(db: DatabaseSync, replyId: string): ReplyMaterial | null {
  const row = db.prepare('SELECT * FROM reply_material WHERE reply_id = ?')
    .get(replyId) as Parameters<typeof replyMaterialDto>[0] | undefined
  return row ? replyMaterialDto(row) : null
}

/** 当来源读取失败时仍需给台账一个 dog_id；从 reply 派生来源，不采信调用方。 */
function dogIdFallback(db: DatabaseSync, replyId: string): string {
  const row = db.prepare(`SELECT COALESCE(i.dog_id, e.to_dog) AS dog_id FROM reply r
    LEFT JOIN invitation i ON i.id = r.invitation_id
    LEFT JOIN exchange e ON e.id = r.exchange_id WHERE r.id = ?`).get(replyId) as { dog_id?: string } | undefined
  return row?.dog_id ?? ''
}

/**
 * 在调用方事务内把一条已保存的 reply 转成 reply_material。
 * 必须在 writeReplyInTransaction 成功（created 或 duplicate）后调用，replyId 取库中真实 id。
 * R2：先用 A reader 以当前 Request/source 实时授权，再回读存量材料——重放不刷新 createdAt、
 * 不复活撤销/已消费、不换狗；材料失败只记处理台账 failed/unrecorded，不回滚已保存 reply。
 */
export function materializeReplyInTransaction(
  db: DatabaseSync,
  input: { request: Request; replyId: string },
  deps: MaterializeDeps = {},
): MaterializeResult {
  if (!db.isTransaction) throw new Error('materializeReplyInTransaction requires caller BEGIN IMMEDIATE')
  const { request, replyId } = input

  // R2：先当前 Request/source 授权。A reader 在事务内实时认证、核对 reply 归属与屏蔽；
  // 撤销 session / 错 owner / 错来源在这里被拒，拿不到材料文本与 dogId。
  let source: ReturnType<typeof readReplyMaterialSource>
  try {
    source = readReplyMaterialSource(db, request, replyId)
  } catch (error) {
    // 当前身份/源访问被拒（NOT_FOUND：无会话、错 owner、关系屏蔽、错来源）：
    // 这是 helper 自己承诺的实时授权边界，不得借 dogIdFallback 派生他人 dog 写台账——
    // 否则会把他人物料已有的 materialized 台账改成 failed 并递增 attempt。
    // 合法主人自己的坏源/主题屏蔽仍走下面 CONFLICT 分支，保留可追踪失败。
    if (error instanceof ReplyMaterialContractError && error.code === 'NOT_FOUND') {
      return { kind: 'failed', reason: 'source-unavailable', ledger: 'unrecorded' }
    }
    const dog = dogIdFallback(db, replyId)
    // A reader 对 CONFLICT 只给中文 detail：只有“命中当前屏蔽规则”是正常跳过；
    // 未送达、坏 JSON、坏屏蔽规则都属于来源不可核验，固定台账 reason=source-unavailable。
    const blockedConflict =
      error instanceof ReplyMaterialContractError &&
      error.code === 'CONFLICT' &&
      error.message.includes('命中当前屏蔽规则')
    if (blockedConflict) {
      const written = recordProcessing(db, replyId, dog, 'skipped', 'blocked', deps)
      return { kind: 'skipped', reason: 'blocked', ledger: ledgerOf(written) }
    }
    const written = recordProcessing(db, replyId, dog, 'failed', 'source-unavailable', deps)
    return { kind: 'failed', reason: 'source-unavailable', ledger: ledgerOf(written) }
  }
  const dogId = source.dogId

  // 授权通过后才回读真实存量：重放返回库中存量，不写、不刷新时间、不复活撤销/已消费、不换狗。
  const existing = readMaterial(db, replyId)
  if (existing) {
    // R4 补账：material 在但台账缺失（上次 ledger INSERT 真失败）时幂等补回；
    // 已有台账不刷新。材料本体与撤销/消费字段一律不动。
    return {
      kind: 'replayed', material: existing,
      ledger: ensureMaterializedLedger(db, replyId, existing.dogId, deps),
    }
  }

  const extracted = extractReplyMaterial(source.reply.text)
  if (!extracted) {
    const written = recordProcessing(db, replyId, dogId, 'skipped', 'no-searchable-intent', deps)
    return { kind: 'skipped', reason: 'no-searchable-intent', ledger: ledgerOf(written) }
  }
  if (isMaterialBlocked(extracted.text, source.blockedTopics)) {
    const written = recordProcessing(db, replyId, dogId, 'skipped', 'blocked', deps)
    return { kind: 'skipped', reason: 'blocked', ledger: ledgerOf(written) }
  }

  const id = deps.newId?.() ?? replyMaterialId(replyId)
  const createdAt = nowIso(deps)
  try {
    db.prepare(`INSERT INTO reply_material
      (id, reply_id, dog_id, text, category, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, replyId, dogId, extracted.text, extracted.category, createdAt)
  } catch {
    // 并发同 reply 抢写：回读真实存量，绝不换狗或覆盖；其它插入失败记为写失败。
    const raced = readMaterial(db, replyId)
    if (raced) {
      // 与 existing 同一恢复边界：只补缺失台账，不刷新已有 attempt/updatedAt、不换狗。
      return {
        kind: 'replayed', material: raced,
        ledger: ensureMaterializedLedger(db, replyId, raced.dogId, deps),
      }
    }
    const written = recordProcessing(db, replyId, dogId, 'failed', 'write-failed', deps)
    return { kind: 'failed', reason: 'write-failed', ledger: ledgerOf(written) }
  }
  const written = recordProcessing(db, replyId, dogId, 'materialized', null, deps)
  return {
    kind: 'created',
    material: replyMaterialDto(
      db.prepare('SELECT * FROM reply_material WHERE reply_id = ?').get(replyId) as Parameters<typeof replyMaterialDto>[0],
    ),
    ledger: ledgerOf(written),
  }
}
