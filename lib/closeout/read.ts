import type { DatabaseSync } from 'node:sqlite'
import { giftHiddenByTopics } from '../social/gift-visibility.ts'
import type { AuthContext } from '../auth/session.ts'
import type { Exchange, ExchangeKind, PublicDogSummary, Relation, Reply } from '../../contracts/types.ts'
import type { CloseoutExchange, CloseoutMailboxResponse, PartnerListResponse, ReplyReadResponse, ReplySource } from '../../contracts/closeout.ts'
import { parseStoredAssembly } from '../../contracts/assembly.ts'
import { decodeMailboxPayload } from '../mailbox/service.ts'
import type { InboxFilter } from '../mailbox/service.ts'
import { replyDto } from '../replies/idempotency.ts'
import type { ReplyCore } from '../replies/idempotency.ts'
import {
  authorizedExchange, blockedPair, currentAuth, ownDog, privateFailure, privateHeaders,
  readSnapshot, unavailable,
} from './access.ts'

type ExchangeRow = {
  id: string; fromDog: string; toDog: string; kind: ExchangeKind; payload: string
  deliverAfterTripSeq: number; createdAt: string; deliveredAt: string | null
  repliedAt: string | null; readAt: string | null
}
const columns = `e.id,e.from_dog AS fromDog,e.to_dog AS toDog,e.kind,e.payload,
  e.deliver_after_trip_seq AS deliverAfterTripSeq,e.created_at AS createdAt,
  e.delivered_at AS deliveredAt,e.replied_at AS repliedAt,e.read_at AS readAt`

/** A bound endpoint replaces a private upload path only in the current DTO. */
export function projectCloseoutExchange(exchange: Exchange, direction: 'in' | 'out'): CloseoutExchange {
  const payload = exchange.payload.kind === 'gift' && exchange.payload.imagePath?.startsWith('/uploads/')
    ? { ...exchange.payload, imagePath: `/api/exchanges/${encodeURIComponent(exchange.id)}/photo` }
    : exchange.payload
  return { ...exchange, payload, visibility: direction === 'out' ? 'own-outgoing' : 'arrived' }
}

function exchangeProjection(row: ExchangeRow, direction: 'in' | 'out'): CloseoutExchange {
  const { payload, ...metadata } = row
  // Deliberately do not parse or return private payload before arrival.
  if (direction === 'in' && row.deliveredAt === null) return { ...metadata, visibility: 'sealed' }
  return projectCloseoutExchange({ ...metadata, payload: decodeMailboxPayload(row.kind, payload) }, direction)
}

function mailboxRows(db: DatabaseSync, dogId: string, direction: 'in' | 'out'): ExchangeRow[] {
  const side = direction === 'in' ? 'to_dog' : 'from_dog'
  return db.prepare(`SELECT ${columns} FROM exchange e WHERE e.${side}=?
    ORDER BY e.created_at DESC,e.id DESC`).all(dogId) as ExchangeRow[]
}

function visibleRows(db: DatabaseSync, dogId: string, direction: 'in' | 'out'): ExchangeRow[] {
  return mailboxRows(db, dogId, direction).filter(row => !blockedPair(db, row.fromDog, row.toDog) && !giftHiddenByTopics(db, row))
}

function unreadTotal(rows: ExchangeRow[]): CloseoutMailboxResponse['unread'] {
  return { unread: rows.filter(row => row.deliveredAt !== null && row.readAt === null).length,
    scope: 'all-visible-incoming' }
}

export function readCloseoutInbox(db: DatabaseSync, request: Request, dogId: string,
  filter: InboxFilter = 'all'): CloseoutMailboxResponse {
  return readSnapshot(db, () => {
    const auth = currentAuth(db, request)
    ownDog(db, dogId, auth)
    const rows = visibleRows(db, dogId, 'in')
    const filtered = filter === 'all' ? rows : rows.filter(row => filter === 'onTheWay'
      ? row.deliveredAt === null : row.deliveredAt !== null)
    return { exchanges: filtered.map(row => exchangeProjection(row, 'in')), unread: unreadTotal(rows) }
  })
}

export function readCloseoutOutbox(db: DatabaseSync, request: Request, dogId: string): CloseoutMailboxResponse {
  return readSnapshot(db, () => {
    const auth = currentAuth(db, request)
    ownDog(db, dogId, auth)
    return { exchanges: visibleRows(db, dogId, 'out').map(row => exchangeProjection(row, 'out')),
      unread: unreadTotal(visibleRows(db, dogId, 'in')) }
  })
}

function checkedReply(row: ReplyCore): Reply {
  if (typeof row.id !== 'string' || !row.id || typeof row.created_at !== 'string' ||
      !Number.isFinite(Date.parse(row.created_at)) ||
      !['text', 'photo', 'both'].includes(row.kind) ||
      (row.text !== null && typeof row.text !== 'string') ||
      (row.photo_url !== null && typeof row.photo_url !== 'string')) throw new Error('Invalid stored Reply')
  const reply = replyDto(row)
  return { ...reply, photoUrl: reply.photoUrl === null ? null : `/api/replies/${encodeURIComponent(reply.id)}/photo` }
}

function authorizeInvitation(db: DatabaseSync, auth: AuthContext, id: string): void {
  if (!db.prepare(`SELECT 1 FROM invitation i JOIN dog d ON d.id=i.dog_id
    WHERE i.id=? AND d.owner_id=? AND d.is_sample=0`).get(id, auth.ownerId)) unavailable()
}

export function readPrivateReply(db: DatabaseSync, request: Request, source: ReplySource): ReplyReadResponse {
  return readSnapshot(db, () => {
    const auth = currentAuth(db, request)
    if (source.kind === 'exchange') authorizedExchange(db, auth, source.id, 'participant', true)
    else authorizeInvitation(db, auth, source.id)
    const column = source.kind === 'exchange' ? 'exchange_id' : 'invitation_id'
    const row = db.prepare(`SELECT * FROM reply WHERE ${column}=?`).get(source.id) as ReplyCore | undefined
    if (row && (source.kind === 'exchange' ? row.exchange_id !== source.id || row.invitation_id !== null
      : row.invitation_id !== source.id || row.exchange_id !== null)) throw new Error('Invalid Reply source')
    return { source, reply: row ? checkedReply(row) : null }
  })
}

function time(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('Invalid relation time')
  return value
}

export function readCloseoutRelations(db: DatabaseSync, request: Request, dogId: string): PartnerListResponse {
  return readSnapshot(db, () => {
    ownDog(db, dogId, currentAuth(db, request))
    const rows = db.prepare(`SELECT r.id,r.dog_a,r.dog_b,r.first_met_at,r.last_met_at,r.met_count,
      r.is_blocked,r.blocked_at,p.id AS peer_id,p.name,p.assembly,p.is_sample
      FROM relation r JOIN dog p ON p.id=CASE WHEN r.dog_a=? THEN r.dog_b ELSE r.dog_a END
      WHERE r.dog_a=? OR r.dog_b=? ORDER BY julianday(r.last_met_at) DESC,r.id DESC`)
      .all(dogId, dogId, dogId)
    const relations: PartnerListResponse['relations'] = []
    for (const row of rows) {
      const a = String(row.dog_a), b = String(row.dog_b)
      if (blockedPair(db, a, b)) continue
      if (typeof row.peer_id !== 'string' || !row.peer_id ||
          (row.name !== null && typeof row.name !== 'string') ||
          typeof row.assembly !== 'string' || ![0, 1].includes(Number(row.is_sample)) ||
          !Number.isSafeInteger(row.met_count) || Number(row.met_count) < 1) throw new Error('Invalid relation record')
      const relation: Relation = { id: String(row.id), dogA: a, dogB: b,
        firstMetAt: time(row.first_met_at), lastMetAt: time(row.last_met_at), metCount: Number(row.met_count),
        isBlocked: false, blockedAt: null }
      const otherDog: PublicDogSummary = { id: row.peer_id, name: row.name,
        assembly: parseStoredAssembly(row.assembly), isSample: Number(row.is_sample) === 1 }
      relations.push({ relation, otherDog, snapshot: null })
    }
    return { relations }
  })
}

function validRead(request: Request, id: string): void {
  if (request.method !== 'GET' || !id || id !== id.trim() || new URL(request.url).search ||
      [...id].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) unavailable()
}
export function handlePrivateReplyRead(request: Request, source: ReplySource, getDatabase: () => DatabaseSync): Response {
  try {
    validRead(request, source.id)
    return Response.json(readPrivateReply(getDatabase(), request, source), { headers: privateHeaders })
  } catch (error) { return privateFailure(error) }
}
export function handleRelationsRead(request: Request, dogId: string, getDatabase: () => DatabaseSync): Response {
  try {
    validRead(request, dogId)
    return Response.json(readCloseoutRelations(getDatabase(), request, dogId), { headers: privateHeaders })
  } catch (error) { return privateFailure(error) }
}
