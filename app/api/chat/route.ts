import { getDatabase } from '@/lib/db/connection'
import { createChatHandlers } from '@/lib/messages/chat-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const GET = (request: Request) => createChatHandlers(getDatabase()).history(request)
export const POST = (request: Request) => createChatHandlers(getDatabase()).save(request)
