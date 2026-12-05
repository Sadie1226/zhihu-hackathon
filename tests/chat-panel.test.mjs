import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { interpretChatResponse } from '../lib/chat/transport.ts'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { CHAT_REPLY_SQL } from '../lib/messages/chat-schema.ts'
import { createChatHandlers } from '../lib/messages/chat-http.ts'

const require = createRequire(import.meta.url), { JSDOM } = require(process.env.A6D_JSDOM ?? 'jsdom'), ts = require('typescript')
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://local.test/home', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'Node']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const React = require('react'), { createRoot } = require('react-dom/client')
const file = resolve('app/(b)/b4-chat-panel.tsx')
const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
} }).outputText
const module = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', code)(module.exports, name => {
  if (name === '../../lib/chat/transport') return { interpretChatResponse }
  if (name === '../../contracts/chat') return { CHAT_TEXT_MAX_CHARS: 200 }
  if (name.endsWith('.css')) return {}
  return require(name)
}, module, file, dirname(file))
const { ChatPanel } = module.exports
const settle = () => React.act(async () => { await delay(0) })

async function host(t, model) {
  const { db } = mailboxDatabase(t, a4Migrations); db.exec(CHAT_REPLY_SQL)
  const owner = ownedDog(db, 'chat_ui_owner'), other = ownedDog(db, 'chat_ui_other')
  const handlers = createChatHandlers(db, { model })
  const calls = [], state = { failSavedResponse: false, actor: owner }
  const fetchBefore = globalThis.fetch
  globalThis.fetch = async (path, init = {}) => {
    const raw = init.body ? JSON.parse(init.body) : undefined
    calls.push({ path: String(path), raw })
    const req = new Request('http://local.test' + path, { ...init,
      headers: { ...init.headers, cookie: state.actor.cookie } })
    if (String(path).includes('?')) return handlers.history(req)
    if (String(path).endsWith('/reply')) return handlers.reply(req)
    const saved = await handlers.save(req)
    if (state.failSavedResponse) { state.failSavedResponse = false; throw new Error('response lost after persisted') }
    return saved
  }
  const container = dom.window.document.createElement('div'); dom.window.document.body.append(container)
  const root = createRoot(container)
  const render = async props => React.act(async () => { root.render(React.createElement(ChatPanel, {
    dogId: owner.id, active: true, reducedMotion: true, onClose() {}, onCommitted() {}, ...props,
  })); await delay(0) })
  const input = async value => React.act(async () => {
    const node = container.querySelector('textarea')
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(node, value)
    node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  const submit = async () => React.act(async () => {
    container.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); await delay(0)
  })
  const click = async label => React.act(async () => {
    const button = [...container.querySelectorAll('button')].find(node => node.textContent.includes(label))
    assert.ok(button, 'button exists: ' + label); button.click(); await delay(0)
  })
  const close = async () => { await React.act(async () => root.unmount()); container.remove(); globalThis.fetch = fetchBefore }
  return { db, owner, other, container, state, calls, render, input, submit, click, close }
}

test('formal chat real React lost saved response keeps same intent, reads persisted AI and refreshes privately', async t => {
  const h = await host(t, { name: 'ui-controlled', generate: async () => '我在这里。' })
  try {
    await h.render(); await settle()
    await h.input('想和你说句话'); h.state.failSavedResponse = true
    await h.submit(); await settle()
    assert.match(h.container.textContent, /原文和消息编号已保留/)
    assert.equal(h.container.querySelector('textarea').value, '想和你说句话')
    assert.equal(h.db.prepare('SELECT count(*) n FROM chat_message').get().n, 1)
    await h.submit(); await settle()
    const saves = h.calls.filter(call => call.path === '/api/chat')
    assert.equal(saves.length, 2); assert.deepEqual(saves[0].raw, saves[1].raw)
    assert.equal(h.db.prepare('SELECT count(*) n FROM chat_message').get().n, 1)
    assert.match(h.container.textContent, /我在这里/); assert.doesNotMatch(h.container.textContent, /本机示例|发一条（示例）/)
    assert.equal(h.container.querySelector('textarea').value, '')
    await h.click('重新读取聊天记录'); await settle()
    assert.match(h.container.textContent, /我在这里/)
    h.state.actor = h.other; await h.render({ dogId: h.other.id }); await settle()
    assert.doesNotMatch(h.container.textContent, /想和你说句话|我在这里/)
  } finally { await h.close() }
})

test('formal chat real React retries AI only after saved message generation fails', async t => {
  let generations = 0
  const h = await host(t, { name: 'ui-controlled', generate: async () => { if (++generations === 1) throw new Error('offline'); return '收到啦。' } })
  try {
    await h.render(); await settle(); await h.input('今天下雨了'); await h.submit(); await settle()
    assert.match(h.container.textContent, /消息已保存，AI回复暂时失败/)
    await h.click('重试AI回复'); await settle()
    assert.match(h.container.textContent, /收到啦/)
    assert.equal(h.calls.filter(call => call.path === '/api/chat').length, 1)
    assert.equal(h.calls.filter(call => call.path === '/api/chat/reply').length, 2)
    assert.equal(h.db.prepare('SELECT count(*) n FROM chat_message').get().n, 1)
  } finally { await h.close() }
})

test('formal chat real React ignores old identity late model response and preserves read-failure draft', async t => {
  let release, started = false
  const gate = new Promise(resolve => { release = resolve })
  const h = await host(t, { name: 'ui-controlled', generate: async () => { started = true; await gate; return '旧身份的私密回复' } })
  try {
    await h.render(); await settle(); await h.input('旧身份私密文字'); await h.submit(); await settle()
    assert.equal(started, true)
    h.state.actor = h.other; await h.render({ dogId: h.other.id }); await settle()
    await React.act(async () => { release(); await delay(0) }); await settle()
    assert.doesNotMatch(h.container.textContent, /旧身份的私密回复|旧身份私密文字/)
    await h.input('新身份未发草稿')
    const fetchCurrent = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('read unavailable') }
    await h.click('重新读取聊天记录'); await settle()
    assert.equal(h.container.querySelector('textarea').value, '新身份未发草稿')
    assert.match(h.container.textContent, /原有内容和草稿仍保留/)
    globalThis.fetch = fetchCurrent
  } finally { await h.close() }
})
