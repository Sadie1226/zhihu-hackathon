'use client'

import { useEffect, useId, useRef } from 'react'
import { BLOCK_COPY } from './presentation'
import s from './reading-support.module.css'

export type BlockDisplayPhase = 'ready' | 'pending' | 'failed' | 'confirmed'
type Props = {
  phase: BlockDisplayPhase
  /** Caller must set pending immediately; confirmed only follows a verified service receipt. */
  onConfirm: () => void
}

/** Display-only detail-toolbar control. It has no fetch, endpoint, relationship or cache owner. */
export function PartnerBlockMenu({ phase, onConfirm }: Props) {
  const menu = useRef<HTMLDetailsElement>(null)
  const trigger = useRef<HTMLElement>(null)
  const confirmation = useRef<HTMLDialogElement>(null)
  const title = useId()
  const explanation = useId()
  useEffect(() => {
    if (phase === 'confirmed') {
      confirmation.current?.close()
      menu.current?.removeAttribute('open')
    }
  }, [phase])
  useEffect(() => {
    const dialog = confirmation.current
    return () => { if (dialog?.open) dialog.close() }
  }, [])
  function ask() {
    if (phase === 'pending' || phase === 'confirmed') return
    menu.current?.removeAttribute('open')
    confirmation.current?.showModal()
  }
  return <div className={s.partnerControl}>
    {phase === 'confirmed' ? <p className={s.muted} role="status">这位伙伴已屏蔽。</p> : <details ref={menu} className={s.menu} onKeyDown={event => {
      if (event.key === 'Escape' && menu.current?.open) {
        event.preventDefault(); event.stopPropagation(); menu.current.removeAttribute('open'); trigger.current?.focus()
      }
    }}>
      <summary ref={trigger} aria-label="伙伴操作" aria-disabled={phase === 'pending'}
        onClick={event => { if (phase === 'pending') event.preventDefault() }}>⋯</summary>
      <div className={s.menuItems}><button type="button" onClick={ask}>屏蔽这位伙伴</button></div>
    </details>}
    <dialog ref={confirmation} className={`${s.scope} ${s.confirmation}`} aria-labelledby={title} aria-describedby={explanation}
      onCancel={event => event.stopPropagation()}
      onClose={() => { if (trigger.current?.isConnected) trigger.current.focus() }}>
      <img className={s.confirmIcon} src="/assets/a5-v25/home/mail.png" alt="" width="40" height="31" />
      <h2 id={title}>屏蔽这位伙伴？</h2>
      <p id={explanation}>{BLOCK_COPY.explanation}</p>
      <p className={s.muted}>{BLOCK_COPY.history}</p>
      {phase === 'pending' && <p className={s.notice} role="status">正在确认屏蔽结果…关闭此窗口不会撤回已提交的操作。</p>}
      {phase === 'failed' && <p className={s.failure} role="alert">{BLOCK_COPY.failed}</p>}
      <div className={s.actions}>
        <button type="button" onClick={() => confirmation.current?.close()}>{phase === 'pending' ? '返回来信' : '先不屏蔽'}</button>
        <button type="button" className={s.danger} disabled={phase === 'pending' || phase === 'confirmed'}
          onClick={() => { if (phase === 'ready' || phase === 'failed') onConfirm() }}>
          {phase === 'pending' ? '正在确认…' : phase === 'failed' ? '重新确认屏蔽' : '确认屏蔽'}
        </button>
      </div>
    </dialog>
  </div>
}
