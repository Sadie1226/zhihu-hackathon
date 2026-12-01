/**
 * D5 · 真实 Next HTTP 的最小边界取证（只验入口，不验成功链）。
 *
 * 不创建任何狗/趟：本轮只回答两个问题 ——
 *   1. 未登录访问 advance 是不是 404（不是 500/405/200）；
 *   2. 当前模式到底有没有把这条 route 暴露出来（8/10/11 应当 404）。
 * 成功链（真实搜索→采用→消费）不在本脚本范围，见回执「未验」一节。
 */

const base = process.env.BASE ?? 'http://127.0.0.1:3213'
const trip = process.env.TRIP ?? 'trip_not_exists'

async function probe(label, init) {
  try {
    const response = await globalThis.fetch(`${base}/api/trips/${trip}/advance`, init)
    const text = await response.text()
    let body = text
    try { body = JSON.parse(text) } catch { /* 非 JSON 如实记原文 */ }
    return { label, status: response.status, body, cacheControl: response.headers.get('cache-control') }
  } catch (error) {
    return { label, error: String(error) }
  }
}

const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

const results = [
  await probe('POST 未登录 + 空对象', json({})),
  await probe('POST 未登录 + 客户端选材料', json({ materialId: 'mat_a' })),
  await probe('GET 未登录', { method: 'GET' }),
  await probe('POST 未登录 + 错误 content-type', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }),
]

console.log(JSON.stringify({ base, mode: process.env.MODE ?? 'unknown', results }, null, 1))
