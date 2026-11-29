import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PartnerBlockMenu, ReplyReading, InTransitLetter, HistoryControls, type BlockDisplayPhase, type HistoryDisplay, type ReplyDisplay } from '../../components/e-closeout'
import s from './preview.module.css'

type Case = 'ready' | 'reply-loading' | 'reply-empty' | 'reply-failed' | 'reply-unavailable' | 'photo-only' | 'history-loading' | 'history-failed'
function Preview() {
  const [ready, setReady] = useState(false)
  const [scenario, setScenario] = useState<Case>('ready')
  const [blockPhase, setBlockPhase] = useState<BlockDisplayPhase>('ready')
  const [failBlock, setFailBlock] = useState(true)
  const [hidden, setHidden] = useState(false)
  const [history, setHistory] = useState<HistoryDisplay>({phase:'ready'})
  const [earlier, setEarlier] = useState(false)
  const timers = useRef<ReturnType<typeof setTimeout>[]>([])
  useEffect(() => { setReady(true); return () => { timers.current.forEach(clearTimeout) } }, [])
  function later(callback: () => void) { timers.current.push(setTimeout(callback, 600)) }
  function reset(next: Case) {
    timers.current.forEach(clearTimeout); timers.current = []
    setScenario(next); setHidden(false); setBlockPhase('ready'); setEarlier(false)
    setHistory(next === 'history-loading' ? {phase:'earlier'} : next === 'history-failed' ? {phase:'failed',onRetry:() => setHistory({phase:'ready'})} : {phase:'ready'})
  }
  const photo = <figure><img src="/assets/a5-v25/home/room-wide.png" width="1504" height="716" alt="小屋插画，用于检查回应图片的显示区域" /><figcaption>示例配图 · 并非真人回应照片</figcaption></figure>
  const reply: ReplyDisplay = scenario === 'reply-loading' ? {phase:'loading'}
    : scenario === 'reply-empty' ? {phase:'empty'}
    : scenario === 'reply-unavailable' ? {phase:'unavailable'}
    : scenario === 'reply-failed' ? {phase:'failed',onRetry:() => setScenario('ready')}
    : {phase:'ready',text:scenario === 'photo-only' ? null : '楼下的桂花开了。我拍了张小屋的画，想放在这封信里。',photo,createdAt:'2026-11-29T10:30:00.000Z'}
  return <div className={s.page}>
    <header className={s.banner}><strong>看山出门 · E 展示草稿</strong><span>未接真实接口，所有操作仅改变本地试样。</span></header>
    <div className={s.tools}>
      <label>查看状态 <select disabled={!ready} value={scenario} onChange={event => reset(event.target.value as Case)} aria-label="展示场景">
        <option value="ready">文字与图片回应</option><option value="reply-loading">回应读取中</option><option value="reply-empty">没有回应</option><option value="reply-failed">回应读取失败</option><option value="reply-unavailable">回应不可见</option><option value="photo-only">仅图片回应</option><option value="history-loading">更早记录读取中</option><option value="history-failed">历史读取失败</option>
      </select></label>
      <label><input type="checkbox" checked={failBlock} onChange={event => setFailBlock(event.target.checked)} />模拟屏蔽失败</label>
      <button type="button" disabled={!ready} onClick={() => reset('ready')}>重置试样</button>
    </div>
    <main className={s.workbench}>
      <section className={s.letterArea} aria-label="来信详情设计">
        <div className={s.sectionTitle}><img src="/assets/a5-v25/home/mail.png" width="40" height="31" alt="" /><div><p>读到这里，就先坐一会儿。</p><h1>一封慢慢寄来的信</h1></div></div>
        {!hidden ? <article className={s.paper}>
          <header className={s.paperHeading}><div><p className={s.eyebrow}>示例伙伴 · 青椒</p><h2>朋友的近况</h2></div>
            <PartnerBlockMenu phase={blockPhase} onConfirm={() => {
              setBlockPhase('pending')
              later(() => { setBlockPhase(failBlock ? 'failed' : 'confirmed'); if (!failBlock) setHidden(true) })
            }} />
          </header>
          <p className={s.body}>这边下了两天雨，你那边呢？</p>
          <p className={s.note}>不用现在回应。这封信会安静地留在这里。</p>
          <ReplyReading display={reply} />
        </article> : <div className={s.paper} role="status"><h2>本地试样：这一封已收起</h2><p>这只演示收到“确认”状态后的页面收起，不代表真实屏蔽、过滤、照片权限或计数已验证。</p></div>}
      </section>
      <aside className={s.side} aria-label="封存与历史控件设计">
        <div className={s.sideTitle}><img src="/assets/a5-v25/home/journal.png" alt="" width="28" height="40" /><h2>翻阅与等待</h2></div>
        <p className={s.note}>沿用现有小屋素材，不改已通过的卡片和动效。</p>
        <InTransitLetter peerLabel="另一位示例伙伴" sentAt="2026-11-29T08:00:00.000Z" />
        {earlier && <div className={s.older} role="status">本地示例：更早的一条记录，原有内容没有被清空。</div>}
        <HistoryControls display={history} hasEarlier={!earlier}
          onEarlier={() => { setHistory({phase:'earlier'}); later(() => {setEarlier(true);setHistory({phase:'ready'})}) }}
          onRefresh={() => {setHistory({phase:'refreshing'});later(() => setHistory({phase:'ready'}))}} />
      </aside>
    </main>
    <footer className={s.footer}>展示组件不读取接口、不定义后端 DTO、不写入真实数据；正式接线等待 A 的固定合同和文件交接。</footer>
  </div>
}
createRoot(document.getElementById('root')!).render(<Preview />)
