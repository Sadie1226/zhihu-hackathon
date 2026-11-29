import type { DatabaseSync } from 'node:sqlite'
import type { BlockPartnerResponse } from '../../contracts/closeout.ts'
import { resolveAuthContext } from '../auth/session.ts'
import { PartnerBlockError } from './block-contract.ts'
import type { BlockPartnerService } from './block-contract.ts'

const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }

/** Executable adapter contract. A wires a real route only after D's implementation is reviewed. */
export function createPartnerBlockHandler(service: BlockPartnerService) {
  return async (request: Request, dogId: string, db: DatabaseSync): Promise<Response> => {
    try {
      const initialAuth = resolveAuthContext(request, db)
      if (!initialAuth) throw new PartnerBlockError('NOT_FOUND', '这条记录不在这里')
      const url = new URL(request.url)
      if (request.method !== 'POST' || url.search) throw new PartnerBlockError('CONFLICT', '请求不符合屏蔽接口')
      const origin = request.headers.get('host') ? `${url.protocol}//${request.headers.get('host')}` : url.origin
      if (['cross-site', 'same-site'].includes(request.headers.get('sec-fetch-site') ?? '') ||
          (request.headers.has('origin') && request.headers.get('origin') !== origin)) {
        throw new PartnerBlockError('CONFLICT', '请求来源不匹配')
      }
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new PartnerBlockError('CONFLICT', '请求需要 JSON 内容')
      }
      const body: unknown = await request.json().catch(() => { throw new PartnerBlockError('CONFLICT', 'JSON 内容格式不正确') })
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !Object.hasOwn(body, 'exchangeId') || typeof (body as Record<string, unknown>).exchangeId !== 'string') {
        throw new PartnerBlockError('CONFLICT', '请求只接受 exchangeId')
      }
      const current = resolveAuthContext(request, db)
      if (!current || current.ownerId !== initialAuth.ownerId || current.tokenHash !== initialAuth.tokenHash ||
          current.namespace !== initialAuth.namespace) throw new PartnerBlockError('NOT_FOUND', '这条记录不在这里')
      const block = service(db, { request, dogId, exchangeId: (body as { exchangeId: string }).exchangeId })
      return Response.json({ block } satisfies BlockPartnerResponse, { headers })
    } catch (error) {
      if (error instanceof PartnerBlockError) return Response.json(
        { code: error.code, detail: error.message, retriable: error.code === 'NETWORK' },
        { status: error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 503, headers })
      return Response.json({ code: 'NETWORK', detail: '这次没能完成屏蔽，可以再试一次', retriable: true },
        { status: 503, headers })
    }
  }
}
