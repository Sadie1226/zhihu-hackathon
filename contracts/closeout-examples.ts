import type { BlockPartnerResponse, CloseoutExchange, CurrentMessageResponse, ReplyReadResponse } from './closeout.ts'

const metadata = {
  id: 'ex_example', fromDog: 'dog_peer', toDog: 'dog_owned', kind: 'gift' as const,
  deliverAfterTripSeq: 2, createdAt: '2026-11-29T00:00:00.000Z',
  deliveredAt: null, repliedAt: null, readAt: null,
}

export const sealedExample = { ...metadata, visibility: 'sealed' } satisfies CloseoutExchange
export const arrivedExample = {
  ...metadata, visibility: 'arrived', deliveredAt: '2026-11-29T01:00:00.000Z',
  payload: { kind: 'gift', giftName: '示例纸船', note: null, imagePath: null },
} satisfies CloseoutExchange
export const replyExample = {
  source: { kind: 'exchange', id: metadata.id },
  reply: { id: 'reply_example', exchangeId: metadata.id, invitationId: null,
    text: '谢谢，我收到了', photoUrl: null, kind: 'text', createdAt: '2026-11-29T02:00:00.000Z' },
} satisfies ReplyReadResponse
export const hiddenMessageExample = {
  visibility: 'hidden', message: null, reason: 'blocked-reference',
} satisfies CurrentMessageResponse
export const blockExample = {
  block: { dogId: 'dog_owned', partnerDogId: 'dog_peer', blocked: true,
    blockedAt: '2026-11-29T03:00:00.000Z' },
} satisfies BlockPartnerResponse
