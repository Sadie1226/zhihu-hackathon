'use client'

import { useEffect, useRef, useState } from 'react'
import type { BlockPartnerResponse, ReplyReadResponse, ReplySource } from '../../contracts/closeout'
import { PartnerBlockMenu, ReplyReading, type BlockDisplayPhase, type ReplyDisplay } from '../e-closeout'

export const BLOCK_EVENT = 'closeout:block'

export function isBlockEvent(event: Event, dogId: string): boolean {
  return event instanceof CustomEvent && event.detail?.dogId === dogId
}

/** Each source owns its request. Changing or hiding a letter discards its old private result. */
export function StoredReply({ source }: { source: ReplySource }) {
  const [display, setDisplay] = useState<ReplyDisplay>({ phase: 'loading' })
  const [retry, setRetry] = useState(0)
  const sourceKey = `${source.kind}:${source.id}`
  const [loadedKey, setLoadedKey] = useState(sourceKey)
  useEffect(() => {
    const controller = new AbortController()
    setLoadedKey(sourceKey); setDisplay({ phase: 'loading' })
    const path = source.kind === 'exchange' ? 'exchanges' : 'invitations'
    void fetch(`/api/${path}/${encodeURIComponent(source.id)}/reply`, {
      signal: controller.signal, credentials: 'same-origin', cache: 'no-store',
    }).then(async response => {
      if (controller.signal.aborted) return
      if (response.status === 404 || response.status === 401 || response.status === 403) {
        setDisplay({ phase: 'unavailable' }); return
      }
      if (!response.ok) throw new Error('reply unavailable')
      const result = await response.json() as ReplyReadResponse
      if (controller.signal.aborted) return
      if (result.source.kind !== source.kind || result.source.id !== source.id) throw new Error('reply source mismatch')
      const reply = result.reply
      if (!reply) { setDisplay({ phase: 'empty' }); return }
      const matching = source.kind === 'exchange'
        ? reply.exchangeId === source.id && reply.invitationId === null
        : reply.invitationId === source.id && reply.exchangeId === null
      if (!matching) throw new Error('reply source mismatch')
      // Only the fixed authenticated source route may provide a photo; never rebuild old upload URLs.
      const expectedPhoto = `/api/replies/${encodeURIComponent(reply.id)}/photo`
      const photo = reply.photoUrl === expectedPhoto
        ? <img src={reply.photoUrl} alt="这一份回应里的照片" loading="lazy" /> : undefined
      setDisplay({ phase: 'ready', text: reply.text, createdAt: reply.createdAt, photo })
    }).catch(() => {
      if (!controller.signal.aborted) setDisplay({ phase: 'failed', onRetry: () => setRetry(value => value + 1) })
    })
    return () => controller.abort()
  }, [source.kind, source.id, sourceKey, retry])
  return <ReplyReading display={loadedKey === sourceKey ? display : { phase: 'loading' }} />
}

/** confirmed is set only after a matching durable HTTP receipt, never on the click itself. */
export function BlockLetter({ dogId, partnerDogId, exchangeId, onBlocked }: {
  dogId: string; partnerDogId: string; exchangeId: string; onBlocked: () => void
}) {
  const [phase, setPhase] = useState<BlockDisplayPhase>('ready')
  const pending = useRef(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => { request.current?.abort() }, [])
  async function confirm() {
    if (pending.current) return
    pending.current = true; setPhase('pending')
    const controller = new AbortController()
    request.current = controller
    try {
      const response = await fetch(`/api/dogs/${encodeURIComponent(dogId)}/block`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ exchangeId }),
      })
      if (!response.ok) throw new Error('block failed')
      const { block } = await response.json() as BlockPartnerResponse
      if (!block || block.dogId !== dogId || block.partnerDogId !== partnerDogId || block.blocked !== true ||
          !Number.isFinite(Date.parse(block.blockedAt))) throw new Error('block receipt mismatch')
      if (controller.signal.aborted) return
      setPhase('confirmed')
      window.dispatchEvent(new CustomEvent(BLOCK_EVENT, { detail: { dogId } }))
      onBlocked()
    } catch {
      if (!controller.signal.aborted) setPhase('failed')
    } finally { pending.current = false }
  }
  return <PartnerBlockMenu phase={phase} onConfirm={() => { void confirm() }} />
}
