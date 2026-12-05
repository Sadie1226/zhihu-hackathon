import type { DatabaseSync } from 'node:sqlite'
import { giftHiddenByTopics } from '../social/gift-visibility.ts'
import { resolveAuthContext } from '../auth/session.ts'
import type { AuthContext } from '../auth/session.ts'
import { readPartnerBlock } from '../social/block-contract.ts'
import { TripError } from '../trips/service.ts'

export const unavailable = (): never => { throw new TripError('NOT_FOUND', '这条记录不在这里') }
export function closeoutDatabase(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 11
}
export function blockedPair(db: DatabaseSync, a: string, b: string): boolean {
  return readPartnerBlock(db, a, b) !== null
}
export function currentAuth(db: DatabaseSync, request: Request): AuthContext {
  return resolveAuthContext(request, db) ?? unavailable()
}
export function sameAuth(a: AuthContext, b: AuthContext): boolean {
  return a.ownerId === b.ownerId && a.tokenHash === b.tokenHash && a.namespace === b.namespace
}
export function ownDog(db: DatabaseSync, dogId: string, auth: AuthContext): void {
  if (!db.prepare('SELECT 1 FROM dog WHERE id=? AND owner_id=? AND is_sample=0').get(dogId, auth.ownerId)) unavailable()
}
export function readSnapshot<T>(db: DatabaseSync, action: () => T): T {
  if (db.isTransaction) return action()
  db.exec('BEGIN')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
export type ExchangeSource = {
  id: string; from_dog: string; to_dog: string; delivered_at: string | null
  from_owner: string | null; to_owner: string | null; kind: string; payload: string
}
/** Raw source authorization, not a visible-list lookup. No private fields returned by a route directly. */
export function authorizedExchange(db: DatabaseSync, auth: AuthContext, id: string,
  mode: 'participant' | 'recipient' = 'participant', requireArrival = true): ExchangeSource {
  const row = db.prepare(`SELECT e.id,e.from_dog,e.to_dog,e.delivered_at,e.kind,e.payload,
    sender.owner_id AS from_owner,receiver.owner_id AS to_owner FROM exchange e
    JOIN dog sender ON sender.id=e.from_dog JOIN dog receiver ON receiver.id=e.to_dog WHERE e.id=?`)
    .get(id) as ExchangeSource | undefined
  if (!row || (mode === 'recipient' ? row.to_owner !== auth.ownerId :
      row.from_owner !== auth.ownerId && row.to_owner !== auth.ownerId) ||
      (requireArrival && row.delivered_at === null) || blockedPair(db, row.from_dog, row.to_dog) ||
      giftHiddenByTopics(db, { ...row, fromDog: row.from_dog, toDog: row.to_dog })) return unavailable()
  return row
}
export const privateHeaders = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
export function privateFailure(error: unknown): Response {
  if (error instanceof TripError) return Response.json({ code: error.code, detail: error.message, retriable: false },
    { status: error.code === 'NOT_FOUND' ? 404 : 409, headers: privateHeaders })
  return Response.json({ code: 'NETWORK', detail: '这次没读到，可以再试一次', retriable: true },
    { status: 503, headers: privateHeaders })
}
