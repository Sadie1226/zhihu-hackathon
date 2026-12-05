import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { setImmediate } from 'node:timers'

const local = createRequire(import.meta.url)
const ts = local('typescript')
const componentUrl = new URL('../../components/app-shell/trip-actions.tsx', import.meta.url)
const flowUrl = new URL('../../components/app-shell/trip-action-flow.ts', import.meta.url)

export const settle = () => new Promise(resolve => setImmediate(resolve))
export function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/**
 * Executes the actual component/flow source with a small hook lifecycle driver.
 * It can preserve refs/state across effect cleanup/setup and detect writes after
 * unmount. This is a component-source regression, NOT a React renderer, browser,
 * Fast Refresh integration, or production reachability proof.
 */
export function tripActionsHarness({ advance, componentSource, dogId = 'dog_a' } = {}) {
  const slots = [], effects = [], commits = [], advancedIds = []
  let cursor = 0, mounted = false, stateWritesAfterUnmount = 0, changes = 0, creates = 0
  const react = {
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], value => {
        if (!mounted) stateWritesAfterUnmount++
        slots[index] = typeof value === 'function' ? value(slots[index]) : value
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(fn) {
      const index = cursor++
      effects[index] ??= {}
      effects[index].fn = fn
    },
  }
  const refresh = async () => {}
  const api = async (path, body, _method, signal) => {
    if (path.endsWith('/capabilities')) return { advance: true }
    if (path.includes('/trips?')) return { trips: [] }
    if (path.endsWith('/trips')) { creates++; return { trip: { id: 'saved_trip', status: 'pending' } } }
    if (path.endsWith('/advance')) {
      const id = path.split('/').at(-2)
      advancedIds.push(id)
      return advance(signal, id, body)
    }
    throw Error('Unexpected request ' + path)
  }
  function load(url, source, extra = {}) {
    const code = ts.transpileModule(source ?? readFileSync(url, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
    const exports = {}
    vm.runInNewContext(code, {
      exports,
      require(name) {
        if (name === 'react') return react
        if (name === './shell') return { api, useAppShell: () => ({ refresh, committed(change) { commits.push(change) } }) }
        if (name === './response') return { identityAccessDenied: error => [401, 403, 404].includes(error?.status) }
        if (name === './shell.module.css') return { default: {} }
        if (name in extra) return extra[name]
        return local(name)
      },
      AbortController, DOMException: globalThis.DOMException, globalThis, console,
    }, { filename: fileURLToPath(url) })
    return exports
  }
  const flow = load(flowUrl)
  const { TripActions } = load(componentUrl, componentSource, { './trip-action-flow': flow })
  function render() {
    cursor = 0
    return TripActions({ dogId, trip: null, disabled: false, onChanged() { changes++ } })
  }
  function mount() {
    mounted = true
    render()
    for (const effect of effects.filter(Boolean)) effect.cleanup = effect.fn()
  }
  function unmount() {
    mounted = false
    for (const effect of effects.filter(Boolean)) effect.cleanup?.()
  }
  function replayEffects() {
    for (const effect of effects.filter(Boolean)) effect.cleanup?.()
    for (const effect of effects.filter(Boolean)) effect.cleanup = effect.fn()
  }
  function actionButton(node) {
    if (!node || typeof node !== 'object') return null
    if (node.type === 'button' && typeof node.props?.onClick === 'function') return node
    for (const child of [node.props?.children].flat(Infinity)) {
      const found = actionButton(child)
      if (found) return found
    }
    return null
  }
  return {
    mount, unmount, replayEffects, render,
    button() { return actionButton(render()) },
    click() {
      const button = actionButton(render())
      if (!button) throw new Error('Departure action button is missing')
      button.props.onClick()
    },
    actionRef() { return slots.find(value => value?.current instanceof AbortController) },
    get commits() { return commits }, get changes() { return changes },
    get advancedIds() { return advancedIds }, get creates() { return creates },
    get stateWritesAfterUnmount() { return stateWritesAfterUnmount },
    text() { return JSON.stringify(render().props.children) },
  }
}
