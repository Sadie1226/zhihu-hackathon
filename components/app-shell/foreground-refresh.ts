/** Refresh on an actual hidden -> visible transition, without polling or overlap. */
export function observeForeground(source: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  refresh: () => Promise<void>): () => void {
  let hidden = source.visibilityState !== 'visible'
  let pending = false
  let disposed = false
  let again = false
  const run = () => {
    pending = true
    void refresh().catch(() => { /* The caller presents its read error. */ }).finally(() => {
      pending = false
      if (again && !disposed && source.visibilityState === 'visible') { again = false; run() }
    })
  }
  const visible = () => {
    if (source.visibilityState !== 'visible') { hidden = true; return }
    if (!hidden || disposed) return
    hidden = false
    if (pending) { again = true; return }
    again = false
    run()
  }
  source.addEventListener('visibilitychange', visible)
  return () => { disposed = true; source.removeEventListener('visibilitychange', visible) }
}
