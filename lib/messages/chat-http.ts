import type { DatabaseSync } from 'node:sqlite'
import { CHAT_BODY_MAX_BYTES, parseChatRequest } from '../../contracts/chat.ts'
import { resolveAuthContext } from '../auth/session.ts'
import { writeChatOnce, toChatResponse } from '../chat/server-store.ts'

const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
type Row = { id: string; dogId: string; text: string; createdAt: string }
const fail = (status: number, detail: string) => Response.json({ code: status === 404 ? 'NOT_FOUND' : status === 409 ? 'CONFLICT' : 'NETWORK',
  detail, retriable: status === 503 }, { status, headers })
const missing = () => fail(404, '这条记录不在这里')
const invalid = () => fail(409, '聊天请求不符合约定')
const unavailable = () => fail(503, '这次没连上，原文还在，可以再试一次')
const rowProjection = 'id, dog_id AS dogId, text, created_at AS createdAt'

function sameOrigin(request: Request) {
  const url = new URL(request.url)
  const expected = `${url.protocol}//${request.headers.get('host') ?? url.host}`
  return request.headers.get('sec-fetch-site') !== 'cross-site' &&
    (!request.headers.has('origin') || request.headers.get('origin') === expected)
}
async function body(request: Request): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return null
  const reader = request.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      length += result.value.byteLength
      if (length > CHAT_BODY_MAX_BYTES) { await reader.cancel(); return null }
      chunks.push(result.value)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    const keys = new Set<string>()
    let depth = 0
    for (let index = 0; index < raw.length; index += 1) {
      const char = raw[index]
      if (char === '{' || char === '[') depth += 1
      else if (char === '}' || char === ']') depth -= 1
      else if (char === '"') {
        const start = index
        for (index += 1; index < raw.length; index += 1) {
          if (raw[index] === '\\') index += 1
          else if (raw[index] === '"') break
        }
        if (depth === 1 && /^\s*:/.test(raw.slice(index + 1))) {
          const key: string = JSON.parse(raw.slice(start, index + 1))
          if (keys.has(key)) return null
          keys.add(key)
        }
      }
    }
    return JSON.parse(raw)
  } catch { return null }
  finally { reader.releaseLock() }
}
/** Owner messages only: no model configuration, generation or legacy reply projection. */
export function createChatHandlers(db: DatabaseSync) {
  function context(request: Request) {
    const initial = resolveAuthContext(request, db)
    if (!initial) return null
    const revalidate = () => {
      const current = resolveAuthContext(request, db)
      return !!current && current.ownerId === initial.ownerId && current.tokenHash === initial.tokenHash && current.namespace === initial.namespace
    }
    const owns = (dogId: string) => revalidate() && !!db.prepare('SELECT 1 FROM dog WHERE id=? AND owner_id=? AND is_sample=0')
      .get(dogId, initial.ownerId)
    return { ...initial, revalidate, owns }
  }
  return {
    async save(request: Request): Promise<Response> {
      try {
        if (request.method !== 'POST' || new URL(request.url).search || !sameOrigin(request)) return invalid()
        const auth = context(request)
        if (!auth) return missing()
        const parsed = parseChatRequest(await body(request))
        if (!parsed) return invalid()
        if (!auth.revalidate()) return missing()
        const result = writeChatOnce(db, { ownerId: auth.ownerId, ...parsed }, auth.revalidate)
        if (result.kind === 'forbidden') return missing()
        if (result.kind === 'conflict') return fail(409, '同一条消息的内容发生了变化')
        if (result.kind === 'failed') return unavailable()
        return Response.json(toChatResponse(result.record), { headers })
      } catch { return unavailable() }
    },
    async history(request: Request): Promise<Response> {
      try {
        if (request.method !== 'GET' || !sameOrigin(request)) return invalid()
        const auth = context(request)
        if (!auth) return missing()
        const url = new URL(request.url), dogId = url.searchParams.get('dogId'), before = url.searchParams.get('before')
        if (!dogId || [...url.searchParams.keys()].some(key => !['dogId', 'before'].includes(key)) ||
            url.searchParams.getAll('dogId').length !== 1 || url.searchParams.getAll('before').length > 1) return invalid()
        if (!auth.owns(dogId)) return missing()
        const cursor = before ? db.prepare('SELECT created_at, id FROM chat_message WHERE id=? AND owner_id=? AND dog_id=?')
          .get(before, auth.ownerId, dogId) : null
        if (before && !cursor) return invalid()
        const rows = (cursor ? db.prepare(`SELECT ${rowProjection} FROM chat_message WHERE owner_id=? AND dog_id=?
          AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC,id DESC LIMIT 41`)
          .all(auth.ownerId, dogId, cursor.created_at, cursor.created_at, cursor.id)
          : db.prepare(`SELECT ${rowProjection} FROM chat_message WHERE owner_id=? AND dog_id=? ORDER BY created_at DESC,id DESC LIMIT 41`)
            .all(auth.ownerId, dogId)) as Row[]
        const messages = rows.slice(0, 40).reverse()
        if (!auth.owns(dogId)) return missing()
        return Response.json({ messages, nextBefore: rows.length > 40 ? rows[39].id : null }, { headers })
      } catch { return unavailable() }
    },
  }
}
