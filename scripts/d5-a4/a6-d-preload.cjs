// Private test harness only: no product endpoint accepts a caller-supplied provider.
// Redirects only the Zhihu search transport to a controlled local HTTP fixture.
const original = globalThis.fetch
globalThis.fetch = function (input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (url.origin === 'https://developer.zhihu.com' && url.pathname === '/api/v1/content/zhihu_search') {
    if (!process.env.A6D_TEST_UPSTREAM) throw new Error('Controlled upstream is not configured')
    return original(process.env.A6D_TEST_UPSTREAM + url.pathname + url.search, init)
  }
  return original(input, init)
}
