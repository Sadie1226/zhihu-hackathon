import type { DatabaseSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import path from 'node:path'
import { parseOwnPhotoUrl, uploadDir } from '../../app/(b)/b6-photo.ts'
import { writeReply } from '../replies/idempotency.ts'
import { TripError } from '../trips/service.ts'
import { authorizedExchange, currentAuth, privateFailure, privateHeaders, sameAuth, unavailable } from './access.ts'

/** Preserve B's old reply core; only add A's new capability guard, no B8 material consumption. */
export async function handleCloseoutReply(request: Request, db: DatabaseSync): Promise<Response> {
  try {
    const original = currentAuth(db, request)
    const url = new URL(request.url)
    const origin = request.headers.has('host') ? `${url.protocol}//${request.headers.get('host')}` : url.origin
    const bad = (): never => { throw new TripError('CONFLICT', '回应请求不符合约定') }
    if (url.search || request.headers.get('sec-fetch-site') === 'cross-site' ||
        (request.headers.has('origin') && request.headers.get('origin') !== origin) ||
        request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') bad()
    const value: unknown = await request.json().catch(bad)
    if (!value || typeof value !== 'object' || Array.isArray(value)) bad()
    const body = value as Record<string, unknown>
    if (Object.keys(body).some(k => !['exchangeId', 'invitationId', 'text', 'photoUrl'].includes(k))) bad()
    const exchange = typeof body.exchangeId === 'string' && body.exchangeId.length > 0
    const invitation = typeof body.invitationId === 'string' && body.invitationId.length > 0
    if (exchange === invitation) bad()
    const source = { kind: exchange ? 'exchange' as const : 'invitation' as const,
      id: (exchange ? body.exchangeId : body.invitationId) as string }
    const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : null
    if (text && [...text].length > 200) bad()
    let photoUrl: string | null = null
    if (body.photoUrl !== undefined && body.photoUrl !== null && body.photoUrl !== '') {
      const verdict = parseOwnPhotoUrl(body.photoUrl, original.ownerId, name => {
        try { return statSync(path.join(uploadDir(), name)).isFile() } catch { return false }
      })
      if (!verdict.ok) bad()
      else photoUrl = verdict.name
    }
    if (!text && !photoUrl) bad()
    const result = writeReply(db, { source, text, photoUrl }, { authorizeInTransaction() {
      const auth = currentAuth(db, request)
      if (!sameAuth(original, auth)) unavailable()
      if (source.kind === 'exchange') authorizedExchange(db, auth, source.id, 'recipient')
      else if (!db.prepare(`SELECT 1 FROM invitation i JOIN dog d ON d.id=i.dog_id
        WHERE i.id=? AND d.owner_id=? AND d.is_sample=0`).get(source.id, auth.ownerId)) unavailable()
    } })
    if (result.kind === 'failed') throw new Error('Reply write failed')
    const reply = { ...result.reply, photoUrl: result.reply.photoUrl ? `/api/replies/${encodeURIComponent(result.reply.id)}/photo` : null }
    return Response.json({ reply, ...(result.kind === 'duplicate' ? { duplicate: true } : {}) }, { headers: privateHeaders })
  } catch (error) { return privateFailure(error) }
}
