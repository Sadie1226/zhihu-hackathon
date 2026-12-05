'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { interpretChatResponse } from '../../lib/chat/transport'
import type { ChatOutbound } from '../../lib/chat/types'
import { CHAT_TEXT_MAX_CHARS } from '../../contracts/chat'
import type { PanelContext } from './b4-ports'
import styles from './b4-panel.module.css'

type Message = { id: string; dogId: string; text: string; createdAt: string }
function messageKey() {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  if (typeof crypto?.getRandomValues !== 'function') throw new Error('当前浏览器无法安全创建消息，请使用HTTPS地址或支持的浏览器。')
  return 'chat_' + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}
function isMessage(value: unknown, dogId: string): value is Message {
  if (!value || typeof value !== 'object') return false
  const item = value as Message
  return typeof item.id === 'string' && !!item.id && item.dogId === dogId && typeof item.text === 'string' &&
    typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt))
}

/** Owner words are persisted privately; this panel has no generated-reply channel. */
export function ChatPanel({ dogId, active = true, reducedMotion }: PanelContext) {
  const [messages, setMessages] = useState<Message[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const [nextBefore, setNextBefore] = useState<string | null>(null)
  const [historyReady, setHistoryReady] = useState(false)
  const paged = useRef(false)
  const intent = useRef<ChatOutbound | null>(null)
  const lock = useRef(false)
  const epoch = useRef(0)
  const readRevision = useRef(0)
  const controllers = useRef(new Set<AbortController>())
  const endRef = useRef<HTMLDivElement>(null)
  const merge = useCallback((rows: Message[]) => setMessages(previous => {
    const all = new Map(previous.map(row => [row.id, row]))
    for (const row of rows) {
      all.set(row.id, row)
    }
    return [...all.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }), [])
  const load = useCallback(async (before?: string) => {
    const revision = ++readRevision.current
    const generation = epoch.current, controller = new AbortController()
    controllers.current.add(controller); setLoading(true)
    try {
      const query = new URLSearchParams({ dogId, ...(before ? { before } : {}) })
      const response = await globalThis.fetch(`/api/chat?${query}`, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      const data = await response.json()
      if (!response.ok || !Array.isArray(data.messages) || !data.messages.every((row: unknown) => isMessage(row, dogId)) ||
          !(data.nextBefore === null || typeof data.nextBefore === 'string')) throw new Error()
      if (epoch.current !== generation || controller.signal.aborted || revision !== readRevision.current) return
      merge(data.messages); setHistoryReady(true)
      if (before) paged.current = true
      if (before || !paged.current) setNextBefore(data.nextBefore)
      setNotice('')
    } catch {
      if (epoch.current === generation && !controller.signal.aborted && revision === readRevision.current) setNotice('聊天记录暂时没读到，原有内容和草稿仍保留。可以重新读取。')
    } finally {
      controllers.current.delete(controller)
      if (epoch.current === generation && revision === readRevision.current) setLoading(false)
    }
  }, [dogId, merge])
  useEffect(() => {
    epoch.current += 1; intent.current = null; lock.current = false; paged.current = false; setHistoryReady(false)
    setMessages([]); setText(''); setNotice(''); setNextBefore(null); setBusy(false)
  }, [dogId])
  useEffect(() => {
    if (!active) return
    void load()
    const refresh = () => { if (globalThis.document.visibilityState === 'visible') void load() }
    globalThis.window.addEventListener('focus', refresh)
    globalThis.document.addEventListener('visibilitychange', refresh)
    return () => {
      epoch.current += 1
      for (const controller of controllers.current) controller.abort()
      controllers.current.clear(); lock.current = false; setBusy(false)
      globalThis.window.removeEventListener('focus', refresh)
      globalThis.document.removeEventListener('visibilitychange', refresh)
    }
  }, [load, active])
  useEffect(() => { if (active) endRef.current?.scrollIntoView({ block: 'nearest' }) }, [messages.length, active])
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (lock.current || !active) return
    const value = text.trim()
    if (!value || [...value].length > CHAT_TEXT_MAX_CHARS) return
    lock.current = true; setBusy(true); setNotice('')
    const generation = epoch.current, controller = new AbortController()
    controllers.current.add(controller)
    try {
      intent.current ??= { dogId, text: value, clientMessageId: messageKey() }
      const outbound = intent.current
      const response = await globalThis.fetch('/api/chat', { method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(outbound) })
      const result = interpretChatResponse(response.status, await response.json().catch(() => null))
      if (generation !== epoch.current || controller.signal.aborted) return
      if (result.kind !== 'ok' || result.response.dogId !== outbound.dogId || result.response.text !== outbound.text) {
        setNotice(result.kind === 'forbidden' ? '当前身份无法发送，请重新登录后读取记录。' : result.kind === 'conflict'
          ? '这条消息的内容与原请求不同，请重新读取记录后处理。' : '是否保存暂时不确定。原文和消息编号已保留，再点发送会重试同一条。')
        return
      }
      intent.current = null; setText('')
      merge([result.response]); setNotice('消息已保存。')
    } catch (error) {
      if (generation === epoch.current && !controller.signal.aborted) setNotice(error instanceof Error && !intent.current ? error.message : '是否保存暂时不确定。原文和消息编号已保留，再点发送会重试同一条。')
    } finally {
      controllers.current.delete(controller)
      if (generation === epoch.current) { lock.current = false; setBusy(false) }
    }
  }
  return <section className={styles.panel} aria-label="聊聊" data-reduced-motion={reducedMotion ? 'true' : undefined}>
    <p className={styles.notice}>想说的话会保存下来，不会自动变成心愿或任务。</p>
    {notice && <p className={styles.notice} role="status">{notice}</p>}
    <button className={styles.linkButton} type="button" disabled={loading || busy} onClick={() => void load()}>重新读取聊天记录</button>
    {nextBefore && <button className={styles.linkButton} type="button" disabled={loading || busy} onClick={() => void load(nextBefore)}>读取更早的聊天</button>}
    {loading && <p role="status">正在读取已保存的聊天……</p>}
    {!messages.length && !loading && historyReady ? <p className={styles.empty}>还没有已保存的聊天。</p> : <div className={styles.thread} aria-live="polite">
      {messages.map(message => <div key={message.id}>
        <div className={`${styles.bubbleRow} ${styles.bubbleRowOwner}`}><div className={`${styles.bubble} ${styles.bubbleOwner}`}>{message.text}<span className={styles.pending}> · 已保存</span></div></div>

      </div>)}<div ref={endRef} />
    </div>}
    <form className={styles.form} onSubmit={event => void send(event)}>
      <label htmlFor="b4-chat-text">想说什么……</label>
      <textarea id="b4-chat-text" className={styles.textarea} value={text} disabled={busy || !!intent.current}
        onChange={event => setText(event.target.value)} placeholder="想说什么……" />
      <p className={styles.hint}>{[...text.trim()].length}/{CHAT_TEXT_MAX_CHARS} 字</p>
      <button type="submit" className={styles.primaryButton} disabled={busy || !text.trim() || [...text.trim()].length > CHAT_TEXT_MAX_CHARS}>{busy ? '正在保存……' : intent.current ? '重试发送原消息' : '发送'}</button>
    </form>
  </section>
}
