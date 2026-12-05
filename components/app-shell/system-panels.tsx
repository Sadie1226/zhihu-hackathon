'use client'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { api, useAppShell } from './shell'
import { ReferenceActor } from '@/components/v25/presentation'
import type { DogView } from '@/lib/adoption/view'
import { identityCopy } from './identity-copy'

export function ProfilePanel() {
  const { session, updateDog } = useAppShell()
  const dog = session?.dog
  const [name, setName] = useState(dog?.name ?? '')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  async function save(event: FormEvent) {
    event.preventDefault()
    if (!dog || busy) return
    setBusy(true)
    setNotice('')
    try {
      const result = await api<{ dog: DogView }>(
        `/api/dogs/${encodeURIComponent(dog.id)}/name`,
        { name },
        'PATCH',
      )
      updateDog(result.dog)
      setNotice('称呼已经记好了。')
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : '这次没记住，输入还在。',
      )
    } finally {
      setBusy(false)
    }
  }
  if (!dog) return null
  return (
    <>
      <div className="profile-character">
        <ReferenceActor assembly={dog.assembly} />
      </div>
      <form onSubmit={save}>
        <label htmlFor="rename">它的名字</label>
        <input
          id="rename"
          className="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-describedby="rename-help"
          required
        />
        <p className="hint" id="rename-help">
          名字规则沿用领养页：1–6个字。
        </p>
        <button className="primary" disabled={busy}>
          {busy ? '正在记下…' : '保存这个称呼'}
        </button>
        <p className="panel-feedback" role="status">
          {notice}
        </p>
      </form>
      <h3>三个性格词</h3>
      <p>{dog.personalityTags.join(' · ')}</p>
      <p className="fine">外观修改位置已预留，当前不开放重新选择表情。</p>
    </>
  )
}
export function SettingsPanel({ active = true }: { active?: boolean }) {
  const { session, bindings, committed, reducedMotion, setReducedMotion, closePanel, refresh } = useAppShell()
  const Preferences = bindings.PreferencesBody
  const router = useRouter()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function logout() {
    setBusy(true)
    try {
      await api('/api/auth/logout', {})
      closePanel()
      await refresh()
      router.replace('/adopt')
    } catch {
      setError('这次没能退出，可以再试一次。')
      setBusy(false)
    }
  }
  return (
    <>
      <p>把这里调成舒服的样子。</p>
      <label className="setting-row">
        <span>减少动态效果</span>
        <input
          type="checkbox"
          checked={reducedMotion}
          onChange={(e) => setReducedMotion(e.target.checked)}
        />
      </label>
      <p className="hint">开启后减少页面翻动和文字渐显，仍可直接阅读内容。</p>
      {session?.dog && <AutonomySetting key={session.dog.id} active={active} />}
      {Preferences && session?.dog && <Preferences dogId={session.dog.id} reducedMotion={reducedMotion}
        active={active} onClose={closePanel} onCommitted={committed} />}
      <div className="settings-section">
        <h3>账号与授权</h3>
        <p>
          {identityCopy(session?.provider).description}
        </p>
        <button
          disabled={busy}
          onClick={() => {
            void logout()
          }}
        >
          {identityCopy(session?.provider).logout}
        </button>
        <p role="alert">{error}</p>
      </div>
    </>
  )
}

function AutonomySetting({ active }: { active: boolean }) {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [available, setAvailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const epoch = useRef(0)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!active) return
    const generation = ++epoch.current
    const controller = new AbortController()
    setEnabled(null); setBusy(false)
    void api<{ advance: boolean; autonomy?: boolean }>('/api/trips/capabilities', undefined, 'GET', controller.signal)
      .then(async capabilities => {
        if (controller.signal.aborted || generation !== epoch.current) return
        if (!capabilities.autonomy) { setAvailable(false); return }
        setAvailable(true)
        const plan = await api<{ enabled: boolean }>('/api/trips/plan', undefined, 'GET', controller.signal)
        if (typeof plan.enabled !== 'boolean') throw new Error('Invalid plan response')
        if (!controller.signal.aborted && generation === epoch.current) { setEnabled(plan.enabled); setError('') }
      }).catch(() => { if (!controller.signal.aborted && generation === epoch.current) setError('自主计划暂时没读到，可以重新读取。') })
    return () => { epoch.current += 1; controller.abort(); pending.current?.abort(); pending.current = null }
  }, [active, revision])
  async function toggle() {
    if (busy || enabled === null) return
    const generation = epoch.current, controller = new AbortController()
    pending.current = controller
    setBusy(true); setError('')
    try {
      const plan = await api<{ enabled: boolean }>('/api/trips/plan', { enabled: !enabled }, 'POST', controller.signal)
      if (typeof plan.enabled !== 'boolean') throw new Error('Invalid plan response')
      if (!controller.signal.aborted && generation === epoch.current) setEnabled(plan.enabled)
    } catch { if (!controller.signal.aborted && generation === epoch.current) setError('计划暂时没保存，请重新读取后再试。') }
    finally { if (pending.current === controller) pending.current = null; if (generation === epoch.current) setBusy(false) }
  }
  if (!available && !error) return null
  return <section className="settings-section" aria-label="自主出发计划">
    <h3>自主出发</h3>
    <p>北京时间08:00、18:00，它会按计划出门。每天最多5次，与手动出发共用额度；已有旅途时不另开一趟。</p>
    <label className="setting-row"><span>允许按计划自己出门</span>
      <input type="checkbox" checked={enabled === true} disabled={busy || enabled === null} onChange={() => void toggle()} />
    </label>
    <p className="hint">退出登录后计划仍会继续。关闭只暂停自主任务，手动出发仍可使用；已保存的经历会保留。</p>
    {error && <p role="alert">{error} <button type="button" onClick={() => setRevision(value => value + 1)}>重读自主计划</button></p>}
  </section>
}
