import { getDatabase } from '@/lib/db/index'
import { handleTripTiming } from '@/lib/trips/timing-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return handleTripTiming(request, (await context.params).id, getDatabase())
}
