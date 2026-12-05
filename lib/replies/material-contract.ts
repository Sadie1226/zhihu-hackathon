import type { DatabaseSync } from 'node:sqlite'
import type { InterestCategory, Reply } from '../../contracts/types.ts'
import { resolveAuthContext } from '../auth/session.ts'
import { replyDto } from './idempotency.ts'
import type { ReplyCore } from './idempotency.ts'
import { readPartnerBlock } from '../social/block-contract.ts'
import { giftHiddenByTopics } from '../social/gift-visibility.ts'

export class ReplyMaterialContractError extends Error {
 readonly code: 'NOT_FOUND' | 'CONFLICT'
 constructor(code: 'NOT_FOUND' | 'CONFLICT', detail: string) { super(detail); this.code = code }
}
export type ReplyMaterial = {
 id: string; replyId: string; dogId: string; text: string; category: InterestCategory
 createdAt: string; revokedAt: string | null; consumedTripId: string | null; consumedAt: string | null
}
export type ReplyMaterialRow = {
 id: string; reply_id: string; dog_id: string; text: string; category: InterestCategory
 created_at: string; revoked_at: string | null; consumed_trip_id: string | null; consumed_at: string | null
}
export function replyMaterialDto(row: ReplyMaterialRow): ReplyMaterial {
 return { id: row.id, replyId: row.reply_id, dogId: row.dog_id, text: row.text, category: row.category,
  createdAt: row.created_at, revokedAt: row.revoked_at, consumedTripId: row.consumed_trip_id, consumedAt: row.consumed_at }
}
export type ReplyMaterialSource = { reply: Reply; dogId: string; ownerId: string; blockedTopics: string[] }
const missing = (): never => { throw new ReplyMaterialContractError('NOT_FOUND', '这条记录不在这里') }
const conflict = (detail: string): never => { throw new ReplyMaterialContractError('CONFLICT', detail) }
const key = (value: string) => value.normalize('NFKC').toLocaleLowerCase('zh-CN')
function blocked(topics: string[], ...values: (string | null)[]): boolean {
 return topics.some(topic => topic.trim() && values.some(value => value !== null && key(value).includes(key(topic.trim()))))
}
function topics(raw: unknown): string[] {
 if (typeof raw !== 'string') return conflict('屏蔽规则不可核验')
 let value: unknown
 try { value = JSON.parse(raw) } catch { return conflict('屏蔽规则不可核验') }
 if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return conflict('屏蔽规则不可核验')
 return value as string[]
}
/**
 * Resolve only persisted source truth and live authentication under the caller's
 * BEGIN IMMEDIATE. No trusted-looking Reply/dogId/auth snapshot input is accepted.
 * B must call again in its material write transaction, including duplicate retries.
 */
export function readReplyMaterialSource(db: DatabaseSync, request: Request, replyId: string): ReplyMaterialSource {
 if (!db.isTransaction) return conflict('需要调用方写事务内复验')
 const auth = resolveAuthContext(request, db)
 if (!auth) return missing()
 return readReplyMaterialSourceForOwner(db, auth.ownerId, replyId)
}
/** Trusted server owner scope only. HTTP callers must use the original Request wrapper above. */
export function readReplyMaterialSourceForOwner(db: DatabaseSync, ownerId: string, replyId: string): ReplyMaterialSource {
 if (!db.isTransaction) return conflict('需要调用方写事务内复验')
 if (!ownerId) return missing()
 const row = db.prepare('SELECT * FROM reply WHERE id=?').get(replyId) as ReplyCore | undefined
 if (!row || Boolean(row.invitation_id) === Boolean(row.exchange_id)) return missing()
 let dogId: string
 let sourceTexts: (string | null)[]
 let peerId: string | null = null
 let exchangeSource: { id: string; kind: string; to_dog: string; from_dog: string; delivered_at: string | null; payload: string } | null = null
 if (row.invitation_id) {
  const source = db.prepare(`SELECT i.dog_id,i.text,i.based_on_find_id,f.title,f.excerpt,t.dog_id AS find_dog
   FROM invitation i LEFT JOIN find f ON f.id=i.based_on_find_id LEFT JOIN trip t ON t.id=f.trip_id WHERE i.id=?`)
   .get(row.invitation_id) as { dog_id: string; text: string; based_on_find_id: string | null; title: string | null; excerpt: string | null; find_dog: string | null } | undefined
  if (!source || (source.based_on_find_id !== null && source.find_dog !== source.dog_id)) return missing()
  dogId = source.dog_id
  sourceTexts = [source.text, source.title, source.excerpt]
 } else {
  const source = db.prepare('SELECT id,kind,to_dog,from_dog,delivered_at,payload FROM exchange WHERE id=?').get(row.exchange_id!) as
   { id: string; kind: string; to_dog: string; from_dog: string; delivered_at: string | null; payload: string } | undefined
  if (!source) return missing()
  dogId = source.to_dog; peerId = source.from_dog
  exchangeSource = source
  sourceTexts = []
 }
 const dog = db.prepare('SELECT owner_id,blocked_topics,is_sample FROM dog WHERE id=?').get(dogId) as
  { owner_id: string | null; blocked_topics: string | null; is_sample: number } | undefined
 if (!dog || dog.owner_id !== ownerId || dog.is_sample !== 0) return missing()
 if (exchangeSource) {
  if (!exchangeSource.delivered_at) return conflict('这条交换还没送达')
  // Material creation and every later prepare/confirm/consume recheck use the
  // same current gift visibility as mailbox, journal, reply and photo reads.
  let payload: unknown
  try { payload = JSON.parse(exchangeSource.payload) } catch { return conflict('来源内容不可核验') }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return conflict('来源内容不可核验')
  if (giftHiddenByTopics(db, { ...exchangeSource, fromDog: exchangeSource.from_dog, toDog: exchangeSource.to_dog })) return missing()
  const data = payload as Record<string, unknown>
  sourceTexts = ['findTitle','findExcerpt','giftName','note','line','message'].map(name => data[name]).filter((value): value is string => typeof value === 'string')
 }
 const blockedTopics = topics(dog.blocked_topics)
 if (peerId) {
  if (readPartnerBlock(db, dogId, peerId)) return missing()
  // A block follows both owners, even if either owner has another dog.
  const denied = db.prepare(`SELECT 1 FROM relation r JOIN dog a ON a.id=r.dog_a JOIN dog b ON b.id=r.dog_b
   JOIN dog peer ON peer.id=? WHERE r.is_blocked=1 AND (
    ((a.id=? OR a.owner_id=?) AND (b.id=peer.id OR (peer.owner_id IS NOT NULL AND b.owner_id=peer.owner_id))) OR
    ((b.id=? OR b.owner_id=?) AND (a.id=peer.id OR (peer.owner_id IS NOT NULL AND a.owner_id=peer.owner_id)))) LIMIT 1`)
   .get(peerId, dogId, ownerId, dogId, ownerId)
  if (denied) return missing()
 }
 if (blocked(blockedTopics, row.text, ...sourceTexts)) return conflict('回应材料命中当前屏蔽规则')
 return { reply: replyDto(row), dogId, ownerId, blockedTopics }
}
/** Object-form alias for consumers that prefer an explicit scope argument. */
export function resolveReplyMaterialSource(db: DatabaseSync, input: { request: Request; replyId: string }): ReplyMaterialSource {
 return readReplyMaterialSource(db, input.request, input.replyId)
}


export type ReplyMaterialProcessingState = 'pending' | 'skipped' | 'failed' | 'materialized'
export type ReplyMaterialProcessingReason = 'no-searchable-intent' | 'blocked' | 'write-failed' | 'source-unavailable' | null
export type ReplyMaterialProcessing = {
 replyId: string; dogId: string; state: ReplyMaterialProcessingState; reason: ReplyMaterialProcessingReason
 attemptCount: number; updatedAt: string
}
