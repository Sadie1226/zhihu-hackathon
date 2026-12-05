/* global fetch, setTimeout */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

/**
 * 真实 React 19 + jsdom 渲染真实组件源码。
 *
 * 与「自己模拟 hooks」的区别：state/ref/effect 的语义、cleanup 顺序、批处理、
 * 卸载后的 setState 行为都由 React 自己决定，不由本文件假设。
 * 边界：`./shell` 的 `api` 是宿主提供的同形 fetch 包装（产品 shell.tsx 依赖
 * next/navigation 与整棵面板树，不适合在 jsdom 里整块加载）；`readShellResponse`
 * 与 `useAppShell` 用的是产品真实源码。真实 Next 运行时由浏览器层覆盖。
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

const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
  url: 'http://local.test/trip', pretendToBeVisual: true,
})
const { window } = dom
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Event', 'CustomEvent', 'Node', 'MutationObserver', 'getComputedStyle']) {
  // Node 22 的 navigator 只有 getter，必须用 defineProperty 覆盖。
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const react = require('react')
const reactDomClient = require('react-dom/client')

/** 在产品源码目录下转译单个模块，并注入依赖覆盖。 */
function loadModule(file, overrides = {}) {
  const source = readFileSync(file, 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022, esModuleInterop: true,
    },
  }).outputText
  const module = { exports: {} }
  const localRequire = name => {
    if (name in overrides) return overrides[name]
    if (name === 'react') return react
    if (name === 'react/jsx-runtime') return require('react/jsx-runtime')
    return require(name)
  }
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    module.exports, localRequire, module, file, dirname(file),
  )
  return module.exports
}

const response = loadModule(resolve(root, 'components/app-shell/response.ts'))
const context = loadModule(resolve(root, 'components/app-shell/context.ts'), { react })
// A6D_FLOW 允许把流程模块换成另一版源码：用来做「这条用例是否真的只吃这一处修补」的验证。
const flowModule = loadModule(process.env.A6D_FLOW
  ? resolve(root, process.env.A6D_FLOW)
  : resolve(root, 'components/app-shell/trip-action-flow.ts'))

/** 与产品 shell.tsx 的 api 同形：同 fetch 选项、同错误类型。 */
async function api(url, body, method = 'POST', signal) {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : method,
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  return response.readShellResponse(res)
}

const tick = (ms = 0) => new Promise(done => setTimeout(done, ms))
const settle = () => tick(0)

/**
 * 挂载一个真实的 TripActions 实例。
 * routes 决定 transport 行为；每次挂载都是新的「账号/页面实例」。
 */
export async function mountTripActions({ dogId, routes, shell }) {
  const calls = { list: 0, create: 0, advance: [], aborted: [], deliveredAfterAbort: [] }
  const shellValue = {
    session: null, error: '', refresh: shell?.refresh ?? (async () => {}),
    updateDog() {}, reducedMotion: false, setReducedMotion() {},
    openPanel() {}, closePanel() {}, registerFeature: () => () => {},
    features: [], bindings: {}, revisions: {},
    committed: change => { calls.committed = [...(calls.committed ?? []), change] },
    ...shell?.value,
  }

  globalThis.fetch = async (url, init = {}) => {
    const signal = init.signal
    const path = String(url)
    const reply = payload => ({ ok: true, status: 200, async json() { return payload } })
    if (signal?.aborted) throw new window.DOMException('The operation was aborted', 'AbortError')
    if (path.endsWith('/capabilities')) return reply({ advance: true })
    if (path.includes('/trips?limit=')) { calls.list++; return reply({ trips: routes.trips() }) }
    if (path.endsWith('/trips')) {
      calls.create++
      // 请求体里带着客户端幂等键：键稳定性必须能从这里观测，不能只数 create 次数。
      const body = init.body ? JSON.parse(String(init.body)) : undefined
      return reply({ trip: routes.create({ signal, requestId: body?.requestId, trigger: body?.trigger }) })
    }
    if (path.endsWith('/advance')) {
      const id = decodeURIComponent(path.split('/').at(-2))
      calls.advance.push(id)
      const value = await routes.advance({ id, signal })
      if (signal?.aborted) {
        // 真实 fetch 在 abort 后不会把成功交给调用方。默认保持这个语义；
        // `settleDespiteAbort` 是专供「迟到成功」的传输模式：让回包越过宿主边界，
        // 好让用例看到产品自己拒不拒它，而不是被宿主先挡掉。
        if (routes.settleDespiteAbort !== true) {
          throw new window.DOMException('The operation was aborted', 'AbortError')
        }
        calls.deliveredAfterAbort.push({ id, tripId: value?.trip?.id ?? null })
      }
      return reply(value)
    }
    throw new Error('Unexpected request ' + path)
  }

  // A6D_COMPONENT 允许把组件换成另一版源码：用来做「这条用例是否真的只吃新补丁」的负验证。
  const componentPath = process.env.A6D_COMPONENT
    ? resolve(root, process.env.A6D_COMPONENT)
    : resolve(root, 'components/app-shell/trip-actions.tsx')
  const component = loadModule(componentPath, {
    react,
    './shell': { api, useAppShell: context.useAppShell },
    './response': response,
    './shell.module.css': { default: {} },
    './trip-action-flow': flowModule,
  })

  const container = window.document.createElement('div')
  window.document.body.appendChild(container)
  const root_ = reactDomClient.createRoot(container)
  const props = { dogId: dogId ?? 'dog_a', trip: null, disabled: false, onChanged: () => { calls.changed = (calls.changed ?? 0) + 1 } }

  const render = async () => {
    await react.act(async () => {
      root_.render(react.createElement(
        context.ShellContext.Provider, { value: shellValue },
        react.createElement(component.TripActions, props),
      ))
    })
    await settle()
  }

  /** 模拟「同实例、effect 依赖变化」：换 refresh 身份让 effect cleanup+setup 重跑。 */
  const replayEffect = async () => {
    shellValue.refresh = async () => {}
    await render()
  }

  const unmount = async () => { await react.act(async () => { root_.unmount() }) }

  await render()
  const section = () => container.querySelector('section[aria-label="出行操作"]')
  const button = () => section()?.querySelector('button') ?? null
  return {
    calls, container, render, replayEffect, unmount,
    click: async () => {
      const target = button()
      if (!target) throw new Error('按钮不存在：' + container.textContent)
      await react.act(async () => { target.click() })
      await settle()
    },
    busy: () => section()?.getAttribute('aria-busy'),
    buttonLabel: () => button()?.textContent ?? null,
    buttonDisabled: () => button()?.disabled ?? null,
    text: () => container.textContent ?? '',
    html: () => container.innerHTML,
  }
}

export { tick, settle }
