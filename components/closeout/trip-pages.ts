import type { Trip } from '../../contracts/types.ts'

/** Older fixture clients may omit the cursor; the HTTP endpoint always supplies it. */
export type TripPage = { trips: Trip[]; nextBeforeSeq?: number | null }

export function mergeTripPages(existing: Trip[], incoming: Trip[], dogId: string): Trip[] {
  const rows = new Map<string, Trip>()
  for (const trip of [...existing, ...incoming]) {
    if (trip.dogId !== dogId || !Number.isSafeInteger(trip.seq) || trip.seq < 1) {
      throw new Error('出行记录与当前伙伴不匹配，请重新读取。')
    }
    rows.set(trip.id, trip)
  }
  return [...rows.values()].sort((a, b) => b.seq - a.seq || a.id.localeCompare(b.id))
}

export function nextTripCursor(page: TripPage, beforeSeq?: number): number | null {
  const cursor = page.nextBeforeSeq ?? null
  if (cursor === null) return null
  if (!Number.isSafeInteger(cursor) || cursor < 1 || page.trips.length === 0 ||
      (beforeSeq !== undefined && cursor >= beforeSeq) ||
      cursor !== page.trips[page.trips.length - 1].seq) {
    throw new Error('更早记录的页码暂时读不到，可以重新读取。')
  }
  return cursor
}

/** Synchronous lock plus request identity: a stale completion cannot unlock or refill a newer page. */
export class TripPageRequests {
  private active: AbortController | null = null

  begin(): AbortController | null {
    if (this.active) return null
    this.active = new AbortController()
    return this.active
  }

  replace(): AbortController {
    this.cancel()
    return this.begin()!
  }

  isCurrent(controller: AbortController): boolean {
    return this.active === controller && !controller.signal.aborted
  }

  finish(controller: AbortController): void {
    if (this.active === controller) this.active = null
  }

  cancel(): void {
    this.active?.abort()
    this.active = null
  }
}
