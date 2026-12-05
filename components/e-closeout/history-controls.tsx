'use client'

import s from './reading-support.module.css'

export type HistoryDisplay =
  | { phase: 'ready' }
  | { phase: 'earlier' }
  | { phase: 'refreshing' }
  | { phase: 'failed'; onRetry: () => void }

/** List/cursor ownership stays with A. Clicking never clears records or invents a cursor. */
export function HistoryControls({ display, hasEarlier, onEarlier, onRefresh }: {
  display: HistoryDisplay
  hasEarlier: boolean
  onEarlier: () => void
  onRefresh: () => void
}) {
  const pending = display.phase === 'earlier' || display.phase === 'refreshing'
  return <div className={`${s.scope} ${s.history}`} aria-label="历史翻阅控件" aria-busy={pending}>
    <div className={s.actions}>
      {hasEarlier ? <button type="button" disabled={pending} onClick={onEarlier}>{display.phase === 'earlier' ? '正在读取更早记录…' : '更早记录'}</button>
        : <p className={s.muted}>已经翻到最早的记录了。</p>}
      <button type="button" disabled={pending} onClick={onRefresh}>{display.phase === 'refreshing' ? '正在刷新…' : '刷新这一页'}</button>
    </div>
    {pending && <p className={s.muted} role="status">{display.phase === 'earlier' ? '正在翻更早的记录，眼前这一页仍留在这里。' : '正在看看有没有新的来往…'}</p>}
    {display.phase === 'failed' && <div className={s.failure} role="alert"><p>这一页暂时没读完整，已有记录仍保留。</p><button type="button" onClick={display.onRetry}>重新读取记录</button></div>}
  </div>
}
