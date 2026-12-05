import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const project = process.cwd()
const require = createRequire(project + '/package.json')
const { JSDOM } = require(process.env.A6D_JSDOM ?? 'jsdom')
const ts = require('typescript')
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://local.test/home', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'Node']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const React = require('react'), { createRoot } = require('react-dom/client')
const file = resolve(project, 'app/(b)/b4-chat-panel.tsx')
const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
} }).outputText
const module = { exports: {} }
new Function('exports', 'require', 'module', '__filename', '__dirname', code)(module.exports, name => {
  if (name === '../../lib/chat/transport') return { interpretChatResponse() { throw new Error('not a send test') } }
  if (name === '../../contracts/chat') return { CHAT_TEXT_MAX_CHARS: 200 }
  if (name.endsWith('.css')) return {}
  return require(name)
}, module, file, dirname(file))
const { ChatPanel } = module.exports

test('owner-only chat keeps all 41 paged owner words and draft while never rendering supplied legacy reply fields', async () => {
  const originalFetch = globalThis.fetch
  let refreshed = false
  const old = { id: 'old_one', dogId: 'dog_one', text: '较早的主人原文', createdAt: '2026-12-04T00:00:00.000Z',
    reply: { status: 'done', text: '旧AI回复包含蜘蛛', model: 'legacy', createdAt: '2026-12-04T00:00:01.000Z', retriable: false } }
  const recent = Array.from({ length: 40 }, (_, index) => ({ id: 'recent_' + index, dogId: 'dog_one',
    text: '近期主人消息' + index, createdAt: new Date(Date.parse('2026-12-05T00:00:00.000Z') + index * 1000).toISOString() }))
  const calls = []
  globalThis.fetch = async path => {
    calls.push(String(path))
    return Response.json(String(path).includes('before=') ? { messages: [old], nextBefore: null }
      : { messages: recent.map(row => ({ ...row, reply: { status: 'done', text: refreshed ? '新的旧式模型文本' : '另一个旧式回复' } })), nextBefore: 'recent_0' })
  }
  const container = dom.window.document.createElement('div'); dom.window.document.body.append(container)
  const root = createRoot(container)
  const click = async label => React.act(async () => {
    [...container.querySelectorAll('button')].find(button => button.textContent === label).click(); await delay(0)
  })
  try {
    await React.act(async () => { root.render(React.createElement(ChatPanel, { dogId: 'dog_one', active: true })); await delay(0) })
    await click('读取更早的聊天')
    assert.match(container.textContent, /较早的主人原文/)
    await React.act(async () => {
      const input = container.querySelector('textarea')
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(input, '尚未发送的草稿')
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); await delay(0)
    })
    refreshed = true
    await click('重新读取聊天记录')
    await React.act(async () => { dom.window.dispatchEvent(new dom.window.Event('focus')); await delay(0) })
    await React.act(async () => { dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); await delay(0) })
    assert.match(container.textContent, /较早的主人原文/)
    assert.equal(container.querySelectorAll('[class*=bubbleOwner]').length || container.textContent.match(/ · 已保存/g).length, 41)
    assert.equal(container.querySelector('textarea').value, '尚未发送的草稿')
    assert.doesNotMatch(container.textContent, /旧AI回复|蜘蛛|旧式模型|旧式回复|重试AI/)
    assert.equal(calls.some(path => path.includes('/reply')), false)
  } finally { await React.act(async () => root.unmount()); container.remove(); globalThis.fetch = originalFetch }
})
