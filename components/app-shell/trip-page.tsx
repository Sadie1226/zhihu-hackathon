'use client'
import { useEffect, useState } from 'react'
import Link from 'next/link'
import type { Find, Message, Trip } from '@/contracts/types'
import { tripCaption } from '@/lib/adoption/view'
import { SessionGate, useAppShell } from './shell'
import { TestBadge } from './visuals'
import { useCurrentTrip } from './use-trip'
import { TripActions } from './trip-actions'
import { api } from './shell'
import { orderFinds } from './content-reader'
import type { TripContent, TripVisual } from './ports'
import { useTripSummary } from './use-trip-summary'
import { programTripSceneFor } from '@/lib/appearance/trip-scenes'
import { journeyCopy } from '@/lib/appearance/journey-copy'
import { actorPlacement } from '@/lib/appearance/trip-geometry'
import { isTspfAssembly } from '@/contracts/assembly'
import s from './shell.module.css'

type ReadState<T> = { phase: 'unavailable' | 'loading' | 'failed' } | { phase: 'ready'; value: T }
/** Server deadline with monotonic elapsed time; display never confirms or writes a return. */
function TripCountdown({ trip }: { trip: Trip }) {
  const [snapshot, setSnapshot] = useState<{ tripId: string; seconds: number } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current: AbortController | null = null
    let anchor: { remainingMs: number; receivedAt: number } | null = null
    const tick = () => {
      if (!anchor) return
      const seconds = Math.max(0, Math.ceil((anchor.remainingMs - (performance.now() - anchor.receivedAt)) / 1000))
      setSnapshot(previous => previous?.tripId === trip.id && previous.seconds === seconds ? previous : { tripId: trip.id, seconds })
    }
    const sync = async () => {
      current?.abort()
      const controller = new AbortController()
      current = controller
      try {
        const value = await api<{ tripId: string; status: string; serverNow: string; returnDueAt: string | null; remainingSeconds: number }>(
          `/api/trips/${encodeURIComponent(trip.id)}/timing`, undefined, 'GET', controller.signal)
        const serverNow = Date.parse(value.serverNow), due = value.returnDueAt === null ? NaN : Date.parse(value.returnDueAt)
        if (value.tripId !== trip.id || !Number.isFinite(serverNow) || !Number.isFinite(due) ||
            !['pending', 'running', 'done', 'failed', 'timeout'].includes(value.status) ||
            !Number.isSafeInteger(value.remainingSeconds) || value.remainingSeconds < 0 ||
            value.remainingSeconds !== (value.status === 'running' ? Math.max(0, Math.ceil((due - serverNow) / 1000)) : 0)) {
          throw new Error('Invalid timing')
        }
        if (controller.signal.aborted) return
        anchor = { remainingMs: value.status === 'running' ? Math.max(0, due - serverNow) : 0, receivedAt: performance.now() }
        setFailed(false)
        tick()
      } catch { if (!controller.signal.aborted) setFailed(true) }
    }
    const foreground = () => { if (document.visibilityState === 'visible') void sync() }
    void sync()
    const ticking = window.setInterval(tick, 250)
    const resync = window.setInterval(foreground, 30_000)
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      current?.abort()
      window.clearInterval(ticking); window.clearInterval(resync)
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [trip.id, trip.startedAt])
  const seconds = snapshot?.tripId === trip.id ? snapshot.seconds : null
  const value = seconds === null ? '— : —' : `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  return <div className={s.tripCountdown} role="timer" aria-live="off" aria-label="归来倒计时">
    {failed ? <span>暂时没读到归来时间</span> : seconds === 0 ? <span>归来时间已到，正在确认旅途结果；若久未更新，请重新读取。</span>
      : <strong>{value}</strong>}
  </div>
}
function useRead<T>(id: string, reader?: (id: string, signal: AbortSignal) => Promise<T>, revision = 0): ReadState<T> {
  const [state, setState] = useState<{ reader: typeof reader; id: string; revision: number; result: ReadState<T> } | null>(null)
  useEffect(() => {
    if (!reader) return
    const controller = new AbortController()
    void reader(id, controller.signal).then(value => {
      if (!controller.signal.aborted) setState({ reader, id, revision, result: { phase: 'ready', value } })
    }).catch(() => {
      if (!controller.signal.aborted) setState({ reader, id, revision, result: { phase: 'failed' } })
    })
    return () => controller.abort()
  }, [id, reader, revision])
  if (!reader) return { phase: 'unavailable' }
  return state?.id === id && state.reader === reader && state.revision === revision ? state.result : { phase: 'loading' }
}
function safeLink(value: string | null) {
  try { const url = new URL(value ?? ''); return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined }
  catch { return undefined }
}
function ReadNotice({ phase, label, retry }: { phase: string; label: string; retry: () => void }) {
  return phase === 'unavailable' ? <p>{label}读取尚未接入。</p>
    : phase === 'loading' ? <p role="status">正在读取{label}…</p>
    : phase === 'failed' ? <p role="alert">{label}暂时没读到。 <button onClick={retry}>重读{label}</button></p> : null
}

function StoredContent({ trip, normalReturn }: { trip: Trip; normalReturn: boolean }) {
  const { bindings, session, revisions } = useAppShell()
  const [findRevision, setFindRevision] = useState(0)
  const [messageRevision, setMessageRevision] = useState(0)
  const legacy = !bindings.readFinds && !bindings.readMessage ? bindings.readTripContent : undefined
  const visibilityRevision = revisions.exchanges ?? 0
  const combined = useRead<TripContent>(trip.id, legacy, findRevision + messageRevision + visibilityRevision)
  const separateFinds = useRead<Find[]>(trip.id, bindings.readFinds, findRevision + visibilityRevision)
  const separateMessage = useRead<Message | null>(trip.id, bindings.readMessage, messageRevision + visibilityRevision)
  const finds: ReadState<Find[]> = legacy ? combined.phase === 'ready' ? { phase: 'ready', value: combined.value.finds } : combined : separateFinds
  const message: ReadState<Message | null> = legacy ? combined.phase === 'ready' ? { phase: 'ready', value: combined.value.message } : combined : separateMessage
  const actualMessage = message.phase === 'ready' && message.value?.tripId === trip.id ? message.value : null
  const Invitations = bindings.Invitations
  return <section className={s.card} aria-label={normalReturn ? '归来分享与发现' : '已保存的旅途记录'}>
    <h2>{normalReturn ? '这趟带回来的' : '已保存的记录'}</h2>
    <section aria-label="归来分享">
      <ReadNotice phase={message.phase} label="分享" retry={() => setMessageRevision(v => v + 1)} />
      {message.phase === 'ready' && (actualMessage ? <blockquote>{journeyCopy(actualMessage.text)}
        {actualMessage.mentionsFindId && finds.phase === 'ready' && finds.value.some(f => f.id === actualMessage.mentionsFindId) &&
          <> <a href={`#find-${encodeURIComponent(actualMessage.mentionsFindId)}`}>看看这条发现</a></>}
      </blockquote> : <p>这次还没有留下分享。</p>)}
      {actualMessage && <p className={s.muted}>它把路上的见闻记成了一句话。</p>}
    </section>
    <section aria-label="发现列表">
      <ReadNotice phase={finds.phase} label="发现" retry={() => setFindRevision(v => v + 1)} />
      {finds.phase === 'ready' && <div className={s.finds}>
        {orderFinds(finds.value, actualMessage?.mentionsFindId).map(find => <article key={find.id} id={`find-${encodeURIComponent(find.id)}`}>
          <h3>{find.kind==='zhihu'?find.title:journeyCopy(find.title)}</h3>
          {find.kind === 'zhihu' && <p className={s.source}>来源：{find.sourceMode === 'live' ? '本次读取' : find.sourceMode === 'cache' ? '缓存' : find.sourceMode === 'fixture' ? '示例资料' : '来源待核对'}</p>}
          {find.assetPath && <img src={find.assetPath} alt="" onError={event => { event.currentTarget.hidden = true }} />}
          {find.excerpt && <details><summary>查看发现内容</summary><p className={s.findExcerpt}>{find.kind==='zhihu'?find.excerpt:journeyCopy(find.excerpt)}</p></details>}
          {safeLink(find.sourceUrl) && <a href={safeLink(find.sourceUrl)} target="_blank" rel="noreferrer">阅读原文 ↗</a>}
        </article>)}
        {finds.value.length === 0 && <p>这次没有可展示的发现。</p>}
      </div>}
    </section>
    {normalReturn && Invitations && session?.dog && <Invitations key={`${trip.id}:${revisions.invitations ?? 0}`}
      dogId={session.dog.id} tripId={trip.id} origin="trip" returnTo="/trip" />}
  </section>
}

function TripPageBody() {
  const { session, bindings, reducedMotion, revisions } = useAppShell()
  const { trip, loading, error, retry } = useCurrentTrip(session?.dog?.id)
  const {summary,failed:summaryFailed}=useTripSummary(trip?.id,trip?.status,revisions.exchanges??0)
  const [archive, setArchive] = useState<string | null>(null)
  const [sceneError, setSceneError] = useState<string | null>(null)
  const [sceneRetry, setSceneRetry] = useState(0)
  const returned = trip?.status === 'done'
  const interrupted = trip?.status === 'failed' || trip?.status === 'timeout'
  const visualFinds = useRead<Find[]>(trip?.id ?? '', trip?.status === 'done' ? bindings.readFinds : undefined)
  const legacyVisual = returned && visualFinds.phase === 'ready' && bindings.resolveTripVisual
    ? bindings.resolveTripVisual(visualFinds.value)
    : returned ? bindings.tripVisuals?.done : trip?.status === 'running' ? bindings.tripVisuals?.running : undefined
  const visual: TripVisual | undefined = summary?.routeId ? programTripSceneFor(summary.routeId,trip!.id) : legacyVisual
  const scene = visual?.src ?? (returned ? bindings.tripScenes?.done : trip?.status === 'running' ? bindings.tripScenes?.running : undefined)
  const Dog = bindings.Dog
  const canvas = visual?.canvas ?? { width: 750, height: 640 }
  const placement = actorPlacement(visual?.foot ?? { x: 50, y: 88, width: 27 },
    session?.dog && isTspfAssembly(session.dog.assembly) ? { x: 522, y: 950 } : { x: 512, y: 1024 }, canvas)
  return <main className={s.page}>
    <Link href="/home">← 回小屋</Link><TestBadge />
    <h1>{loading ? '读一读路上的消息' : error ? trip ? '上次读到的旅途记录' : '暂时读不到它的近况' : tripCaption(trip)}</h1>
    {error && <p role="alert">{error} <button onClick={retry}>重新读取</button></p>}
    {error && trip && <p>以下是本次页面先前读到的记录，当前状态尚未确认。</p>}
    <div className={trip?.status === 'running' ? s.waitingFigure : undefined}>
    <div className={`${s.stage} ${s.tripStage} ${trip?.status === 'running' ? s.waitingImage : ''}`} style={{ aspectRatio: `${canvas.width}/${canvas.height}` }}>
      {scene && <img key={`${scene}:${sceneRetry}`} className={s.tripBackdrop} src={scene} style={{ objectPosition: visual?.objectPosition }}
        onLoad={() => setSceneError(null)} onError={() => setSceneError(scene)} alt={returned ? '归来场景' : '旅途场景'} />}
      {Dog && scene && session?.dog && (returned || trip?.status === 'running') && <div className={s.tripActor} style={{ left: `${placement.left}%`, top: `${placement.top}%`, width: `${placement.width}%` }}>
        <Dog assembly={session.dog.assembly} reducedMotion={reducedMotion} />
      </div>}
      {!scene && <div><p>{loading || (error && !trip) ? '等出行记录读出来，再看看它的近况。' : returned ? '它已经回来了。' : interrupted ? '这趟没有正常结束，出行记录仍会保留。' : trip ? '给路上的它留一点安静。' : '它还在家里。'}</p>
        <p className={s.muted}>旅途画面暂未载入，已保存的记录仍会保留。</p></div>}
    </div>
    {trip?.status === 'running' && !error && <TripCountdown key={trip.id} trip={trip} />}
    </div>
    {scene && sceneError === scene && <p role="alert">场景暂时没载入。<button onClick={() => setSceneRetry(v => v + 1)}>重试场景</button></p>}
    {scene && visual?.illustrative && <p className={s.muted}>看山的小世界 · 旅途插画</p>}
    {trip?.status === 'running' && <section className={s.card} aria-label="在途等待">
      <h2>给路上的它一点时间</h2>
      <p>发现准备好后，它会带着见闻回来。</p>
      {summary?.preparation==='retry' && <p role="status">部分资料暂时没有取得。归来时会保留已发生的相遇与发现。</p>}
      <Link href="/home">先回小屋坐一会儿</Link>
    </section>}
    {session?.dog && <TripActions key={`${session.dog.id}:${session.draftScope ?? ''}`}
      dogId={session.dog.id} trip={trip} disabled={loading || !!error} onChanged={retry} />}
    {summaryFailed && <p role="alert">本趟相遇与资料状态暂时没读到。<button onClick={retry}>重新读取</button></p>}
    {summary?.degradedReason && <section className={s.card} role="status"><h2>它已经回来了</h2><p>{summary.degradedReason==='QUOTA'?'今天的知乎搜索额度已用尽，这趟没有取得新的知乎资料。':'这趟暂未取得完整的知乎资料。'} 路上的实际相遇与已保存发现仍会保留。</p></section>}
    {(returned || interrupted) && summary && <section className={s.card} aria-label="本趟相遇"><h2>路上遇见了谁</h2>
      <p>{summary.encounter.status==='met'?`遇见了 ${summary.encounter.name}。`:summary.encounter.status==='empty'?'这趟没有遇见伙伴。':summary.encounter.status==='hidden'?'相关伙伴记录目前不可见。':'这趟相遇记录尚未确认。'}</p>
      {(summary.gift.status==='waiting'||summary.gift.status==='delivered') && <p>送给伙伴的{summary.gift.name}：{summary.gift.status==='waiting'?'等待对方下一次出发收取。':'已经送达。'}</p>}
      <Link href="/mailbox">看看来信{summary.unread>0?`（${summary.unread}条未读）`:''}</Link>
    </section>}
    {returned && trip && <StoredContent key={trip.id} trip={trip} normalReturn={!error} />}
    {interrupted && trip && <>
      <button onClick={() => setArchive(previous => previous === trip.id ? null : trip.id)}>查看已保存记录</button>
      {archive === trip.id && <StoredContent key={trip.id} trip={trip} normalReturn={false} />}
    </>}
  </main>
}
export default function TripPage() { return <SessionGate><TripPageBody /></SessionGate> }
