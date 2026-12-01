import { getDatabase } from '@/lib/db/index'
import { createTripAdvanceHandler } from '@/lib/trips/advance-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const db = getDatabase()
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_reply_material'").get()) {
    return Response.json({ code: 'NOT_FOUND', detail: '这条记录不在这里', retriable: false },
      { status: 404, headers: { 'Cache-Control': 'no-store', Vary: 'Cookie' } })
  }
  return createTripAdvanceHandler(db)(request, (await context.params).id)
}
