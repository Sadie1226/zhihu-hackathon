import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountJournalView } from './helpers/e7-jsdom-host.mjs'

/**
 * D 对 A「三项页面问题核查与最小修补方案」第 3 条的定向复核（封存这一半）：
 * 手账封存去重之后，隐私边界不得回退。
 *
 * 口径同样只取 A 已写明的内容：
 *   · 单张封存卡标题/状态/图标各一份（分组标题另算）；
 *   · 未到达收件没有正文/照片/拆信按钮；
 *   · 已到达仍可读回；未送达发件保留发件人自己的内容；
 *   · 已读/回应入口不回退。
 *
 * 在修补前（6d66a66）第 1、2 条应为红：同一张卡里标题与状态各出现两次。
 * 隐私那几条在修补前就应为绿——它们防的是「为了去重把不该露的内容露出来」。
 */

const DOG = 'dog_a'
const SECRET = '不该提前出现的私密正文'

const inboundSealed = {
  id: 'ex_sealed_1', fromDog: 'dog_b', toDog: DOG, kind: 'greeting',
  payload: { kind: 'greeting', line: SECRET, weather: '晴' },
  deliverAfterTripSeq: 3, createdAt: '2026-12-03T02:00:00.000Z',
  deliveredAt: null, repliedAt: null, readAt: null,
}

const inboundArrived = {
  id: 'ex_arrived_1', fromDog: 'dog_b', toDog: DOG, kind: 'greeting',
  payload: { kind: 'greeting', line: '已经到达的问候', weather: '晴' },
  deliverAfterTripSeq: 1, createdAt: '2026-12-02T02:00:00.000Z',
  deliveredAt: '2026-12-02T05:00:00.000Z', repliedAt: null, readAt: null,
}

const outboundPending = {
  id: 'ex_out_1', fromDog: DOG, toDog: 'dog_b', kind: 'greeting',
  payload: { kind: 'greeting', line: '我自己写的附言', weather: '晴' },
  deliverAfterTripSeq: 2, createdAt: '2026-12-03T01:00:00.000Z',
  deliveredAt: null, repliedAt: null, readAt: null,
}

function clientFor({ inbox, outbox }) {
  const calls = { read: 0 }
  return {
    calls,
    trips: async () => ({ trips: [], nextBeforeSeq: null }),
    finds: async () => ({ finds: [] }),
    message: async () => ({ message: null }),
    inbox: async () => ({ exchanges: inbox }),
    outbox: async () => ({ exchanges: outbox }),
    read: async () => { calls.read += 1; throw new Error('本轮不应写已读') },
    relations: async () => ({ relations: [] }),
  }
}

/** 把断言限定在「那一张卡」里：整页计数会被分组标题「在路上」带偏。 */
function cardHolding(view, needle) {
  return Array.from(view.container.querySelectorAll('article'))
    .find(card => (card.textContent ?? '').includes(needle)) ?? null
}

const occurrences = (haystack, needle) => haystack.split(needle).length - 1

test('D-A6-11 封存卡只保留一套：标题、状态、图标各一份', async () => {
  const view = await mountJournalView({
    client: clientFor({ inbox: [inboundSealed], outbox: [] }),
    dogId: DOG,
  })

  const card = cardHolding(view, '在路上')
  assert.ok(card, '封存收件应出现在列表里')
  const cardText = card.textContent ?? ''

  assert.equal(occurrences(cardText, '有一份东西还在路上'), 1,
    `一张封存卡里标题只该有一份，实际文本：${cardText}`)
  // 不能用子串计数：「在路上」本身就在标题「有一份东西还在路上」里。
  const statusBadges = Array.from(card.querySelectorAll('span'))
    .filter(span => (span.textContent ?? '').trim() === '在路上')
  assert.equal(statusBadges.length, 1,
    `一张封存卡里状态徽章只该有一枚，实际文本：${cardText}`)
  assert.equal(card.querySelectorAll('img').length, 1,
    '一张封存卡里信封图标只该有一个')
  await view.unmount()
})

test('D-A6-11 去重不得以泄露为代价：未到达收件没有正文、照片、拆信按钮', async () => {
  const client = clientFor({ inbox: [inboundSealed], outbox: [] })
  const view = await mountJournalView({
    client,
    dogId: DOG,
  })

  assert.ok(!view.text().includes(SECRET), '未送达的正文一个字都不能进 DOM')
  const card = cardHolding(view, '在路上')
  assert.ok(card, '封存收件应出现在列表里')
  // 信封图标是允许的；除它以外任何一张图都属于「内容提前露出」。
  const contentImages = Array.from(card.querySelectorAll('img'))
    .filter(image => !(image.getAttribute('src') ?? '').includes('mail.png'))
  assert.equal(contentImages.length, 0, '未到达的收件不得渲染任何内容图')
  assert.equal(view.buttons().filter(button => (button.textContent ?? '').includes('拆开看看')).length, 0,
    '未到达的收件不得出现拆信入口')
  assert.equal(client.calls.read, 0, '未到达收件不得写已读')
  await view.unmount()
})

test('D-A6-11 已到达仍能读回：拆开、看到正文、不重复写已读', async () => {
  const client = clientFor({ inbox: [inboundArrived], outbox: [] })
  client.read = async () => {
    client.calls.read++
    return { exchange: { ...inboundArrived, readAt: '2026-12-04T01:00:00.000Z' } }
  }
  const view = await mountJournalView({ client, dogId: DOG })

  assert.ok(view.text().includes('朋友的近况'),
    '已到达的收件应正常成卡')
  const openButton = view.buttons().find(button => (button.textContent ?? '').includes('拆开看看'))
  assert.ok(openButton, '已到达的收件必须还能拆开')

  await view.click('拆开看看')
  assert.ok(view.text().includes('已经到达的问候'), '拆开后应读到正文')
  assert.equal(client.calls.read, 1)
  assert.ok(view.buttons().some(button => button.textContent.includes('留个回应')))
  await view.click('收好，回到这一页')
  await view.click('拆开看看')
  assert.equal(client.calls.read, 1, '已读的收件重新打开不重复写已读')
  await view.unmount()
})

test('D-A6-11 未送达的发件保留发件人自己的内容（发件人看自己写的）', async () => {
  const client = clientFor({ inbox: [], outbox: [outboundPending] })
  const view = await mountJournalView({
    client,
    dogId: DOG,
  })

  await view.click('寄出')
  assert.ok(view.text().includes('我自己写的附言'), '发件人应当能看到自己写的附言')
  assert.match(view.text(), /已交给伙伴，尚未送达/, '未送达发件要给出发件状态，不能冒充已送达')
  assert.equal(view.buttons().filter(button => (button.textContent ?? '').includes('拆开看看')).length, 0,
    '自己的发件没有「拆开」入口')
  assert.equal(client.calls.read, 0)
  await view.unmount()
})
