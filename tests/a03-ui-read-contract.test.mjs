import assert from 'node:assert/strict'
import test from 'node:test'
import { canOpen, letterState, letterTitle } from '../components/e6/mailbox-model.ts'
import { entryBody, isSealed, isNewIncoming, mergeExchanges, receivedGifts, shouldMarkRead,
  shouldRevealOnOpen, sourceNote } from '../components/e7/journal-model.ts'

const sealed = {
  id: 'sealed', fromDog: 'peer', toDog: 'owned', kind: 'gift', visibility: 'sealed',
  deliveredAt: null, deliverAfterTripSeq: 2, readAt: null, repliedAt: null, createdAt: '2026-11-30T00:00:00Z',
}

test('new sealed transport with no payload safely crosses mailbox and journal selectors', () => {
  assert.equal(Object.hasOwn(sealed, 'payload'), false)
  assert.equal(canOpen(sealed, 'owned'), false)
  assert.equal(letterTitle(sealed, 'owned'), '有一份东西还在路上')
  assert.equal(letterState(sealed), '在路上')
  const [entry] = mergeExchanges([sealed], [], 'owned')
  assert.equal(isSealed(entry), true)
  assert.equal(entryBody(entry), null)
  assert.equal(sourceNote(entry), null)
  assert.equal(isNewIncoming(entry), false)
  assert.equal(shouldMarkRead(entry), false)
  assert.equal(shouldRevealOnOpen(entry, { revealOn: true, reducedMotion: false }), false)
  assert.deepEqual(receivedGifts([sealed], 'owned'), [])
})

test('sealed flag fails closed even if an accidental stale payload or deliveredAt comes with it', () => {
  const contaminated = { ...sealed, deliveredAt: '2026-11-30T01:00:00Z', payload: {
    kind: 'gift', giftName: 'PRIVATE_TITLE', note: 'PRIVATE_NOTE', imagePath: '/uploads/PRIVATE_PHOTO',
  } }
  const entry = { exchange: contaminated, direction: 'in' }
  assert.equal(canOpen(contaminated, 'owned'), false)
  assert.equal(letterTitle(contaminated, 'owned'), '有一份东西还在路上')
  assert.equal(letterState(contaminated), '在路上')
  assert.equal(entryBody(entry), null)
  assert.equal(sourceNote(entry), null)
  assert.equal(isNewIncoming(entry), false)
  assert.equal(shouldMarkRead(entry), false)
  assert.equal(shouldRevealOnOpen(entry, { revealOn: true, reducedMotion: false }), false)
  assert.deepEqual(receivedGifts([contaminated], 'owned'), [])
})

test('own outgoing pending transport keeps its original content while incoming is sealed', () => {
  const outgoing = { ...sealed, id: 'outgoing', fromDog: 'owned', toDog: 'peer', visibility: 'own-outgoing',
    payload: { kind: 'gift', giftName: '纸船', note: '原寄出附言', imagePath: null } }
  const entries = mergeExchanges([sealed], [outgoing], 'owned')
  assert.equal(entries.length, 2)
  const sent = entries.find(entry => entry.exchange.id === outgoing.id)
  assert.equal(entryBody(sent), '原寄出附言')
  assert.equal(letterTitle(outgoing, 'owned'), '纸船')
  assert.equal(shouldMarkRead(sent), false)
})

test('legacy Exchange still reads without a fabricated visibility or payload conversion', () => {
  const old = { ...sealed, deliveredAt: '2026-11-30T01:00:00Z', payload: {
    kind: 'greeting', line: '旧合同原文', weather: null,
  } }
  delete old.visibility
  assert.equal(canOpen(old, 'owned'), true)
  const [entry] = mergeExchanges([old], [], 'owned')
  assert.equal(entry.exchange, old)
  assert.equal(entryBody(entry), '旧合同原文')
  assert.equal(isNewIncoming(entry), true)
})
