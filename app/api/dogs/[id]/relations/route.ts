import { getDatabase } from '@/lib/db/index'
import { handleRelationsRead } from '@/lib/closeout/read'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleRelationsRead(request, (await params).id, getDatabase)
}
