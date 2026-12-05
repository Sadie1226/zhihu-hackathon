import { getDatabase } from '@/lib/db/index'
import { completeZhihuOAuth } from '@/lib/auth/zhihu-oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(request: Request): Promise<Response> {
  return completeZhihuOAuth(request, getDatabase())
}
