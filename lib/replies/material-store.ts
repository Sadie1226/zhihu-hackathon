// lib/replies/material-store.ts —— B8 第3项写桥。
// 所有写操作都在调用方已开启的 BEGIN IMMEDIATE 内运行；不自行开/提交/回滚事务。
// 来源真实性与实时认证只信 A 的 readReplyMaterialSource（它在事务内以当前 Request
// 重新解析会话，返回库中原 reply、派生 dog/owner 与当前屏蔽）；不信调用方传入的
// Reply/dogId/auth。材料内容由原 reply 确定性提取，坏 JSON/屏蔽 fail closed。

import type { DatabaseSync } from 'node:sqlite'
import {
  readReplyMaterialSource,
  replyMaterialDto,
  ReplyMaterialContractError,
  type ReplyMaterial,
} from './material-contract.ts'
import type { ReplyMaterialProcessingReason, ReplyMaterialProcessingState } from './material-contract.ts'
import { extractReplyMaterial, isMaterialBlocked, replyMaterialId } from './material.ts'

export type MaterializeResult =
  | { kind: 'created'; material: ReplyMaterial }
  | { kind: 'replayed'; material: ReplyMaterial }
  | { kind: 'skipped'; reason: 'no-searchable-intent' | 'blocked' }
  | { kind: 'failed'; reason: ReplyMaterialProcessingReason }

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
 * 台账是辅助记录：任何写入失败都静默吞掉，绝不让它回滚已保存的 reply/materials。
 */
function recordProcessing(
  db: DatabaseSync,
  replyId: string,
  dogId: string,
  state: ReplyMaterialProcessingState,
  reason: ReplyMaterialProcessingReason,
  deps: MaterializeDeps,
): void {
  if (!dogId) return // 无法确定归属时不写台账（dog_id 是外键 NOT NULL），避免污染。
  try {
    const at = nowIso(deps)
    const existing = readProcessing(db, replyId)
    if (!existing) {
      db.prepare(`INSERT INTO reply_material_processing
        (reply_id, dog_id, state, reason, attempt_count, updated_at) VALUES (?, ?, ?, ?, 1, ?)`)
        .run(replyId, dogId, state, reason, at)
      return
    }
    db.prepare(`UPDATE reply_material_processing SET state = ?, reason = ?, attempt_count = attempt_count + 1, updated_at = ?
      WHERE reply_id = ?`).run(state, reason, at, replyId)
  } catch {
    // 台账写入约束失败（如未送达 exchange 的来源触发器）不能影响主流程。
  }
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
 * 材料失败只记处理台账的 failed、不回滚已保存的 reply；重放不刷新 createdAt、不复活撤销记录。
 */
export function materializeReplyInTransaction(
  db: DatabaseSync,
  input: { request: Request; replyId: string },
  deps: MaterializeDeps = {},
): MaterializeResult {
  if (!db.isTransaction) throw new Error('materializeReplyInTransaction requires caller BEGIN IMMEDIATE')
  const { request, replyId } = input

  // 已有真实材料：重放返回库中存量，不写、不刷新时间、不复活撤销/已消费、不换狗。
  const existing = readMaterial(db, replyId)
  if (existing) return { kind: 'replayed', material: existing }

  // 来源真实性与实时认证：只信 A 的 reader；NOT_FOUND=错归属/来源失效，CONFLICT=未送达/坏 JSON/屏蔽。
  let source: ReturnType<typeof readReplyMaterialSource>
  try {
    source = readReplyMaterialSource(db, request, replyId)
  } catch (error) {
    const dog = dogIdFallback(db, replyId)
    // A reader 对 CONFLICT 只给中文 detail：只有“命中当前屏蔽规则”是正常跳过；
    // 未送达、坏 JSON、坏屏蔽规则都属于来源不可核验，固定台账 reason=source-unavailable。
    // 不再把所有 CONFLICT 一律记成 blocked，避免把来源失效伪装成屏蔽跳过。
    const blockedConflict =
      error instanceof ReplyMaterialContractError &&
      error.code === 'CONFLICT' &&
      error.message.includes('命中当前屏蔽规则')
    if (blockedConflict) {
      recordProcessing(db, replyId, dog, 'skipped', 'blocked', deps)
      return { kind: 'skipped', reason: 'blocked' }
    }
    recordProcessing(db, replyId, dog, 'failed', 'source-unavailable', deps)
    return { kind: 'failed', reason: 'source-unavailable' }
  }
  const dogId = source.dogId

  const extracted = extractReplyMaterial(source.reply.text)
  if (!extracted) {
    recordProcessing(db, replyId, dogId, 'skipped', 'no-searchable-intent', deps)
    return { kind: 'skipped', reason: 'no-searchable-intent' }
  }
  if (isMaterialBlocked(extracted.text, source.blockedTopics)) {
    recordProcessing(db, replyId, dogId, 'skipped', 'blocked', deps)
    return { kind: 'skipped', reason: 'blocked' }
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
      recordProcessing(db, replyId, raced.dogId, 'materialized', null, deps)
      return { kind: 'replayed', material: raced }
    }
    recordProcessing(db, replyId, dogId, 'failed', 'write-failed', deps)
    return { kind: 'failed', reason: 'write-failed' }
  }
  recordProcessing(db, replyId, dogId, 'materialized', null, deps)
  return { kind: 'created', material: replyMaterialDto(
    db.prepare('SELECT * FROM reply_material WHERE reply_id = ?').get(replyId) as Parameters<typeof replyMaterialDto>[0],
  ) }
}
