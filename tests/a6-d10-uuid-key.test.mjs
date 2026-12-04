/* global window */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { mountTripActions, settle } from './helpers/a6-d-react-host.mjs'

/**
 * D 对 A「三项页面问题核查与最小修补方案」第 3 条的定向复核：
 * 手机 UUID 键稳定性 + 输入校验。
 *
 * 口径只取 A 已写明的验收条件，不假设实现细节：
 *   · native / 仅 getRandomValues / 两者皆无 三分支；
 *   · 键必须是服务端能接受的 UUIDv4；
 *   · 两者皆无时中文提示并停止创建（不写行、不用 Math.random / 时间戳拼号）；
 *   · 未知网络失败与丢包沿用原 key，409 后才允许换新意图新 key。
 *
 * 本文件在修补前（6d66a66 / 产品 74c384a）应为部分红：红的条目即缺陷成立，
 * 修补后应全绿。这是「修前红、修后绿」的双向对照，不是对实现的复述。
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CJK = /[\u4e00-\u9fa5]/
const TRIP = 'trip_saved'

const nativeCrypto = globalThis.crypto
const nativeRandoms = nativeCrypto.randomUUID.bind(nativeCrypto)
const nativeFill = nativeCrypto.getRandomValues.bind(nativeCrypto)

const SHAPES = {
  // 真 Safari/Chrome 安全上下文
  native: () => ({ randomUUID: nativeRandoms, getRandomValues: values => nativeFill(values) }),
  // 局域网 HTTP 手机：有安全随机源但没有 randomUUID
  fillOnly: () => ({ getRandomValues: values => nativeFill(values) }),
  // 极端兜底：两种安全随机都缺失
  none: () => ({}),
}

/**
 * 同时覆盖 Node 的 globalThis.crypto 与 jsdom 的 window.crypto。
 * 两者在测试进程里是不同的对象；产品源码读 globalThis，但实现若改读 window
 * 也不能让用例假绿。
 */
async function withCrypto(shape, fn) {
  const fake = SHAPES[shape]()
  const targets = [globalThis, globalThis.window].filter(Boolean)
  const saved = targets.map(target => ({ target, desc: Object.getOwnPropertyDescriptor(target, 'crypto') }))
  for (const { target } of saved) {
    Object.defineProperty(target, 'crypto', { value: fake, configurable: true, writable: true })
  }
  try {
    return await fn(fake)
  } finally {
    for (const { target, desc } of saved) {
      if (desc) Object.defineProperty(target, 'crypto', desc)
      else delete target.crypto
    }
  }
}

const done = id => ({ trip: { id, status: 'done' }, phase: 'confirmed' })

test('D-A6-10 用例里的 UUIDv4 口径必须与服务端校验逐字一致', () => {
  // 「键能过服务端」这件事不能靠我手抄正则来自证：直接比对服务端源码。
  const serverHttp = readFileSync(new URL('../lib/trips/http.ts', import.meta.url), 'utf8')
  assert.ok(serverHttp.includes(`${UUID_V4.source}/i`),
    '服务端的出行请求标识校验已改动，本文件所有「键有效」断言都要先重新核对')
})

test('D-A6-10 安全上下文有 randomUUID：直接用 native，键是 UUIDv4', async () => {
  await withCrypto('native', async () => {
    const keys = []
    const view = await mountTripActions({
      routes: {
        trips: () => [],
        create: ({ requestId }) => { keys.push(requestId); return { id: TRIP, status: 'pending' } },
        advance: ({ id }) => done(id),
      },
    })
    await view.click()

    assert.equal(keys.length, 1, '应只创建一次')
    assert.match(String(keys[0]), UUID_V4, '键必须是服务端可接受的 UUIDv4')
    assert.equal(view.busy(), 'false', '结束后必须归还锁')
    await view.unmount()
  })
})

test('D-A6-10 只有 getRandomValues（局域网 HTTP 手机）：仍能创建，且键是 UUIDv4', async () => {
  await withCrypto('fillOnly', async () => {
    const keys = []
    const view = await mountTripActions({
      routes: {
        trips: () => [],
        create: ({ requestId }) => { keys.push(requestId); return { id: TRIP, status: 'pending' } },
        advance: ({ id }) => done(id),
      },
    })
    await view.click()

    assert.doesNotMatch(view.text(), /is not a function/, '不得把英文 TypeError 暴露给用户')
    assert.equal(keys.length, 1, '缺 randomUUID 不应阻断创建')
    assert.match(String(keys[0]), UUID_V4, '兼容分支产出的键仍必须是 UUIDv4')
    assert.match(view.text(), CJK, '用户可见文案应是中文')
    await view.unmount()
  })
})

test('D-A6-10 安全随机能力全缺：中文提示、停止创建、不写行、按钮不卡死', async () => {
  await withCrypto('none', async () => {
    const keys = []
    const view = await mountTripActions({
      routes: {
        trips: () => [],
        create: ({ requestId }) => { keys.push(requestId); return { id: TRIP, status: 'pending' } },
        advance: ({ id }) => done(id),
      },
    })
    await view.click()

    assert.equal(keys.length, 0, '没有安全随机源时不得发出创建请求（不写行）')
    assert.equal(view.calls.create ?? 0, 0)
    assert.doesNotMatch(view.text(), /is not a function/, '必须是中文提示，不是英文 TypeError')
    assert.match(view.text(), CJK, '必须给用户可读的中文说明')
    assert.equal(view.busy(), 'false', '失败后必须归还锁')
    assert.equal(view.buttonDisabled(), false, '失败后必须能再点')

    // 不得用 Math.random / 时间戳拼号绕过：补上安全能力后应恢复正常创建
    await withCrypto('native', async () => {
      await view.click()
    })
    assert.equal(keys.length, 1, '恢复安全随机源后应能创建')
    assert.match(String(keys[0]), UUID_V4)
    await view.unmount()
  })
})

test('D-A6-10 创建回包丢失：重试沿用原 key，不新开一趟', async () => {
  await withCrypto('native', async () => {
    const keys = []
    const view = await mountTripActions({
      routes: {
        trips: () => [],
        create: ({ requestId }) => {
          keys.push(requestId)
          // 第一次：请求已到服务端、行已写入，但回包在路上丢了
          if (keys.length === 1) throw new Error('网络中断')
          return { id: TRIP, status: 'pending' }
        },
        advance: ({ id }) => done(id),
      },
    })

    await view.click()
    assert.equal(keys.length, 1)
    assert.equal(view.busy(), 'false', '失败后必须归还锁')

    await view.click()
    assert.equal(keys.length, 2, '丢包后应重发创建，而不是当作已完成')
    assert.equal(keys[1], keys[0], '重发必须沿用原 key，否则服务端会开出第二趟')
    assert.match(String(keys[1]), UUID_V4)
    await view.unmount()
  })
})

test('D-A6-10 创建被明确拒绝 409：旧 key 作废，新意图用新 key 并重读列表', async () => {
  await withCrypto('native', async () => {
    const keys = []
    let lists = 0
    const view = await mountTripActions({
      routes: {
        trips: () => { lists++; return [] },
        create: ({ requestId }) => {
          keys.push(requestId)
          if (keys.length === 1) {
            const conflict = new Error('conflict')
            conflict.status = 409
            throw conflict
          }
          return { id: TRIP, status: 'pending' }
        },
        advance: ({ id }) => done(id),
      },
    })

    await view.click()
    const listsAfterConflict = lists
    assert.equal(keys.length, 1)

    await view.click()
    assert.ok(lists > listsAfterConflict, '409 后必须先重读权威列表再决定是否创建')
    assert.equal(keys.length, 2)
    assert.notEqual(keys[1], keys[0], '明确拒绝后的新意图必须换新 key')
    assert.match(String(keys[1]), UUID_V4)
    await view.unmount()
  })
})

test('D-A6-10 取消/丢包不改变 key：同一次意图只应有一个键', async () => {
  await withCrypto('native', async () => {
    const keys = []
    const view = await mountTripActions({
      routes: {
        trips: () => [],
        create: ({ requestId }) => { keys.push(requestId); return { id: TRIP, status: 'pending' } },
        // 真实 fetch 被 abort 时会 reject，这里不能给一个永不落定的 promise
        advance: ({ signal }) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new window.DOMException('Aborted', 'AbortError')), { once: true })
        }),
      },
    })

    await view.click()
    assert.equal(keys.length, 1)
    await view.replayEffect() // effect 重建 → 取消在途
    await settle()
    assert.equal(view.busy(), 'false', '取消必须归还锁')

    await view.click()
    assert.equal(keys.length, 1, '已有在途趟时重试不得新建，键也就不得再生成')
    await view.unmount()
  })
})
