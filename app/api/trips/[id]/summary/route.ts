import { getDatabase } from '@/lib/db/index'
import { handleTripSummary } from '@/lib/social/trip-summary'
export const runtime='nodejs'
export const dynamic='force-dynamic'
export async function GET(request:Request,context:{params:Promise<{id:string}>}) {
 return handleTripSummary(request,(await context.params).id,getDatabase())
}
