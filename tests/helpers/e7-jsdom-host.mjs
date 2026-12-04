/* global setTimeout */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

/**
 * 真实 React 19 + jsdom 渲染手账页整块组件。
 *
 * 与 A6 的 trip-actions 宿主不同，手账引用了 `@/` 别名、CSS module、next/link
 * 和一层较深的组件树，所以这里做的是「最小模块图加载」：按 TS 转译后递归解析
 * 相对路径与 `@/`，CSS 与 next/* 用哑桩，其余保持产品源码。
 * 只读渲染，不模拟服务端；数据通过 `client` 注入，不发起真实请求。
 */
function loadJsdom() {
  const candidates = [
    process.env.A6D_JSDOM,
    resolve(root, '../_tools/jsdom/node_modules/jsdom'),
    'jsdom',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { return require(candidate) } catch { /* try next */ }
  }
  throw new Error('jsdom 不可用：设置 A6D_JSDOM 指向 jsdom 包目录')
}

const { JSDOM } = loadJsdom()
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://local.test/journal', pretendToBeVisual: true,
})
const { window } = dom
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'CustomEvent', 'Node', 'MutationObserver', 'getComputedStyle']) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const react = require('react')
const reactDomClient = require('react-dom/client')

const MODULE_EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']

function resolveSpec(spec, fromFile) {
  let base
  if (spec.startsWith('@/')) base = resolve(root, spec.slice(2))
  else if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec)
  else return null
  for (const extension of MODULE_EXTENSIONS) {
    const candidate = base + extension
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

/** CSS module 桩：任何类名取到空串，不会污染文本断言。 */
const cssStub = new Proxy({}, { get: () => '' })
// default 导入在 CommonJS 下会过 __importDefault；不声明 __esModule 会被再包一层，
// 组件就变成对象而不是函数（React 会报 Element type is invalid）。
const stubLink = { __esModule: true, default: props => react.createElement('a', { href: props.href }, props.children) }

const cache = new Map()

function load(file) {
  const cached = cache.get(file)
  if (cached) return cached.exports
  const module = { exports: {} }
  // 先入缓存：组件树里有循环引用，不能等执行完再登记。
  cache.set(file, module)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    },
  }).outputText
  const localRequire = name => {
    if (name === 'react') return react
    if (name === 'react/jsx-runtime' || name === 'react/jsx-dev-runtime') return require(name)
    if (name === 'next/link') return stubLink
    if (name.startsWith('next/')) return {}
    if (name.endsWith('.css')) return cssStub
    const target = resolveSpec(name, file)
    if (target) return load(target)
    return require(name)
  }
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    module.exports, localRequire, module, file, dirname(file),
  )
  return module.exports
}

const tick = (ms = 0) => new Promise(done => setTimeout(done, ms))
const settle = () => tick(0)

/** 等待 effect 链与列表渲染稳定：手账会对 inbox/outbox/trips 各发一轮。 */
async function flush(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) await settle()
}

export async function mountJournalView({ client, dogId = 'dog_a', initialTab = 'letters', props = {} } = {}) {
  // E7_COMPONENT 允许换一版手账源码：用来验证某条用例是否真的只吃这一处修补。
  const componentPath = process.env.E7_COMPONENT
    ? resolve(root, process.env.E7_COMPONENT)
    : resolve(root, 'components/e7/journal-view.tsx')
  const { JournalView } = load(componentPath)
  const container = window.document.createElement('div')
  window.document.body.appendChild(container)
  const root_ = reactDomClient.createRoot(container)

  await react.act(async () => {
    root_.render(react.createElement(JournalView, { dogId, client, initialTab, ...props }))
  })
  await flush()

  const text = () => container.textContent ?? ''
  const buttons = () => Array.from(container.querySelectorAll('button'))
  return {
    container,
    text,
    html: () => container.innerHTML,
    buttons,
    buttonByText: label => buttons().find(button => (button.textContent ?? '').includes(label)) ?? null,
    click: async label => {
      const target = buttons().find(button => (button.textContent ?? '').includes(label))
      if (!target) throw new Error(`找不到按钮「${label}」，当前按钮：${buttons().map(b => b.textContent).join(' | ')}`)
      await react.act(async () => { target.click() })
      await flush()
    },
    count: needle => text().split(needle).length - 1,
    unmount: async () => { await react.act(async () => { root_.unmount() }) },
  }
}

export { flush, settle }
