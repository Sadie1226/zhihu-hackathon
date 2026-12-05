import { getDatabase } from '@/lib/db/index'
import { handleEarlyReturn } from '@/lib/trips/early-return-http'
export const runtime='nodejs'
export const dynamic='force-dynamic'
export async function POST(request:Request,context:{params:Promise<{id:string}>}) {
 return handleEarlyReturn(request,(await context.params).id,getDatabase())
}
