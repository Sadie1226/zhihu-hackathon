import { createHash } from 'node:crypto'
import { scheduledOwnerTripId } from '../../lib/trips/service.ts'

/** Test input planning only: the server still chooses and persists every fact.
 * Enumerate normal UUIDv4 idempotency keys before submitting a journey, so the
 * acceptance suite covers a specific existing deterministic catalog bucket.
 * This never changes the production distribution or writes any database row.
 */
export function planJourneyInput(ownerId, dogId, bucket) {
  if (!ownerId || !dogId || !Number.isInteger(bucket) || bucket < 0 || bucket > 3) {
    throw new Error('Journey input planning needs an owner, dog and catalog bucket0..3')
  }
  for (let counter = 0; counter < 4096; counter++) {
    const bytes = createHash('sha256').update(JSON.stringify([
      'a15-acceptance-request-v1', ownerId, dogId, bucket, counter,
    ])).digest().subarray(0, 16)
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = bytes.toString('hex')
    const requestId = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
    const tripId = scheduledOwnerTripId(ownerId, dogId, `ui:${requestId}`)
    const actualBucket = createHash('sha256').update(`virtual-journey:${tripId}`).digest()[0] % 4
    if (actualBucket === bucket) return { bucket, requestId, tripId }
  }
  throw new Error('Acceptance input planning could not find the requested catalog bucket')
}
