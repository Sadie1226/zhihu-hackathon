'use client'

import { type ReactNode } from 'react'
import { displayMoment } from './presentation'
import s from './reading-support.module.css'

export type ReplyDisplay =
  | { phase: 'loading' }
  | { phase: 'empty' }
  | { phase: 'unavailable' }
  | { phase: 'failed'; onRetry: () => void }
  | { phase: 'ready'; text: string | null; createdAt: string | null; photo?: ReactNode }

/** Caller supplies only authorized content. The photo slot does not construct or fetch URLs. */
export function ReplyReading({ display }: { display: ReplyDisplay }) {
  const moment = display.phase === 'ready' ? displayMoment(display.createdAt) : null
  return <section className={`${s.scope} ${s.reply}`} aria-label="回应读回">
    <h3><img src="/assets/a5-v25/home/chat.png" alt="" width="28" height="29" />这一份回应</h3>
    {display.phase === 'loading' && <p className={s.muted} role="status">正在读这一份回应…</p>}
    {display.phase === 'empty' && <p className={s.muted}>这里还没有回应。</p>}
    {display.phase === 'unavailable' && <p className={s.muted}>这一份回应目前无法查看。</p>}
    {display.phase === 'failed' && <div className={s.failure} role="alert"><p>回应暂时读不到。</p><button type="button" onClick={display.onRetry}>重新读取回应</button></div>}
    {display.phase === 'ready' && <>
      {display.text !== null && display.text.length > 0 && <p className={s.body}>{display.text}</p>}
      {display.photo && <div className={s.replyPhoto}>{display.photo}</div>}
      {!display.text && !display.photo && <p className={s.muted}>这一份回应没有可显示的内容。</p>}
      {moment ? <time className={s.muted} dateTime={moment.iso}>{moment.label}</time> : <p className={s.muted}>回应时间暂时读不到。</p>}
    </>}
  </section>
}
