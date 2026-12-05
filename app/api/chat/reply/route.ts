import { getDatabase } from '@/lib/db/connection'
import { createChatHandlers } from '@/lib/messages/chat-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const POST = (request: Request) => createChatHandlers(getDatabase()).reply(request)
