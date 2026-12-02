import { getDatabase } from '@/lib/db/index'
import { handleTripCapabilities } from '@/lib/trips/capabilities-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export function GET(request: Request) {
  try { return handleTripCapabilities(request, getDatabase()) }
  catch {
    return Response.json({ code: 'NETWORK', detail: '出行入口暂时没读到，可以重新读取。', retriable: true },
      { status: 503, headers: { 'Cache-Control': 'no-store', Vary: 'Cookie' } })
  }
}
