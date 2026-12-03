'use client'

import { useEffect, useRef, useState } from 'react'
import type { Trip } from '@/contracts/types'
import { api, useAppShell } from './shell'
import { identityAccessDenied } from './response'
import { createTripActionFlow } from './trip-action-flow'
import s from './shell.module.css'

export function TripActions({ dogId, trip, disabled, onChanged }: {
  dogId: string; trip: Trip | null; disabled: boolean; onChanged: () => void
}) {
  const { committed, refresh } = useAppShell()
  const [capability, setCapability] = useState<'loading' | 'enabled' | 'disabled' | 'failed'>('loading')
  const [capRevision, setCapRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const action = useRef<AbortController | null>(null)
  const active = useRef(false)
  const flow = useRef<ReturnType<typeof createTripActionFlow> | null>(null)
  if (!flow.current) flow.current = createTripActionFlow({
    async list(signal) {
      return (await api<{ trips: Trip[] }>(`/api/dogs/${encodeURIComponent(dogId)}/trips?limit=2`, undefined, 'GET', signal)).trips
    },
    async create(signal, requestId) {
      return (await api<{ trip: Trip }>(`/api/dogs/${encodeURIComponent(dogId)}/trips`, { trigger: 'auto', requestId }, 'POST', signal)).trip
    },
    advance(tripId, signal) {
      return api<{ trip: Trip; phase: string }>(`/api/trips/${encodeURIComponent(tripId)}/advance`, {}, 'POST', signal)
    },
  })

  useEffect(() => {
    const controller = new AbortController()
    active.current = true
    setCapability('loading')
    void api<{ advance: boolean }>('/api/trips/capabilities', undefined, 'GET', controller.signal)
      .then(value => {
        if (!controller.signal.aborted) setCapability(value.advance === true ? 'enabled' : 'disabled')
      }).catch(error => {
        if (controller.signal.aborted) return
        if (identityAccessDenied(error)) { setCapability('disabled'); void refresh() }
        else setCapability('failed')
      })
    return () => { active.current = false; controller.abort(); action.current?.abort() }
  }, [capRevision, refresh])

  async function proceed() {
    // The ref closes the same-frame double-click window before React paints disabled.
    if (action.current || disabled || capability !== 'enabled') return
    const controller = new AbortController()
    action.current = controller
    setBusy(true); setFailure(''); setMessage('正在读路上的消息…')
    try {
      const result = await flow.current!.run(controller.signal)
      if (controller.signal.aborted || !result) return
      setMessage(result.trip.status === 'done' ? '记录已更新，下面会读出这趟带回来的内容。'
        : ['failed', 'timeout'].includes(result.trip.status) ? '这趟没有正常结束，已有记录仍会保留。'
          : '它还在路上，记录已经保存。稍后可以继续看看。')
      onChanged()
      committed({ resource: 'journal' })
      committed({ resource: 'exchanges' })
      committed({ resource: 'invitations' })
    } catch (error) {
      if (controller.signal.aborted) return
      setMessage('')
      setFailure(error instanceof Error ? error.message : '这趟暂时没完成，可以再试一次。')
      onChanged()
      if (identityAccessDenied(error)) { setCapability('disabled'); void refresh() }
    } finally {
      // Cancellation discards results, but it must still return this request's
      // operation lock. A late completion may never unlock a newer request.
      if (action.current === controller) {
        action.current = null
        if (active.current) {
          setBusy(false)
          if (controller.signal.aborted) {
            setMessage('这次读取已中断，已保存的出行仍会保留，可以继续看看。')
          }
        }
      }
    }
  }

  if (capability === 'disabled') return null
  if (capability === 'loading') return <p role="status">正在读取出行入口…</p>
  if (capability === 'failed') return <p role="alert">出行入口暂时没读到。 <button onClick={() => setCapRevision(value => value + 1)}>重读出行入口</button></p>
  const ongoing = trip?.status === 'pending' || trip?.status === 'running'
  return <section className={s.card} aria-label="出行操作" aria-busy={busy}>
    <button disabled={disabled || busy} onClick={() => { void proceed() }}>
      {busy ? '正在看看…' : failure ? '重试这次出行' : ongoing ? '继续看看这趟' : trip ? '再出去看看' : '出去看看'}
    </button>
    <p className={s.muted}>{ongoing ? '继续这趟已保存的出行，不会另开一趟。' : '它会带着自己的兴趣和心愿去看看，出发次数与间隔仍按原来的约定。'}</p>
    {message && <p role="status">{message}</p>}
    {failure && <p role="alert">{failure} 已保存的记录不会因为重试而清空。</p>}
  </section>
}
