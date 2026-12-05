/** Retired candidate endpoint: intentionally no body, database or provider access. */
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export function POST() {
  return Response.json({ code: 'NOT_FOUND', detail: '这条记录不在这里', retriable: false },
    { status: 404, headers: { 'Cache-Control': 'no-store', Vary: 'Cookie' } })
}
