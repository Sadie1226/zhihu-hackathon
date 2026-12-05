// Private test harness only. No product endpoint/config accepts a caller provider.
const original = globalThis.fetch
globalThis.fetch = function (input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (url.origin === 'https://developer.zhihu.com' && url.pathname === '/api/v1/content/zhihu_search') {
    if (!process.env.A6_TEST_UPSTREAM) throw new Error('Private controlled upstream absent')
    return original(process.env.A6_TEST_UPSTREAM + url.pathname + url.search, init)
  }
  return original(input, init)
}
