import { displayMoment } from './presentation'
import s from './reading-support.module.css'

type Props = { peerLabel?: string; sentAt?: string | null }

/** Metadata only: deliberately no payload, title, body, image or children prop. A chooses this
 * component from the forthcoming sealed DTO; this is not that transport DTO itself. */
export function InTransitLetter({ peerLabel, sentAt }: Props) {
  const moment = displayMoment(sentAt)
  return <section className={`${s.scope} ${s.inTransit}`} aria-label="在途来信">
    <img src="/assets/a5-v25/home/mail.png" width="48" height="37" alt="" />
    <div><span className={s.status}>在路上</span><h3>有一份东西还在路上</h3>
      {peerLabel && <p className={s.muted}>{peerLabel}</p>}
      <p className={s.muted}>到达后，再拆开看看。</p>
      {moment && <time className={s.muted} dateTime={moment.iso}>寄出于 {moment.label}</time>}
    </div>
  </section>
}
