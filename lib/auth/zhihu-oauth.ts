import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import type { ProfileView } from '../adoption/view.ts'
import { issueOwnerSession, resolveAuthContext, revokeSession } from './session.ts'

type Environment = NodeJS.ProcessEnv
type Config = { appId: string; appKey: string; redirectUri: string; origin: string; accessSecret?: string }
type Pending = { binding: string; expires: number; sessionHash: string | null; running: boolean }
type Grant = { token: string; expires: number; ownerId: string; profile: ProfileView | null; observations: Partial<Record<'contents' | 'followees' | 'collections', unknown[]>>; reading?: Promise<ProfileView> }
type Dependencies = { env?: () => Environment; fetch?: typeof fetch; now?: () => number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; userDataGapMs?: number; cooldownMs?: number }
const commonHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Vary: 'Cookie' }
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const privateFailure = () => new Error('知乎授权资料暂时不可用，请重新授权后再试')
class ProviderReadFailure extends Error {
  readonly reason: 'rate_limited' | 'quota' | 'network' | 'invalid_response' | 'provider_error'
  constructor(reason: ProviderReadFailure['reason']) {
    super('知乎资料读取暂未完成')
    this.reason = reason
  }
}
class ProviderAuthFailure extends Error {}

function configuration(env: Environment): Config | null {
  if (env.APP_IDENTITY_PROVIDER !== 'zhihu' || !/^\d+$/.test(env.ZHIHU_OAUTH_APP_ID ?? '') ||
      !env.ZHIHU_OAUTH_APP_KEY || /[\r\n]/.test(env.ZHIHU_OAUTH_APP_KEY)) return null
  try {
    const u = new URL(env.ZHIHU_OAUTH_REDIRECT_URI ?? '')
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/auth/callback' || u.search || u.hash ||
        host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.|^10\.|^192\.168\.|^0\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return null
    return { appId: env.ZHIHU_OAUTH_APP_ID!, appKey: env.ZHIHU_OAUTH_APP_KEY, redirectUri: u.href,
      origin: u.origin, accessSecret: env.ZHIHU_ACCESS_SECRET }
  } catch { return null }
}

export function isZhihuOAuthConfigured(env: Environment = process.env): boolean {
  return configuration(env) !== null
}

function parsePayload(text: string): Record<string, unknown> {
  if (text.length > 1_048_576) throw privateFailure()
  const value = JSON.parse(text, (key: string, v: unknown, context?: { source?: string }) => {
    // Node 24 preserves the original numeric token through the reviver context.
    if (key === 'uid' && typeof v === 'number') {
      if (!context?.source || !/^[1-9]\d{0,39}$/.test(context.source)) throw privateFailure()
      return context.source
    }
    return v
  })
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw privateFailure()
  return value
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function success(payload: Record<string, unknown>): boolean {
  const code = payload.code ?? payload.Code
  return code === undefined || code === 0 || code === 20000
}
function cookieValue(request: Request, name: string): string | null {
  const values = (request.headers.get('cookie') ?? '').split(';').map(s => s.trim())
    .filter(s => s.startsWith(name + '='))
  if (values.length !== 1) return null
  const value = values[0].slice(name.length + 1)
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null
}
function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** A single Node process owns transient authorization attempts and provider tokens.
 * Product ownership and app sessions remain in the existing SQLite owner tables.
 * A restart intentionally requires reauthorization for provider data; no token is persisted.
 */
export function createZhihuOAuth(deps: Dependencies = {}) {
  const env = deps.env ?? (() => process.env), clock = deps.now ?? Date.now
  const transport = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const pending = new Map<string, Pending>(), grants = new Map<string, Grant>()
  const sleep = deps.sleep ?? (ms => wait(ms))
  const gap = Math.max(0, deps.userDataGapMs ?? 1200), cooldown = Math.max(5000, deps.cooldownMs ?? 5000)
  let userDataQueue: Promise<void> = Promise.resolve(), nextUserDataAt = 0, limitedUntil = 0
  // A conservative local schedule, not a claim about the provider's published quota.
  async function scheduledUserData<T>(authorize: () => void, operation: () => Promise<T>): Promise<T> {
    const previous = userDataQueue
    let release!: () => void
    userDataQueue = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      authorize()
      if (clock() < limitedUntil) throw new ProviderReadFailure('rate_limited')
      const delay = Math.max(0, nextUserDataAt - clock())
      if (delay) await sleep(delay)
      authorize()
      if (clock() < limitedUntil) throw new ProviderReadFailure('rate_limited')
      nextUserDataAt = clock() + gap
      return await operation()
    } finally { release() }
  }
  const cookieName = () => env().NODE_ENV === 'production' ? '__Host-zhihu_oauth' : 'zhihu_oauth'
  const bindingCookie = (value: string, age: number) => `${cookieName()}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${env().NODE_ENV === 'production' ? '; Secure' : ''}`
  function collect() {
    for (const [k, p] of pending) if (p.expires <= clock()) pending.delete(k)
    for (const [k, g] of grants) if (g.expires <= clock()) grants.delete(k)
  }
  function redirect(config: Config, path: string, cookies: string[] = []): Response {
    const headers = new Headers({ ...commonHeaders, Location: new URL(path, config.origin).href })
    for (const cookie of cookies) headers.append('Set-Cookie', cookie)
    return new Response(null, { status: 303, headers })
  }
  function unavailable(): Response {
    return Response.json({ code: 'NOT_FOUND', detail: '知乎登录尚未配置', retriable: false }, { status: 404, headers: commonHeaders })
  }
  async function requestPayload(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    try {
      const response = await transport(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(deps.timeoutMs ?? 10_000) })
      if (response.status === 401 || response.status === 403) throw new ProviderAuthFailure()
      if (response.status === 429) throw new ProviderReadFailure('rate_limited')
      if (!response.ok) throw new ProviderReadFailure('provider_error')
      const payload = parsePayload(await response.text())
      if ([20001, 401, 403].includes(Number(payload.code ?? payload.Code))) throw new ProviderAuthFailure()
      if (Number(payload.code ?? payload.Code) === 30001) throw new ProviderReadFailure('rate_limited')
      if (Number(payload.code ?? payload.Code) === 30002) throw new ProviderReadFailure('quota')
      if (!success(payload)) throw new ProviderReadFailure('provider_error')
      return payload
    } catch (error) {
      if (error instanceof ProviderAuthFailure || error instanceof ProviderReadFailure) throw error
      throw new ProviderReadFailure(error instanceof SyntaxError ? 'invalid_response' : 'network')
    }
  }
  function start(request: Request, db: DatabaseSync): Response {
    const config = configuration(env())
    if (!config || request.method !== 'GET') return unavailable()
    collect()
    if (pending.size >= 1024) return Response.json({ code: 'NETWORK', detail: '登录请求较多，请稍后再试', retriable: true }, { status: 503, headers: commonHeaders })
    const previous = cookieValue(request, cookieName())
    if (previous) for (const [key, p] of pending) if (same(p.binding, digest(previous))) pending.delete(key)
    const state = randomBytes(32).toString('base64url'), binding = randomBytes(32).toString('base64url')
    pending.set(digest(state), { binding: digest(binding), expires: clock() + 600_000,
      sessionHash: resolveAuthContext(request, db)?.tokenHash ?? null, running: false })
    const url = new URL('https://openapi.zhihu.com/authorize')
    for (const [k, v] of Object.entries({ app_id: config.appId, redirect_uri: config.redirectUri, response_type: 'code', state })) url.searchParams.set(k, v)
    return new Response(null, { status: 303, headers: { ...commonHeaders, Location: url.href, 'Set-Cookie': bindingCookie(binding, 600) } })
  }
  async function callback(request: Request, db: DatabaseSync): Promise<Response> {
    const config = configuration(env())
    if (!config || request.method !== 'GET') return unavailable()
    const clear = bindingCookie('', 0)
    let key: string | null = null
    let claimed: Pending | null = null
    try {
      collect()
      const url = new URL(request.url), params = url.searchParams
      if (params.getAll('state').length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(params.get('state') ?? ''))
        return redirect(config, '/adopt?oauth=state_required', [clear])
      key = digest(params.get('state')!)
      const attempt = pending.get(key), binding = cookieValue(request, cookieName())
      if (!attempt || attempt.running || !binding || !same(attempt.binding, digest(binding)))
        return redirect(config, '/adopt?oauth=invalid_attempt', [clear])
      attempt.running = true // Claim before the first await; a concurrent callback cannot exchange twice.
      claimed = attempt
      const codes = ['authorization_code', 'code'].flatMap(name => params.getAll(name))
      if (params.has('error') || codes.length !== 1 || !codes[0] || codes[0].length > 2048 || /[\r\n]/.test(codes[0])) throw privateFailure()
      const payload = await requestPayload('https://openapi.zhihu.com/access_token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ app_id: config.appId, app_key: config.appKey,
          grant_type: 'authorization_code', redirect_uri: config.redirectUri, code: codes[0] }).toString(),
      })
      const tokenData = record(payload.data) ?? record(payload.Data) ?? payload
      const token = tokenData.access_token, duration = Number(tokenData.expires_in)
      if (typeof token !== 'string' || !token || token.length > 8192 || /[\r\n]/.test(token) || !Number.isFinite(duration) || duration <= 0) throw privateFailure()
      const profilePayload = await requestPayload('https://openapi.zhihu.com/user', { headers: { Authorization: `Bearer ${token}` } })
      const profile = record(profilePayload.data) ?? record(profilePayload.Data) ?? record(profilePayload.user) ?? profilePayload
      const uid = profile.uid, hash = profile.hash_id
      const subject = typeof uid === 'string' && /^[1-9]\d{0,39}$/.test(uid) ? `uid:${uid}` :
        typeof hash === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(hash) ? `hash:${hash}` : null
      if (!subject || pending.get(key) !== attempt || attempt.expires <= clock() ||
          (attempt.sessionHash !== null && resolveAuthContext(request, db)?.tokenHash !== attempt.sessionHash)) throw privateFailure()
      const issued = issueOwnerSession(db, { provider: 'zhihu', subject }, () => {
        if (pending.get(key!) !== attempt || attempt.expires <= clock() ||
            (attempt.sessionHash !== null && resolveAuthContext(request, db)?.tokenHash !== attempt.sessionHash))
          throw privateFailure()
      })
      const appToken = issued.setCookie.split(';', 1)[0].split('=')[1]
      if (attempt.sessionHash) revokeSession(request, db)
      grants.set(digest(appToken), { token, expires: clock() + Math.min(duration, 604800) * 1000, ownerId: issued.ownerId, profile: null, observations: {} })
      nextUserDataAt = Math.max(nextUserDataAt, clock() + gap)
      return redirect(config, '/adopt?oauth=success', [clear, issued.setCookie])
    } catch { return redirect(config, '/adopt?oauth=failed', [clear]) }
    finally { if (key && claimed && pending.get(key) === claimed) pending.delete(key) }
  }
  async function readProfile(request: Request, db: DatabaseSync, options: { retry?: boolean } = {}): Promise<ProfileView> {
    collect()
    const config = configuration(env()), auth = resolveAuthContext(request, db)
    const grant = auth ? grants.get(auth.tokenHash) : null
    if (!config || auth?.namespace !== 'zhihu' || !grant || grant.ownerId !== auth.ownerId || grant.expires <= clock()) throw privateFailure()
    const authorize = () => {
      if (resolveAuthContext(request, db)?.tokenHash !== auth.tokenHash || grants.get(auth.tokenHash) !== grant || grant.expires <= clock()) throw privateFailure()
    }
    if (grant.reading) {
      const view = await grant.reading
      authorize()
      return view
    }
    if (grant.profile && (!options.retry || clock() < limitedUntil ||
        Object.values(grant.profile.sections).every(s => s.status === 'ok' || s.status === 'empty'))) return grant.profile
    const work = async (): Promise<ProfileView> => {
      const sections: ProfileView['sections'] = grant.profile ? structuredClone(grant.profile.sections) : {
        basic: { status: 'ok', count: 1 }, contents: { status: 'unauthorized' },
        followees: { status: 'unauthorized' }, collections: { status: 'unauthorized' } }
      let stoppedByLimit = clock() < limitedUntil
      for (const name of ['contents', 'followees', 'collections'] as const) {
        authorize()
        if (sections[name].status === 'ok' || sections[name].status === 'empty' || !config.accessSecret) continue
        if (stoppedByLimit) { sections[name] = { status: 'error', reason: 'rate_limited' }; continue }
        const url = new URL(`https://developer.zhihu.com/api/v1/user/${name}`)
        url.searchParams.set('Limit', '1')
        if (name !== 'collections') url.searchParams.set('Offset', '0')
        if (name === 'contents') for (const [k, v] of Object.entries({ ContentType: 'all', SortField: 'ts', SortOrder: 'desc' })) url.searchParams.set(k, v)
        try {
          const result = await scheduledUserData(authorize, () => requestPayload(url.href, { headers: {
            Authorization: `Bearer ${config.accessSecret}`, 'X-OAuth-Token': grant.token,
            'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)), 'Content-Type': 'application/json' } }))
          authorize()
          const data = record(result.Data), items = data?.Items
          if (!Array.isArray(items)) throw new ProviderReadFailure('invalid_response')
          sections[name] = { status: items.length ? 'ok' : 'empty', count: Math.min(items.length, 1) }
          grant.observations[name] = items.slice(0, 1)
        } catch (error) {
          authorize()
          if (error instanceof ProviderAuthFailure) { grants.delete(auth.tokenHash); throw privateFailure() }
          const reason = error instanceof ProviderReadFailure ? error.reason : 'provider_error'
          sections[name] = { status: 'error', reason }
          if (reason === 'rate_limited') { limitedUntil = clock() + cooldown; stoppedByLimit = true }
        }
      }
      authorize()
      const view: ProfileView = { source: 'zhihu', version: 'zhihu-v1-' + digest(JSON.stringify([auth.ownerId, sections, grant.observations])), sections }
      grant.profile = view // Partial snapshots are stable until the user explicitly requests a retry.
      return view
    }
    grant.reading = work()
    try { return await grant.reading } finally { grant.reading = undefined }
  }
  function clearSession(request: Request, db: DatabaseSync): void {
    const auth = resolveAuthContext(request, db)
    if (auth) grants.delete(auth.tokenHash)
    const binding = cookieValue(request, cookieName())
    if (binding) for (const [key, p] of pending) if (same(p.binding, digest(binding))) pending.delete(key)
  }
  return { start, callback, readProfile, clearSession }
}

const runtime = globalThis as typeof globalThis & { zhihuOAuthRuntime?: ReturnType<typeof createZhihuOAuth> }
const service = runtime.zhihuOAuthRuntime ??= createZhihuOAuth()
export const startZhihuOAuth = service.start
export const completeZhihuOAuth = service.callback
export const readZhihuProfile = service.readProfile
export const clearZhihuOAuthSession = service.clearSession
