import type { Exchange, Message, PublicDogSummary, Relation, Reply, Trip } from './types.ts'

/** Opt-in read contract. Existing Exchange consumers migrate together in A-03. */
export type CloseoutExchange =
  | (Omit<Exchange, 'payload'> & { visibility: 'sealed'; payload?: never })
  | (Exchange & { visibility: 'arrived' | 'own-outgoing' })
/** Transport compatibility: legacy/default8 responses remain valid during rollout. */
export type MailboxExchange = Exchange | CloseoutExchange
export type MailboxReadResponse = { exchanges: MailboxExchange[]; unread?: CloseoutUnread }
export function sealedExchange(row: MailboxExchange): row is Extract<CloseoutExchange, { visibility: 'sealed' }> {
  return 'visibility' in row && row.visibility === 'sealed'
}

export type ReplySource = { kind: 'exchange'; id: string } | { kind: 'invitation'; id: string }
export type ReplyReadResponse = { source: ReplySource; reply: Reply | null }
export type CurrentMessageResponse =
  | { visibility: 'visible'; message: Message | null }
  | { visibility: 'hidden'; message: null; reason: 'blocked-reference' }

/** Preserve the relations envelope; no private content or latest Snapshot. */
export type PartnerListResponse = {
  relations: Array<{ relation: Relation; otherDog: PublicDogSummary; snapshot: null }>
}

export type BlockPartnerBody = { exchangeId: string }
export type BlockPartnerReceipt = {
  dogId: string
  partnerDogId: string
  blocked: true
  blockedAt: string
}
export type BlockPartnerResponse = { block: BlockPartnerReceipt }
export type BlockPartnerErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'NETWORK'

/** File names identify assets, not permission. A-04 resolves these to raw sources. */
export type PhotoReadContext =
  | { kind: 'reply'; replyId: string }
  | { kind: 'exchange'; exchangeId: string }
  | { kind: 'upload-preview' }

export type CloseoutPage = { beforeSeq?: number; limit?: number }
export type CloseoutUnread = { unread: number; scope: 'all-visible-incoming' }
export type CloseoutMailboxResponse = { exchanges: CloseoutExchange[]; unread: CloseoutUnread }
export type CloseoutTripPageResponse = { trips: Trip[]; nextBeforeSeq: number | null }
