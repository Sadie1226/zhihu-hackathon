import type { Trip } from '../../contracts/types.ts'

type Result = { trip: Trip; phase: string }
type Ports = {
  list: (signal: AbortSignal) => Promise<Trip[]>
  create: (signal: AbortSignal, requestId: string) => Promise<Trip>
  advance: (tripId: string, signal: AbortSignal) => Promise<Result>
}

function current(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('The operation was aborted', 'AbortError')
}

/** randomUUID is unavailable on some mobile HTTP pages; keep a CSPRNG-backed key. */
export function createTripRequestId(): string {
  const source = globalThis.crypto
  if (typeof source?.randomUUID === 'function') return source.randomUUID()
  if (typeof source?.getRandomValues !== 'function') {
    throw new Error('当前浏览器无法安全创建出行记录，请换用浏览器或安全连接后重试。')
  }
  const bytes = source.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** One user action at a time. Retain a known trip across failures, including lost replies. */
export function createTripActionFlow(ports: Ports) {
  let busy = false
  let retryTripId: string | null = null
  let createRequestId: string | null = null
  return {
    async run(signal: AbortSignal, departureOnly = false): Promise<Result | null> {
      if (busy) return null
      busy = true
      try {
        current(signal)
        const trips = await ports.list(signal)
        current(signal)
        const active = trips.filter(trip => trip.status === 'pending' || trip.status === 'running')
        if (active.length > 1) throw new Error('出行记录需要重新核对，请重新读取。')
        // A prior advance may have succeeded even if its response was lost. Replay that
        // exact trip instead of accidentally starting a second journey on retry.
        let tripId = retryTripId ?? (createRequestId ? undefined : active[0]?.id)
        if (!tripId) {
          // Keep this key before awaiting: even a lost response after completion
          // must replay the original create, rather than opening another journey.
          createRequestId ??= createTripRequestId()
          let trip: Trip
          try { trip = await ports.create(signal, createRequestId) }
          catch (error) {
            // An explicit create rejection committed no journey for this intent.
            // Let the next authoritative read recover a competing tab's active
            // trip. A missing/network response still keeps the original key.
            if (typeof error === 'object' && error && 'status' in error && error.status === 409) createRequestId = null
            throw error
          }
          current(signal)
          retryTripId = trip.id
          tripId = trip.id
          // The normal timed journey accepts departure without doing discovery or
          // returning in this browser action. A lost create reply retains its key.
          if (departureOnly) {
            if (['done', 'failed', 'timeout'].includes(trip.status)) {
              retryTripId = null
              createRequestId = null
            }
            return { trip, phase: 'accepted' }
          }
        } else retryTripId = tripId
        current(signal)
        const result = await ports.advance(tripId, signal)
        current(signal)
        if (result.trip.id !== tripId) throw new Error('出行记录需要重新核对，请重新读取。')
        // Only an actual terminal result clears the retry target. Partial discovery
        // remains the same journey; it must never create a new one on the next click.
        if (['done', 'failed', 'timeout'].includes(result.trip.status)) {
          retryTripId = null
          createRequestId = null
        }
        return result
      } finally { busy = false }
    },
  }
}
