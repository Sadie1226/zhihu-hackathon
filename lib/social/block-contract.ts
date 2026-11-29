import type { DatabaseSync } from 'node:sqlite'
import type { BlockPartnerErrorCode, BlockPartnerReceipt } from '../../contracts/closeout.ts'
import { resolveAuthContext } from '../auth/session.ts'
import type { AuthContext } from '../auth/session.ts'

export class PartnerBlockError extends Error {
  readonly code: BlockPartnerErrorCode
  constructor(code: BlockPartnerErrorCode, detail: string) {
    super(detail)
    this.name = 'PartnerBlockError'
    this.code = code
  }
}

const missing = (): never => { throw new PartnerBlockError('NOT_FOUND', '这条记录不在这里') }
const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 &&
  id.length <= 512 && id === id.trim() && ![...id].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
const orderedPair = (a: string, b: string) =>
  [a, b].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')))

export type BlockPartnerInput = { request: Request; dogId: string; exchangeId: string }
export type BlockPartnerService = (db: DatabaseSync, input: BlockPartnerInput) => BlockPartnerReceipt
type SourceIdentity = Readonly<{ fromDog: string; toDog: string; deliveredAt: string }>
export type PartnerBlockAttempt = Readonly<BlockPartnerInput & { initialAuth: AuthContext; initialSource: SourceIdentity }>
export type AuthorizedPartnerBlock = {
  dogId: string; partnerDogId: string; sourceExchangeId: string
  dogA: string; dogB: string; storage: 'relation' | 'compatibility'
  existing: BlockPartnerReceipt | null
}

/** D calls before BEGIN. Retain the same original Request through the lock. */
export function preparePartnerBlock(db: DatabaseSync, input: BlockPartnerInput): PartnerBlockAttempt {
  if (!validId(input.dogId) || !validId(input.exchangeId)) return missing()
  const initialAuth = resolveAuthContext(input.request, db)
  if (!initialAuth) return missing()
  const initialSource = readOwnedSource(db, input, initialAuth)
  return Object.freeze({ ...input, initialAuth: Object.freeze(initialAuth), initialSource: Object.freeze(initialSource) })
}

function readOwnedSource(db: DatabaseSync, input: BlockPartnerInput, auth: AuthContext): SourceIdentity {
  const source = db.prepare(`SELECT e.from_dog,e.to_dog,e.delivered_at FROM exchange e
    JOIN dog actor ON actor.id=e.to_dog JOIN dog peer ON peer.id=e.from_dog
    WHERE e.id=? AND actor.id=? AND actor.owner_id=? AND actor.is_sample=0`)
    .get(input.exchangeId, input.dogId, auth.ownerId)
  if (!source || typeof source.delivered_at !== 'string') return missing()
  return { fromDog: String(source.from_dog), toDog: String(source.to_dog), deliveredAt: source.delivered_at }
}

function compatibilityAvailable(db: DatabaseSync): boolean {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
  const present = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='partner_block'").get()
  if ((version >= 11) !== present) throw new Error('Partner block schema/application capability mismatch')
  return present
}

/** Shared read primitive for A-04; not wired into old readers in this batch. */
export function readPartnerBlock(db: DatabaseSync, a: string, b: string): { blockedAt: string } | null {
  const [lo, hi] = orderedPair(a, b)
  const relation = db.prepare('SELECT is_blocked,blocked_at FROM relation WHERE dog_a=? AND dog_b=?')
    .get(lo, hi)
  const compatibility = compatibilityAvailable(db)
    ? db.prepare('SELECT blocked_at FROM partner_block WHERE dog_a=? AND dog_b=?').get(lo, hi) : undefined
  const times: string[] = []
  if (Number(relation?.is_blocked) === 1) times.push(String(relation?.blocked_at ?? ''))
  if (compatibility) times.push(String(compatibility.blocked_at))
  if (times.some(at => !Number.isFinite(Date.parse(at)))) throw new Error('Invalid partner block timestamp')
  if (!times.length) return null
  // Preserve the first receipt if a later real encounter relation was added.
  times.sort((x, y) => Date.parse(x) - Date.parse(y))
  return { blockedAt: times[0] }
}

/** D calls inside its single BEGIN IMMEDIATE, before duplicate handling or write. */
export function authorizePartnerBlockInTransaction(db: DatabaseSync, attempt: PartnerBlockAttempt): AuthorizedPartnerBlock {
  if (!db.isTransaction) throw new Error('Partner block authorization requires a transaction')
  const current = resolveAuthContext(attempt.request, db)
  const original = attempt.initialAuth
  if (!current || current.ownerId !== original.ownerId || current.tokenHash !== original.tokenHash ||
      current.namespace !== original.namespace) return missing()
  // Raw source lookup deliberately bypasses visible lists: a hidden source still authorizes a retry.
  const source = readOwnedSource(db, attempt, current)
  if (source.fromDog !== attempt.initialSource.fromDog || source.toDog !== attempt.initialSource.toDog ||
      source.deliveredAt !== attempt.initialSource.deliveredAt) return missing()
  const partnerDogId = source.fromDog
  if (partnerDogId === attempt.dogId) throw new PartnerBlockError('CONFLICT', '不能屏蔽自己')
  const [dogA, dogB] = orderedPair(attempt.dogId, partnerDogId)
  const relation = db.prepare('SELECT 1 FROM relation WHERE dog_a=? AND dog_b=?').get(dogA, dogB)
  if (!relation && !compatibilityAvailable(db)) {
    throw new PartnerBlockError('CONFLICT', '此版本尚未启用旧来信屏蔽兼容，请使用已验收的升级版本')
  }
  const prior = readPartnerBlock(db, dogA, dogB)
  return { dogId: attempt.dogId, partnerDogId, sourceExchangeId: attempt.exchangeId, dogA, dogB,
    storage: relation ? 'relation' : 'compatibility',
    existing: prior ? { dogId: attempt.dogId, partnerDogId, blocked: true, blockedAt: prior.blockedAt } : null }
}
