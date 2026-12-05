import { getDatabase } from '@/lib/db/index'
import { startZhihuOAuth } from '@/lib/auth/zhihu-oauth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(request: Request): Response {
  return startZhihuOAuth(request, getDatabase())
}
