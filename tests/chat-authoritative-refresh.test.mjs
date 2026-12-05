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

test('review regression: authoritative refresh removes a reply that is no longer displayable', async () => {
  const originalFetch = globalThis.fetch
  let hide = false
  const reply = () => hide
    ? { status: 'failed', text: null, model: 'synthetic', createdAt: null, retriable: false }
    : { status: 'done', text: '旧回复包含蜘蛛', model: 'synthetic', createdAt: '2026-12-05T00:00:01.000Z', retriable: false }
  globalThis.fetch = async () => Response.json({ messages: [{ id: 'chat_one', dogId: 'dog_one', text: '主人消息保留',
    createdAt: '2026-12-05T00:00:00.000Z', reply: reply() }], nextBefore: null, modelConfigured: true })
  const container = dom.window.document.createElement('div'); dom.window.document.body.append(container)
  const root = createRoot(container)
  try {
    await React.act(async () => { root.render(React.createElement(ChatPanel, { dogId: 'dog_one', active: true })); await delay(0) })
    assert.match(container.textContent, /旧回复包含蜘蛛/)
    hide = true
    await React.act(async () => {
      [...container.querySelectorAll('button')].find(button => button.textContent === '重新读取聊天记录').click()
      await delay(0)
    })
    console.log(JSON.stringify({ observed: 'authoritative-hidden-client-refresh', stillVisible: container.textContent.includes('旧回复包含蜘蛛') }))
    assert.doesNotMatch(container.textContent, /旧回复包含蜘蛛/)
    assert.match(container.textContent, /主人消息保留/)
  } finally {
    await React.act(async () => root.unmount())
    container.remove(); globalThis.fetch = originalFetch
  }
})
