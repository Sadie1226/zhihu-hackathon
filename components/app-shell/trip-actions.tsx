'use client'

import { useEffect, useRef, useState } from 'react'
import type { Trip } from '@/contracts/types'
import { api, useAppShell } from './shell'
import { identityAccessDenied } from './response'
import { createTripActionFlow } from './trip-action-flow'
import s from './shell.module.css'

type Capabilities = { advance: boolean; autonomy?: boolean; testEarlyReturn?: boolean; remainingToday?: number; planEnabled?: boolean }

export function PixelPaw() {
  return <svg className="departure-paw" viewBox="0 0 16 16" width="32" height="32" aria-hidden="true" focusable="false" shapeRendering="crispEdges">
    <path fill="currentColor" d="M1 4h3v4H1zM5 1h3v5H5zM9 1h3v5H9zM13 4h3v4h-3zM5 7h6v2h2v5h-2v1H5v-1H3V9h2z" />
  </svg>
}

export function TripActions({ dogId, trip, disabled, onChanged, placement = 'trip', onDepart }: {
  dogId: string; trip: Trip | null; disabled: boolean; onChanged: () => void; placement?: 'trip' | 'home'; onDepart?: () => void
}) {
  const { committed, refresh } = useAppShell()
  const [capability, setCapability] = useState<'loading' | 'enabled' | 'disabled' | 'failed'>('loading')
  const [capRevision, setCapRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failure, setFailure] = useState('')
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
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
    void api<Capabilities>('/api/trips/capabilities', undefined, 'GET', controller.signal)
      .then(value => {
        if (!controller.signal.aborted) {
          setCapabilities(value)
          setCapability(value.advance === true ? 'enabled' : 'disabled')
        }
      }).catch(error => {
        if (controller.signal.aborted) return
        if (identityAccessDenied(error)) { setCapability('disabled'); void refresh() }
        else setCapability('failed')
      })
    return () => { active.current = false; controller.abort(); action.current?.abort() }
  }, [capRevision, refresh])

  async function proceed(early = false) {
    // The ref closes the same-frame double-click window before React paints disabled.
    if (action.current || disabled || capability !== 'enabled') return
    if (early && (!trip || !capabilities?.testEarlyReturn || !['pending', 'running'].includes(trip.status))) return
    const controller = new AbortController()
    action.current = controller
    setBusy(true); setFailure(''); setMessage(early ? '正在读取独立测试旅途…' : '正在读路上的消息…')
    try {
      const result = early
        ? await api<{ trip: Trip; phase: string }>(`/api/trips/${encodeURIComponent(trip!.id)}/early-return`, {}, 'POST', controller.signal)
        : await flow.current!.run(controller.signal, capabilities?.autonomy === true)
      if (controller.signal.aborted || !result) return
      if (early && ['done', 'failed', 'timeout'].includes(result.trip.status)) flow.current = null
      setMessage(result.trip.status === 'done' ? '记录已更新，下面会读出这趟带回来的内容。'
        : ['failed', 'timeout'].includes(result.trip.status) ? '这趟没有正常结束，已有记录仍会保留。'
          : '它还在路上，记录已经保存。稍后可以继续看看。')
      onChanged()
      committed({ resource: 'journal' })
      committed({ resource: 'exchanges' })
      committed({ resource: 'invitations' })
      setCapRevision(value => value + 1)
      if (placement === 'home') onDepart?.()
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
  const quotaUsed = capabilities?.remainingToday === 0 && !ongoing
  const usedToday = typeof capabilities?.remainingToday === 'number' ? Math.max(0, Math.min(5, 5 - capabilities.remainingToday)) : null
  return <section className={placement === 'home' ? 'home-departure' : s.card} aria-label="出行操作" aria-busy={busy}>
    <div className={placement === 'home' ? 'departure-main' : s.departureMain}>
    {placement === 'home' && ongoing ? <a className="departure-button" href="/trip"><PixelPaw /><span>查看旅途</span></a>
      : <button className={placement === 'home' ? 'departure-button' : undefined} disabled={disabled || busy || quotaUsed} onClick={() => { void proceed() }}>
        {placement === 'home' && <PixelPaw />}
        <span>{busy ? '正在看看…' : failure ? '重试这次出行' : ongoing ? '继续看看这趟' : trip ? '再出去看看' : '出去看看'}</span>
      </button>}
    {usedToday !== null && <small className={placement === 'home' ? 'departure-quota' : s.departureQuota}
      aria-label={`今天已出发${usedToday}次，最多5次`}>{usedToday}/5</small>}
    </div>
    {capabilities?.autonomy && <p className={placement === 'home' ? 'departure-schedule' : s.departureSchedule}>
      {capabilities.planEnabled === false ? '自主出发已暂停' : '每天 08:00、18:00 自主出发（北京时间）'}
    </p>}
    {quotaUsed && <p className={s.muted}>今天的出发次数已用完。</p>}
    {placement === 'trip' && capabilities?.testEarlyReturn && ongoing && <aside className={s.card} aria-label="独立测试工具">
      <h2>独立测试工具</h2>
      <p>仅在当前隔离测试环境提前查看本趟归来，正式旅途仍需等待。</p>
      <button disabled={disabled || busy} onClick={() => { void proceed(true) }}>测试：提前归来</button>
    </aside>}
    {message && <p role="status">{message}</p>}
    {failure && <p role="alert">{failure} 已保存的记录不会因为重试而清空。</p>}
  </section>
}
