import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AuthContext } from '../auth/session.ts'
import { classifyPhotoName } from '../../app/(b)/b4-photo-visibility.ts'
import { sessionPhotoOwner, uploadDir } from '../../app/(b)/b6-photo.ts'
import {
  authorizedExchange, closeoutDatabase, currentAuth, privateHeaders, readSnapshot,
  sameAuth, unavailable,
} from './access.ts'

type PhotoTarget = { kind: 'reply'; id: string } | { kind: 'exchange'; id: string } | { kind: 'bare'; name: string }
type AuthorizedPhoto = { name: string; ext: 'jpg' | 'png' | 'webp'; identity: string }
export type PhotoReadOptions = {
  /** Testable I/O boundary; routes never take this value from client input. */
  readBytes?: (absolutePath: string) => Promise<Uint8Array>
  directory?: string
}
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }

/** Stored historical references may be either the old /uploads URL or its filename. */
function localPhoto(value: unknown): AuthorizedPhoto | null {
  if (typeof value !== 'string') return null
  const name = value.startsWith('/uploads/') ? value.slice('/uploads/'.length) : value
  const decision = classifyPhotoName(name)
  return decision.ok ? { name, ext: decision.ext, identity: '' } : null
}

function payload(value: string): Record<string, unknown> {
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { return unavailable() }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unavailable()
  return parsed as Record<string, unknown>
}

function replyPhoto(db: DatabaseSync, auth: AuthContext, id: string): AuthorizedPhoto {
  const row = db.prepare(`SELECT r.id,r.exchange_id,r.invitation_id,r.photo_url,r.created_at,
    i.dog_id AS invitation_dog,d.owner_id AS invitation_owner
    FROM reply r LEFT JOIN invitation i ON i.id=r.invitation_id
    LEFT JOIN dog d ON d.id=i.dog_id WHERE r.id=?`).get(id)
  if (!row || Boolean(row.exchange_id) === Boolean(row.invitation_id)) return unavailable()
  const photo = localPhoto(row.photo_url)
  if (!photo) return unavailable()
  if (row.exchange_id) {
    const source = authorizedExchange(db, auth, String(row.exchange_id), 'participant', true)
    return { ...photo, identity: JSON.stringify([row, source]) }
  }
  if (!row.invitation_dog || row.invitation_owner !== auth.ownerId) return unavailable()
  return { ...photo, identity: JSON.stringify(row) }
}

function exchangePhoto(db: DatabaseSync, auth: AuthContext, id: string): AuthorizedPhoto {
  const source = authorizedExchange(db, auth, id, 'participant', false)
  // The sender retains their own original outgoing content; recipient sees it only on arrival.
  if (source.from_owner !== auth.ownerId && source.delivered_at === null) return unavailable()
  if (source.kind !== 'gift') return unavailable()
  const body = payload(source.payload)
  if (body.kind !== 'gift') return unavailable()
  const photo = localPhoto(body.imagePath)
  if (!photo) return unavailable()
  return { ...photo, identity: JSON.stringify(source) }
}

/** A bare legacy URL must never guess which of several private source bindings authorizes it. */
function unboundDraft(db: DatabaseSync, auth: AuthContext, name: string): AuthorizedPhoto {
  const photo = localPhoto(name)
  if (!photo || photo.name !== name) return unavailable()
  const decision = classifyPhotoName(name)
  if (!decision.ok || decision.owner !== sessionPhotoOwner(auth.ownerId)) return unavailable()
  for (const row of db.prepare('SELECT photo_url FROM reply WHERE photo_url IS NOT NULL').all()) {
    const linked = localPhoto(row.photo_url)
    if (!linked || linked.name === name) return unavailable()
  }
  // Parsing is deliberate: corrupt private payloads cannot accidentally be classified as unbound.
  for (const row of db.prepare("SELECT payload FROM exchange WHERE kind='gift'").all()) {
    const body = payload(String(row.payload))
    if (body.kind !== 'gift' || (body.imagePath !== null && typeof body.imagePath !== 'string')) return unavailable()
    const linked = localPhoto(body.imagePath)
    if (typeof body.imagePath === 'string' && body.imagePath.startsWith('/uploads/') && !linked) return unavailable()
    if (linked?.name === name) return unavailable()
  }
  return { ...photo, identity: JSON.stringify({ ownerId: auth.ownerId, name }) }
}

function authorize(db: DatabaseSync, request: Request, target: PhotoTarget,
  original?: AuthContext): { auth: AuthContext; photo: AuthorizedPhoto } {
  const auth = currentAuth(db, request)
  if (original && !sameAuth(auth, original)) return unavailable()
  const photo = target.kind === 'reply' ? replyPhoto(db, auth, target.id)
    : target.kind === 'exchange' ? exchangePhoto(db, auth, target.id)
      : unboundDraft(db, auth, target.name)
  return { auth, photo }
}

function notFound(): Response {
  return new Response('Not Found', { status: 404, headers: { ...privateHeaders, 'X-Content-Type-Options': 'nosniff' } })
}

/** Session and source are rechecked after async I/O; no SQLite transaction spans the await. */
export async function handlePhotoRead(request: Request, target: PhotoTarget, db: DatabaseSync,
  options: PhotoReadOptions = {}): Promise<Response> {
  try {
    if (!['GET', 'HEAD'].includes(request.method) || new URL(request.url).search) return notFound()
    const initial = readSnapshot(db, () => authorize(db, request, target))
    const bytes = await (options.readBytes ?? readFile)(path.join(options.directory ?? uploadDir(), initial.photo.name))
    const current = readSnapshot(db, () => authorize(db, request, target, initial.auth))
    if (current.photo.name !== initial.photo.name || current.photo.identity !== initial.photo.identity) return notFound()
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), {
      headers: { ...privateHeaders, 'Content-Type': MIME[current.photo.ext],
        'Content-Length': String(bytes.byteLength), 'X-Content-Type-Options': 'nosniff' },
    })
  } catch { return notFound() }
}

/** The original default8 capability route remains compatible until the explicit closeout rollout. */
export async function handleBarePhotoRead(request: Request, name: string, db: DatabaseSync,
  options: PhotoReadOptions = {}): Promise<Response> {
  if (closeoutDatabase(db)) return handlePhotoRead(request, { kind: 'bare', name }, db, options)
  const decision = classifyPhotoName(name)
  if (!decision.ok || !['GET', 'HEAD'].includes(request.method)) return notFound()
  try {
    const bytes = await (options.readBytes ?? readFile)(path.join(options.directory ?? uploadDir(), name))
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), { headers: {
      'Content-Type': MIME[decision.ext], 'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
    } })
  } catch { return notFound() }
}
