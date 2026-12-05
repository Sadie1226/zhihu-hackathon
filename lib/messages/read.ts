import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '../../contracts/types.ts'
import { assertOwnedTrip, OwnershipError, resolveAuthContext } from '../auth/session.ts'
import { TripError } from '../trips/service.ts'
import { blockedPair, closeoutDatabase } from '../closeout/access.ts'
import { autonomyAvailable } from '../trips/autonomy-state.ts'

const missing = (): never => { throw new TripError('NOT_FOUND', '这条记录不在这里') }
const validId = (value: unknown): value is string => typeof value === 'string' && !!value && value === value.trim() &&
  ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)

/** One SELECT provides a consistent ownership/message/reference snapshot. No write,
 * migration, generation, state transition, or call to finish is performed here.
 * Latest-record selection is deterministic, pending B/A policy confirmation.
 */
export function readTripMessage(db: DatabaseSync, tripId: string, sessionId: string): Message | null {
  if (!validId(tripId) || !validId(sessionId)) return missing()
  if (autonomyAvailable(db)) {
    const trip=db.prepare('SELECT t.status FROM trip t JOIN dog d ON d.id=t.dog_id WHERE t.id=? AND d.session_id=?').get(tripId,sessionId)
    if(!trip)return missing()
    if(trip.status!=='done')return null
  }
  const row = db.prepare(`SELECT m.rowid AS messageRowid, m.id, m.trip_id AS tripId, m.text,
    m.mentions_find_id AS mentionsFindId, m.created_at AS createdAt, f.trip_id AS referenceTripId
    FROM trip t JOIN dog d ON d.id=t.dog_id
    LEFT JOIN message m ON m.rowid=(SELECT candidate.rowid FROM message candidate
      WHERE candidate.trip_id=t.id ORDER BY julianday(candidate.created_at) DESC, candidate.id DESC LIMIT 1)
    LEFT JOIN find f ON f.id=m.mentions_find_id
    WHERE t.id=? AND d.session_id=?`).get(tripId, sessionId)
  if (!row) return missing()
  if (row.messageRowid === null) return null
  // Do not emit foreign Find IDs or silently fall back to an older message.
  if (row.mentionsFindId !== null && row.referenceTripId !== tripId) throw new Error('Invalid Message reference')
  if (closeoutDatabase(db) && row.mentionsFindId !== null) {
    const peerSources = db.prepare(`SELECT e.from_dog,e.to_dog FROM exchange e JOIN trip t ON t.id=?
      WHERE e.to_dog=t.dog_id AND json_valid(e.payload) AND json_extract(e.payload,'$.sourceFindId')=?`)
      .all(tripId, row.mentionsFindId)
    if (peerSources.some(source => blockedPair(db, String(source.from_dog), String(source.to_dog)))) return null
  }
  if (!validId(row.id) || typeof row.text !== 'string' || typeof row.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(row.createdAt))) throw new Error('Invalid Message record')
  return { id: row.id, tripId, text: row.text,
    mentionsFindId: row.mentionsFindId as string | null, createdAt: row.createdAt }
}

/** Public GET boundary. Cookie-derived session only; no session/owner overrides. */
export function handleMessageReadRequest(request: Request, tripId: string, getDatabase: () => DatabaseSync): Response {
  const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
  try {
    if (request.method !== 'GET' || !validId(tripId) || new URL(request.url).search) return missing()
    const auth = resolveAuthContext(request, getDatabase)
    if (!auth) return missing()
    const db = getDatabase()
    assertOwnedTrip(db, tripId, auth)
    const message = readTripMessage(db, tripId, auth.ownerId)
    if (closeoutDatabase(db)) {
      const hidden = message === null && !!db.prepare('SELECT 1 FROM message WHERE trip_id=? LIMIT 1').get(tripId)
      return Response.json({ message, visibility: hidden ? 'hidden' : 'visible',
        ...(hidden ? { reason: 'blocked-reference' } : {}) }, { headers })
    }
    return Response.json({ message }, { headers })
  } catch (error) {
    if (error instanceof OwnershipError) return Response.json({ code: error.code, detail: error.message, retriable: false },
      { status: 404, headers })
    if (error instanceof TripError && error.code === 'NOT_FOUND') {
      return Response.json({ code: 'NOT_FOUND', detail: error.message, retriable: false }, { status: 404, headers })
    }
    return Response.json({ code: 'NETWORK', detail: '这次没连上，可以再试一次', retriable: true }, { status: 503, headers })
  }
}
