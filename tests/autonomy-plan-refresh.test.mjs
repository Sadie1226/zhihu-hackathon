import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const project = process.cwd()
const require = createRequire(project + '/package.json')
const { JSDOM } = require(process.env.A6D_JSDOM ?? 'jsdom')
const ts = require('typescript')
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://local.test/home', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'Node']) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const React = require('react'), { createRoot } = require('react-dom/client')

test('review: a delayed old plan write response must not override a re-opened authoritative read', async () => {
  let release
  const file = project + '/components/app-shell/system-panels.tsx'
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText
  const module = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', code + '\nexports.ReviewPlan = AutonomySetting;')(
    module.exports, name => {
      if (name === './shell') return { api: async (url, body) => {
        if (url.endsWith('capabilities')) return { autonomy: true }
        if (body) return new Promise(done => { release = () => done({ enabled: false }) })
        return { enabled: true }
      } }
      if (name === 'next/navigation') return { useRouter: () => ({}) }
      if (name === '@/components/v25/presentation') return {}
      if (name === './identity-copy') return {}
      return require(name)
    }, module, file, dirname(file),
  )
  const container = dom.window.document.createElement('div'); dom.window.document.body.append(container)
  const root = createRoot(container)
  const render = async active => React.act(async () => { root.render(React.createElement(module.exports.ReviewPlan, { active })); await delay(0) })
  try {
    await render(true)
    const input = () => container.querySelector('input')
    assert.equal(input().checked, true)
    await React.act(async () => { input().click(); await delay(0) })
    assert.equal(typeof release, 'function')
    await render(false)
    await render(true)
    assert.equal(input().checked, true, 'latest server read says plan enabled')
    await React.act(async () => { release(); await delay(0) })
    console.log(JSON.stringify({ observed: 'old-plan-toggle-after-reopen', checked: input().checked }))
    assert.equal(input().checked, true, 'old response must not override current authoritative plan')
  } finally { await React.act(async () => root.unmount()); container.remove() }
})
