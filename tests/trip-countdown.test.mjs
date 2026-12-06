/* global window, document, Event */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
const project=process.cwd()
const require=createRequire(project+'/package.json')
const {JSDOM}=require(process.env.A6D_JSDOM ?? 'jsdom')
const ts=require('typescript'),React=require('react'),{createRoot}=require('react-dom/client')
const dom=new JSDOM('<!doctype html><body></body>',{url:'https://local.test',pretendToBeVisual:true})
for(const name of ['window','document','navigator','HTMLElement','Event','Node'])Object.defineProperty(globalThis,name,{value:dom.window[name],configurable:true})
globalThis.IS_REACT_ACT_ENVIRONMENT=true
let elapsed=0
const realPerformance=globalThis.performance
Object.defineProperty(globalThis,'performance',{value:new Proxy(realPerformance,{get(target,key){if(key==='now')return ()=>elapsed;const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}}),configurable:true})
const intervals=new Map();let next=0
window.setInterval=(callback,duration)=>{const id=++next;intervals.set(id,{callback,duration});return id}
window.clearInterval=id=>intervals.delete(id)
let handler,requests=0
const api=(...args)=>{requests++;return handler(...args)}
const filename=project+'/components/app-shell/trip-page.tsx'
const code=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText
const compiled={exports:{}}
new Function('exports','require','module',code+'\nexports.ReviewCountdown = TripCountdown;')(compiled.exports,name=>{
 if(name==='react'||name==='react/jsx-runtime')return require(name)
 if(name==='./shell')return {api}
 if(name.endsWith('.css'))return {}
 return {}
},compiled)
const Countdown=compiled.exports.ReviewCountdown
const trip=id=>({id,startedAt:'2026-12-05T00:00:00.000Z'})
const data=(id,seconds)=>({tripId:id,status:'running',serverNow:'2026-12-05T00:00:00.000Z',returnDueAt:new Date(Date.parse('2026-12-05T00:00:00.000Z')+seconds*1000).toISOString(),remainingSeconds:seconds})
const tick=()=>[...intervals.values()].find(x=>x.duration===250).callback()

test('independent real React countdown ticks on monotonic elapsed, resyncs focus, ignores old-trip late reply and clears all timers',async()=>{
 const node=document.createElement('div');document.body.append(node);const root=createRoot(node)
 let releaseOld,oldSignal
 handler=async()=>data('one',5)
 try{
  await React.act(async()=>{root.render(React.createElement(Countdown,{trip:trip('one')}));await delay(0)})
  assert.match(node.textContent,/00:05/)
  const originalDateNow=Date.now
  Date.now=()=>Date.parse('2099-01-01T00:00:00Z')
  try{await React.act(async()=>{elapsed=1500;tick()});assert.match(node.textContent,/00:04/)}finally{Date.now=originalDateNow}
  handler=async()=>data('one',2)
  await React.act(async()=>{window.dispatchEvent(new Event('focus'));await delay(0)})
  assert.match(node.textContent,/00:02/)
  await React.act(async()=>{elapsed=5000;tick()})
  assert.match(node.textContent,/归来时间已到，正在确认旅途结果/)
  assert.doesNotMatch(node.textContent,/已归来|它回来了/)
  handler=(_,__,___,signal)=>{oldSignal=signal;return new Promise(resolve=>{releaseOld=resolve})}
  await React.act(async()=>{window.dispatchEvent(new Event('focus'));await delay(0)})
  handler=async()=>data('two',9)
  await React.act(async()=>{root.render(React.createElement(Countdown,{trip:trip('two')}));await delay(0)})
  assert.equal(oldSignal.aborted,true)
  assert.match(node.textContent,/00:09/)
  await React.act(async()=>{releaseOld(data('one',99));await delay(0)})
  assert.match(node.textContent,/00:09/)
  const beforeUnmount=requests
  await React.act(async()=>root.unmount())
  assert.equal(intervals.size,0)
  window.dispatchEvent(new Event('focus'))
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(requests,beforeUnmount)
 }finally{try{await React.act(async()=>root.unmount())}catch{/* Root may already be unmounted by the cleanup assertion. */}node.remove()}
})
