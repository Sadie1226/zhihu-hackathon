import { getDatabase } from '@/lib/db/index'
import { blockPartner } from '@/lib/social/relations'
import { createPartnerBlockHandler } from '@/lib/social/block-http'
import { closeoutDatabase, privateHeaders } from '@/lib/closeout/access'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
const handle = createPartnerBlockHandler(blockPartner)
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const db = getDatabase()
  if (!closeoutDatabase(db)) return Response.json(
    { code: 'NOT_FOUND', detail: '这条记录不在这里', retriable: false }, { status: 404, headers: privateHeaders })
  return handle(request, (await context.params).id, db)
}
