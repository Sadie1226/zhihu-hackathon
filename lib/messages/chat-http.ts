import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { CHAT_BODY_MAX_BYTES, parseChatRequest } from '../../contracts/chat.ts'
import { resolveAuthContext } from '../auth/session.ts'
import { writeChatOnce, toChatResponse } from '../chat/server-store.ts'
import { configuredChatModel, runChatModel } from './chat-model.ts'
import type { ChatModel } from './chat-model.ts'
import { readBlockedTopics } from '../trips/find-scope.ts'
import { blockedBy } from '../trips/search-proof.ts'

const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
const leaseMs = 30000
type Options = { model?: ChatModel | null }
type Row = { id: string; dogId: string; text: string; createdAt: string }
type ReplyRow = { status: 'pending' | 'failed' | 'done'; claim_id: string | null; lease_until: number | null;
  attempts: number; reply_text: string | null; model_name: string | null; updated_at: string }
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
function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const result = action(); db.exec('COMMIT'); return result }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error }
}
function replyProjection(reply: ReplyRow | undefined, configured: boolean, topics: string[] = []) {
  if (reply?.status === 'done' && reply.reply_text && blockedBy(topics, reply.reply_text)) {
    return { status: 'hidden', text: null, model: null, createdAt: null, retriable: false }
  }
  if (!reply) return { status: configured ? 'none' : 'unavailable', text: null, model: null, createdAt: null, retriable: configured }
  return { status: reply.status === 'pending' && (reply.lease_until ?? 0) <= Date.now() ? 'failed' : reply.status,
    text: reply.status === 'done' ? reply.reply_text : null, model: reply.model_name,
    createdAt: reply.status === 'done' ? reply.updated_at : null,
    retriable: reply.status !== 'done' && reply.attempts < 5 && configured }
}

/** All callbacks retain the original token, owner and namespace, including lock acquisition and post-network. */
export function createChatHandlers(db: DatabaseSync, options: Options = {}) {
  const model = () => {
    try { return Object.hasOwn(options, 'model') ? options.model ?? null : configuredChatModel() }
    catch { return null } // Optional model configuration must not suppress durable history.
  }
  const topicsFor = (dogId: string) => readBlockedTopics(db.prepare('SELECT blocked_topics FROM dog WHERE id=?').get(dogId)?.blocked_topics)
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
        const configured = model() !== null
        const messages = rows.slice(0, 40).map(row => ({ ...row, reply: replyProjection(
          db.prepare('SELECT * FROM chat_reply WHERE message_id=?').get(row.id) as ReplyRow | undefined, configured, topicsFor(dogId)) })).reverse()
        if (!auth.owns(dogId)) return missing()
        return Response.json({ messages, nextBefore: rows.length > 40 ? rows[39].id : null, modelConfigured: configured }, { headers })
      } catch { return unavailable() }
    },
    async reply(request: Request): Promise<Response> {
      try {
        if (request.method !== 'POST' || new URL(request.url).search || !sameOrigin(request)) return invalid()
        const auth = context(request)
        if (!auth) return missing()
        const data = await body(request)
        if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 ||
            !('dogId' in data) || !('chatId' in data) || typeof data.dogId !== 'string' || typeof data.chatId !== 'string') return invalid()
        const { dogId, chatId } = data
        const provider = model()
        const claim = transaction(db, () => {
          if (!auth.owns(dogId)) return null
          const message = db.prepare(`SELECT ${rowProjection} FROM chat_message WHERE id=? AND owner_id=? AND dog_id=?`)
            .get(chatId, auth.ownerId, dogId) as Row | undefined
          if (!message) return null
          const existing = db.prepare('SELECT * FROM chat_reply WHERE message_id=?').get(chatId) as ReplyRow | undefined
          if (!provider || existing?.status === 'done' || (existing?.status === 'pending' && (existing.lease_until ?? 0) > Date.now()) ||
              (existing?.attempts ?? 0) >= 5) return { response: replyProjection(existing, !!provider, topicsFor(dogId)) }
          const id = randomUUID(), now = new Date().toISOString()
          db.prepare(`INSERT INTO chat_reply(message_id,status,claim_id,lease_until,attempts,reply_text,model_name,created_at,updated_at)
            VALUES(?,'pending',?,?,1,NULL,?,?,?) ON CONFLICT(message_id) DO UPDATE SET status='pending',claim_id=excluded.claim_id,
            lease_until=excluded.lease_until,attempts=chat_reply.attempts+1,reply_text=NULL,model_name=excluded.model_name,updated_at=excluded.updated_at`)
            .run(chatId, id, Date.now() + leaseMs, provider.name, now, now)
          const historyRows = db.prepare(`SELECT c.text, r.reply_text FROM chat_message c LEFT JOIN chat_reply r ON r.message_id=c.id AND r.status='done'
            WHERE c.owner_id=? AND c.dog_id=? AND (c.created_at < ? OR (c.created_at=? AND c.id<=?))
            ORDER BY c.created_at DESC,c.id DESC LIMIT 12`).all(auth.ownerId, dogId, message.createdAt, message.createdAt, chatId)
          const dog = db.prepare('SELECT name, personality_tags, blocked_topics FROM dog WHERE id=?').get(dogId)!
          const history = historyRows.reverse().flatMap(row => [
            { role: 'user' as const, content: String(row.text) },
            ...(typeof row.reply_text === 'string' && !blockedBy(readBlockedTopics(dog.blocked_topics), row.reply_text)
              ? [{ role: 'assistant' as const, content: row.reply_text }] : []),
          ])
          return { id, input: { dogName: String(dog.name), personalityTags: String(dog.personality_tags), history }, topics: readBlockedTopics(dog.blocked_topics) }
        })
        if (!claim) return missing()
        if ('response' in claim) return Response.json({ chatId, reply: claim.response }, { headers })
        let text: string | null = null
        try {
          text = await runChatModel(provider!, claim.input)
          if (!text.trim() || [...text].length > 1000 || !text.isWellFormed() || /[^\P{Cc}\n\r\t]/u.test(text) || blockedBy(claim.topics, text)) text = null
        } catch { /* Owner message remains durable; only generation can be retried. */ }
        const result = transaction(db, () => {
          if (!auth.owns(dogId)) return null
          const currentTopics = readBlockedTopics(db.prepare('SELECT blocked_topics FROM dog WHERE id=?').get(dogId)?.blocked_topics)
          if (text && blockedBy(currentTopics, text)) text = null
          db.prepare(`UPDATE chat_reply SET status=?,reply_text=?,claim_id=NULL,lease_until=NULL,updated_at=?
            WHERE message_id=? AND claim_id=? AND status='pending' AND lease_until>?`)
            .run(text ? 'done' : 'failed', text, new Date().toISOString(), chatId, claim.id, Date.now())
          return replyProjection(db.prepare('SELECT * FROM chat_reply WHERE message_id=?').get(chatId) as ReplyRow, true, currentTopics)
        })
        if (!result) return missing()
        return Response.json({ chatId, reply: result }, { headers })
      } catch { return unavailable() }
    },
  }
}
