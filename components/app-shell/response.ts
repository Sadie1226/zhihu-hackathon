export class ShellRequestError extends Error {
  readonly status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}

export function identityAccessDenied(error: unknown): boolean {
  return error instanceof ShellRequestError && [401, 403, 404].includes(error.status)
}

/** Preserve denial status even when an upstream proxy returns a non-JSON body. */
export async function readShellResponse<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => null)
  if (!response.ok) {
    throw new ShellRequestError(
      typeof result?.publicMessage === 'string' ? result.publicMessage :
      typeof result?.detail === 'string' ? result.detail : '这次没读出来，可以再试一次', response.status)
  }
  if (result === null) throw new ShellRequestError('这次没读出来，可以再试一次', 502)
  return result as T
}
