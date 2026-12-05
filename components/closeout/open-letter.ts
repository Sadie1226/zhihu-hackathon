export class OpenLetterError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

export function accessDenied(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && 'status' in reason && [401, 403, 404].includes(Number(reason.status))
}

/** Do not publish a cached body until its current source has been authorized. */
export async function authorizeOpen<T>(request: () => Promise<T | undefined>, signal: AbortSignal): Promise<T | null> {
  const current = await request()
  if (signal.aborted) return null
  if (!current) throw new OpenLetterError(404, '这份内容现在不可访问，请刷新列表。')
  return current
}

export function unreadAfterOpen(count: number | null, wasUnread: boolean, readAt: string | null): number | null {
  return count === null ? null : Math.max(0, count - (wasUnread && readAt !== null ? 1 : 0))
}
