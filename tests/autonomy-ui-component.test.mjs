import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers'

const require = createRequire(import.meta.url)
const React = require('react')
const { act } = React
const { createRoot } = require('react-dom/client')
const { renderToStaticMarkup } = require('react-dom/server')
const ts = require('typescript')
const { JSDOM } = require(process.env.A6D_JSDOM || 'jsdom')
const rootPath = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/trip' })
const document = dom.window.document
for (const name of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'Node']) {
  Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

function load(relative, overrides = {}) {
  const filename = resolve(rootPath, relative)
  const code = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText
  const module = { exports: {} }
  const localRequire = name => name in overrides ? overrides[name] : require(name)
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    module.exports, localRequire, module, filename, dirname(filename),
  )
  return module.exports
}
const flow = load('components/app-shell/trip-action-flow.ts')
const trip = { id: 'trip_saved', dogId: 'dog_a', seq: 1, status: 'running', trigger: 'auto',
  createdAt: '2026-12-05T00:00:00.000Z', startedAt: '2026-12-05T00:00:00.000Z', endedAt: null, wishId: null }
const settle = () => new Promise(done => setImmediate(done))

async function mounted(capabilities, overrides = {}) {
  const calls = []
  const refresh = async () => {}
  const { TripActions } = load('components/app-shell/trip-actions.tsx', {
    './shell': { api: async (url, body) => {
      calls.push({ url, body })
      if (url.endsWith('/capabilities')) return capabilities
      if (url.endsWith('/early-return')) return { trip: { ...trip, status: 'done' }, phase: 'confirmed' }
      throw new Error(`unexpected transport: ${url}`)
    }, useAppShell: () => ({ committed() {}, refresh }) },
    './response': { identityAccessDenied: () => false },
    './trip-action-flow': flow,
    './shell.module.css': { card: 'card', muted: 'muted' },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(React.createElement(TripActions, {
    dogId: 'dog_a', trip, disabled: false, onChanged() {}, ...overrides,
  })); await settle() })
  return { host, calls, async close() { await act(async () => root.unmount()); host.remove() } }
}

test('production capabilities never render an early-return control', async () => {
  const view = await mounted({ advance: true, autonomy: true, testEarlyReturn: false })
  try {
    assert.doesNotMatch(view.host.textContent, /测试：提前归来|独立测试工具/)
    assert.equal(view.calls.length, 1)
  } finally { await view.close() }
})

test('isolated test early return calls the explicit trip route and never creates another journey', async () => {
  const view = await mounted({ advance: true, autonomy: true, testEarlyReturn: true })
  try {
    const button = [...view.host.querySelectorAll('button')].find(item => item.textContent === '测试：提前归来')
    assert.ok(button)
    assert.equal(button.closest('aside')?.getAttribute('aria-label'), '独立测试工具')
    await act(async () => { button.click(); await settle() })
    assert.deepEqual(view.calls.filter(item => item.body !== undefined), [
      { url: '/api/trips/trip_saved/early-return', body: {} },
    ])
  } finally { await view.close() }
})

test('home paw views the existing trip without a departure POST', async () => {
  const view = await mounted({ advance: true, autonomy: true }, { placement: 'home' })
  try {
    const link = view.host.querySelector('a.departure-button')
    assert.equal(link?.getAttribute('href'), '/trip')
    assert.equal(link?.textContent, '查看旅途')
    assert.equal(link?.querySelector('svg')?.getAttribute('aria-hidden'), 'true')
    assert.equal(view.calls.filter(item => item.body !== undefined).length, 0)
  } finally { await view.close() }
})

test('the real-user home frame hides both adoption steps and development identity footer', () => {
  const { Frame } = load('components/v25/presentation.tsx', {
    'next/link': ({ children, ...props }) => React.createElement('a', props, children),
    '@/components/app-shell/shell': { useAppShell: () => ({ session: { provider: 'zhihu' } }) },
    '@/components/app-shell/use-feedback': { useFeedback: () => () => {} },
    './theme.css': {}, './integration.css': {},
  })
  const html = renderToStaticMarkup(React.createElement(Frame, { step: 'home' }, '小屋内容'))
  assert.doesNotMatch(html, /领养步骤|领养流程|模拟知乎|真实账号需重新领养/)
  assert.match(html, /小屋内容/)
})
