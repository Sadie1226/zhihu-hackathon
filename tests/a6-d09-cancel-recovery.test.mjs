/* global DOMException */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountTripActions, settle } from './helpers/a6-d-react-host.mjs'

const done = id => ({ trip: { id, status: 'done' }, phase: 'confirmed' })
const TRIP = 'trip_saved'

/**
 * 受控传输：每次 advance 拿到一道闸。
 * `onAbort: 'reject'` 模拟 fetch 被 abort（最常见的取消路径）；`'resolve'` 模拟
 * 「响应已经到达传输层、abort 与成功回包同时发生」——组件自己必须挡住它。
 */
function gate(routes = {}) {
  const state = { attempts: [], trips: routes.trips ?? (() => []), creates: 0 }
  const api = {
    trips: () => state.trips(),
    create: () => { state.creates++; return { id: TRIP, status: 'pending' } },
    // 交给宿主：让成功回包越过 abort 检查，用于「迟到成功」的定向取证。
    settleDespiteAbort: routes.settleDespiteAbort === true,
    advance: ({ id, signal }) => new Promise((resolve, reject) => {
      const entry = { id, onAbort: routes.onAbort ?? 'reject', resolve, settled: false }
      state.attempts.push(entry)
      signal.addEventListener('abort', () => {
        entry.aborted = true
        if (entry.onAbort === 'reject') {
          entry.settled = true
          reject(new DOMException('Aborted', 'AbortError'))
          return
        }
        // defer：只记状态、不结算。用来构造「abort 已发生、回包仍未到」的真实顺序；
        // 上一版在这里立刻 resolve，等于让旧回包抢在新实例挂载之前就结束了。
        if (entry.onAbort === 'defer') return
        // 取消与成功回包撞在一起：传输层仍然把成功交上来。
        entry.settled = true
        resolve(done(id))
      }, { once: true })
    }),
  }
  return { api, state }
}

test('D-A6-09 同实例 effect 重建取消在途请求：锁归还、按钮可继续，重试不另开一趟', async () => {
  const { api, state } = gate()
  const view = await mountTripActions({ routes: api })

  await view.click()
  assert.equal(state.attempts.length, 1)
  assert.equal(state.attempts[0].id, TRIP)
  assert.equal(state.creates, 1, '首击应为这趟意图建一次')
  assert.equal(view.busy(), 'true', '自证首击确实进了忙碌态')

  // effect 依赖变化 → cleanup 取消在途请求，setup 重建（同实例，不是卸载）
  await view.replayEffect()
  assert.equal(state.attempts[0].settled, true, 'abort 必须真的打断在途请求')
  assert.equal(view.busy(), 'false', '取消后必须归还锁')
  assert.equal(view.buttonDisabled(), false, '取消后按钮必须可点')
  assert.match(view.text(), /读取已中断/)
  assert.match(view.text(), /可以继续看看/, '要给用户可继续的出口，不是沉默')
  assert.equal(view.calls.committed, undefined, '取消不得广播任何 committed')
  assert.equal(view.calls.changed, undefined, '取消不得宣告数据变更')

  // 再来一击：必须接着原趟，不能新开
  await view.click()
  assert.equal(state.attempts.length, 2)
  assert.equal(state.attempts[1].id, TRIP, '重试必须打在已保存的那一趟上')
  assert.equal(state.creates, 1, '重试不得再 create')

  state.attempts[1].resolve(done(TRIP))
  await settle()
  assert.equal(view.busy(), 'false')
  assert.match(view.text(), /记录已更新/)
  assert.equal(view.calls.changed, 1)
  assert.deepEqual(view.calls.committed?.map(change => change.resource), ['journal', 'exchanges', 'invitations'])
  await view.unmount()
})

test('D-A6-09 取消后回包即使「已在路上」也迟到成功：不显示、不广播、不改数据', async () => {
  // settleDespiteAbort：让宿主不要先抛 AbortError，成功回包必须真的越过宿主边界。
  const { api, state } = gate({ onAbort: 'resolve', settleDespiteAbort: true })
  const view = await mountTripActions({ routes: api })

  await view.click()
  assert.equal(state.attempts.length, 1)
  await view.replayEffect()
  await settle()

  // 先自证这一条测的确实是「已交入的迟到成功」，而不是被宿主挡掉之后什么都没发生。
  assert.equal(state.attempts[0].aborted, true, '自证请求已被取消')
  assert.equal(view.calls.deliveredAfterAbort.length, 1,
    '成功回包必须越过宿主边界交出，否则这条用例证明不了产品自己拒用')
  assert.equal(view.calls.deliveredAfterAbort[0].tripId, TRIP)

  assert.doesNotMatch(view.text(), /记录已更新/, '取消后的成功回包不得变成可见内容')
  assert.match(view.text(), /读取已中断/)
  assert.equal(view.busy(), 'false')
  assert.equal(view.calls.committed, undefined, '取消后的迟到成功不得广播')
  assert.equal(view.calls.changed, undefined)
  await view.unmount()
})

test('D-A6-09 取消后连列表都读不到时，重试仍回到原趟而不是新开第二趟', async () => {
  const { api, state } = gate()
  const view = await mountTripActions({ routes: api })

  await view.click()
  assert.equal(state.creates, 1)
  await view.replayEffect()

  // 丢包/读不到：列表返回空。没有 retryTripId 的实现会在这里 create 第二趟。
  state.trips = () => []
  await view.click()
  assert.equal(state.attempts.length, 2)
  assert.equal(state.attempts[1].id, TRIP, '空列表下仍须打原趟')
  assert.equal(state.creates, 1, '空列表下不得新开一趟')

  state.attempts[1].resolve(done(TRIP))
  await settle()
  assert.match(view.text(), /记录已更新/)
  await view.unmount()
})

test('D-A6-09 换身份：旧实例卸载只 abort 不结算，新身份挂好后才放旧成功，旧回包不得渗入新页面', async () => {
  // defer：卸载触发的 abort 只记状态，旧请求保持未结算——真实的重载/换号就是这个顺序。
  const oldSide = gate({ onAbort: 'defer', settleDespiteAbort: true })
  const oldView = await mountTripActions({ routes: oldSide.api, dogId: 'dog_old' })
  const order = []

  await oldView.click()
  order.push('old-clicked')
  assert.equal(oldSide.state.attempts.length, 1)
  assert.equal(oldSide.state.attempts[0].settled, false, '自证：首击后旧请求仍在途')

  await oldView.unmount()
  order.push('old-unmounted')
  assert.equal(oldSide.state.attempts[0].aborted, true, '卸载必须真的 abort 旧请求')
  assert.equal(oldSide.state.attempts[0].settled, false,
    'abort 只许记录，不得结算——上一版就是在这里提前 resolve，导致「新实例挂好后才到」不成立')

  const newSide = gate()
  const newView = await mountTripActions({ routes: newSide.api, dogId: 'dog_new' })
  order.push('new-mounted')
  const newTextBefore = newView.text()

  // 新身份已经挂好、快照已取，此刻才把旧账号的成功回包放出来。
  oldSide.state.attempts[0].resolve(done(TRIP))
  order.push('old-delivered')
  await settle()

  assert.equal(oldView.calls.deliveredAfterAbort.length, 1,
    '旧成功必须在新实例挂载后越过宿主边界，不能由宿主提前转成 AbortError')
  assert.equal(oldView.calls.deliveredAfterAbort[0].tripId, TRIP)

  assert.deepEqual(order, ['old-clicked', 'old-unmounted', 'new-mounted', 'old-delivered'],
    '旧回包必须晚于新实例挂载才到达，这条顺序不成立则整项无意义')
  assert.doesNotMatch(newView.text(), /记录已更新|读取已中断|这趟带回/, '新账号页面不得出现旧账号的回包痕迹')
  assert.equal(newView.text(), newTextBefore, '新账号页面文本不得被旧回包改动')
  assert.equal(newView.busy(), 'false')
  assert.equal(newView.calls.committed, undefined, '旧账号回包不得在新账号上下文广播')
  assert.equal(newView.calls.changed, undefined)

  // 旧实例自己的广播也必须为空：卸载后的迟到成功不能算数
  assert.equal(oldView.calls.committed, undefined)
  assert.equal(oldView.calls.changed, undefined)

  // 新账号仍能正常干活，且用的是它自己的 dogId
  await newView.click()
  assert.equal(newSide.state.attempts.length, 1)
  assert.equal(newSide.state.attempts[0].id, TRIP)
  newSide.state.attempts[0].resolve(done(TRIP))
  await settle()
  assert.match(newView.text(), /记录已更新/)
  await newView.unmount()
})
