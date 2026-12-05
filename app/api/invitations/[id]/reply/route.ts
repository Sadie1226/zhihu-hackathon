import { getDatabase } from '@/lib/db/index'
import { handlePrivateReplyRead } from '@/lib/closeout/read'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handlePrivateReplyRead(request, { kind: 'invitation', id: (await params).id }, getDatabase)
}
