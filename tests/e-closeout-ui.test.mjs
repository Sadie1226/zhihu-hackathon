import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { displayMoment } from '../components/e-closeout/presentation.ts'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const root = fileURLToPath(new URL('../', import.meta.url))
mkdirSync(join(root,'.local'),{recursive:true})
const temp = mkdtempSync(join(root,'.local/e-closeout-tests-'))
writeFileSync(join(temp,'package.json'),'{"type":"commonjs"}')
// Compile actual components with the project's existing TypeScript. Only CSS module imports
// are mocked: these tests cover output/privacy/callback ownership, never browser layout.
for (const name of readdirSync(join(root,'components/e-closeout')).filter(name => /\.tsx?$/.test(name))) {
  const source = readFileSync(join(root,'components/e-closeout',name),'utf8').replace(/import s from '\.\/reading-support\.module\.css'/g,
    "const s = new Proxy({} as Record<string,string>, {get: (_target, key) => String(key)})")
  const code = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText
  writeFileSync(join(temp,name.replace(/\.tsx?$/,'.js')),code)
}
const { PartnerBlockMenu, ReplyReading, HistoryControls, InTransitLetter } = require(join(temp,'index.js'))
const render = (Component, props) => renderToStaticMarkup(React.createElement(Component,props))
after(() => rmSync(temp,{recursive:true,force:true}))

test('timestamps are explicit ISO instants; absent/malformed values never become a made-up date',()=>{
  for (const value of [null,undefined,'','0','bad','2026-99-99T00:00:00Z']) assert.equal(displayMoment(value),null)
  const result=displayMoment('2026-11-29T10:30:00Z')
  assert.equal(result.iso,'2026-11-29T10:30:00.000Z')
  assert.match(result.label,/18:30/)
})

test('in-transit view never renders accidental body/title/photo/children fields',()=>{
  const html=render(InTransitLetter,{peerLabel:'示例伙伴',sentAt:'2026-11-29T08:00:00Z',payload:{title:'PRIVATE_TITLE',body:'PRIVATE_BODY'},title:'PRIVATE_TITLE',photoUrl:'PRIVATE_PHOTO',children:'PRIVATE_CHILD'})
  for(const secret of ['PRIVATE_TITLE','PRIVATE_BODY','PRIVATE_PHOTO','PRIVATE_CHILD']) assert(!html.includes(secret))
  assert(!html.includes('<button'))
  assert(html.includes('在路上'))
})

test('unavailable/empty/loading replies ignore stale private text, photo and timestamp fields',()=>{
  for(const phase of ['unavailable','empty','loading']){
    const html=render(ReplyReading,{display:{phase,text:'PRIVATE_REPLY',createdAt:'2026-11-29T10:30:00Z',photo:React.createElement('img',{src:'/PRIVATE_PHOTO',alt:'PRIVATE_ALT'})}})
    for(const secret of ['PRIVATE_REPLY','PRIVATE_PHOTO','PRIVATE_ALT','18:30']) assert(!html.includes(secret),phase)
  }
})

test('ready reply preserves text as text; markup is escaped rather than executed',()=>{
  const html=render(ReplyReading,{display:{phase:'ready',text:'<script>alert(1)</script>\n第二行',createdAt:'2026-11-29T10:30:00Z'}})
  assert(html.includes('&lt;script&gt;'))
  assert(!html.includes('<script>'))
  assert(html.includes('第二行'))
  assert(html.includes('dateTime="2026-11-29T10:30:00.000Z"'))
})

test('photo-only reply uses the authorized caller slot and does not invent a text response',()=>{
  const html=render(ReplyReading,{display:{phase:'ready',text:null,createdAt:null,photo:React.createElement('img',{src:'/caller-photo',alt:'调用方提供的照片'})}})
  assert(html.includes('src="/caller-photo"'))
  assert(html.includes('回应时间暂时读不到'))
  assert(!html.includes('没有可显示的内容'))
})

test('failed reply exposes retry, keeps failure distinct from empty, and never retries automatically',()=>{
  let calls=0
  const html=render(ReplyReading,{display:{phase:'failed',onRetry:()=>calls++}})
  assert(html.includes('role="alert"'))
  assert(html.includes('重新读取回应'))
  assert(!html.includes('这里还没有回应'))
  assert.equal(calls,0)
})

test('pending history disables both actions and does not invoke callbacks while rendering',()=>{
  for(const phase of ['earlier','refreshing']){
    let calls=0
    const html=render(HistoryControls,{display:{phase},hasEarlier:true,onEarlier:()=>calls++,onRefresh:()=>calls++})
    assert.equal((html.match(/disabled=""/g)||[]).length,2)
    assert(html.includes('aria-busy="true"'))
    assert.equal(calls,0)
  }
})

test('history failure exposes retry instead of claiming an empty/complete list',()=>{
  const html=render(HistoryControls,{display:{phase:'failed',onRetry:()=>{}},hasEarlier:true,onEarlier:()=>{},onRefresh:()=>{}})
  assert(html.includes('已有记录仍保留'))
  assert(html.includes('重新读取记录'))
  assert(!html.includes('最早的记录'))
})

test('block is a single secondary menu action; initial rendering never submits or claims success',()=>{
  let calls=0
  const html=render(PartnerBlockMenu,{phase:'ready',onConfirm:()=>calls++})
  assert(html.includes('aria-label="伙伴操作"'))
  assert.equal((html.match(/>屏蔽这位伙伴<\/button>/g)||[]).length,1)
  assert(!html.includes('举报'))
  assert(!html.includes('解除屏蔽'))
  assert(!html.includes('这位伙伴已屏蔽。'))
  assert.equal(calls,0)
})

test('pending/failed/confirmed block states remain distinct and no state mutates a caller list',()=>{
  const pending=render(PartnerBlockMenu,{phase:'pending',onConfirm:()=>{}})
  assert(pending.includes('disabled=""'))
  assert(pending.includes('正在确认屏蔽结果'))
  const failed=render(PartnerBlockMenu,{phase:'failed',onConfirm:()=>{}})
  assert(failed.includes('来信仍保留在这里'))
  assert(failed.includes('重新确认屏蔽'))
  assert(!failed.includes('这位伙伴已屏蔽。'))
  const confirmed=render(PartnerBlockMenu,{phase:'confirmed',onConfirm:()=>{}})
  assert(confirmed.includes('这位伙伴已屏蔽。'))
})
