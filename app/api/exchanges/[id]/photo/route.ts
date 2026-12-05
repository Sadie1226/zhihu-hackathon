import { getDatabase } from '@/lib/db/index'
import { handlePhotoRead } from '@/lib/closeout/photos'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handlePhotoRead(request, { kind: 'exchange', id: (await params).id }, getDatabase())
}
