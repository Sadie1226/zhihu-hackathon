/**
 * Isolated real-React browser integration test for the production TripActions.
 * Temporarily mounts it in a controlled context at a private test route and mocks
 * only this browser context's API transport. Removes the route on normal cleanup.
 * Refuses an existing test directory. Do not run against a shared checkout/service.
 * This is NOT the real product API/provider acceptance runner (verify-product.mjs).
 */
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {mkdirSync,readFileSync,writeFileSync,appendFileSync,unlinkSync,rmdirSync,existsSync,renameSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE ?? (()=>{throw Error('Set PLAYWRIGHT_MODULE to an installed entry')})()).href)
const root=process.cwd(),out=resolve(process.env.A6_VALIDATION_DIR ?? '.local/a6-action-cancellation')
mkdirSync(out,{recursive:true})
const dir=join(root,'app/action-recovery-private-test'),file=join(dir,'page.tsx'),nextEnv=readFileSync(join(root,'next-env.d.ts'))
mkdirSync(dir)
// Temporary test-only host: real React context/lifecycle and the unchanged production
// component, synthetic API responses. Never published as a product route.
writeFileSync(file,`'use client'
import {useCallback,useState,type ComponentProps} from 'react'
import {ShellContext} from '@/components/app-shell/context'
import {TripActions} from '@/components/app-shell/trip-actions'
export default function TestHost(){
 const [revision,setRevision]=useState(0),[identity,setIdentity]=useState(0),[commits,setCommits]=useState(0)
 const refresh=useCallback(async()=>{},[revision])
 const value={refresh,committed:()=>setCommits(v=>v+1)} as unknown as ComponentProps<typeof ShellContext.Provider>['value']
 return <ShellContext.Provider value={value}><button onClick={()=>setRevision(v=>v+1)}>Rebuild capability effect</button><button onClick={()=>setIdentity(v=>v+1)}>Switch test identity</button><output aria-label="commit count">{commits}</output><TripActions key={identity} dogId={'test_dog_'+identity} trip={null} disabled={false} onChanged={()=>{}} /></ShellContext.Provider>
}`)
const sock=createServer();sock.listen(0,'127.0.0.1');await once(sock,'listening');const port=sock.address().port;await new Promise(r=>sock.close(r))
const base=`http://127.0.0.1:${port}`,log=join(out,'react-browser-next.log');writeFileSync(log,'')
const child=spawn(process.execPath,[join(root,'node_modules/next/dist/bin/next'),'dev','--webpack','--hostname','127.0.0.1','--port',String(port)],{cwd:root,env:{...process.env,NODE_ENV:'development'},windowsHide:true,stdio:['ignore','pipe','pipe']})
for(const s of [child.stdout,child.stderr])s.on('data',b=>appendFileSync(log,b))
let browser
const checks=[],errors=[];const check=(name,ok)=>{assert(ok,name);checks.push({name,passed:true})}
try{
 let ready=false;for(let i=0;i<120;i++){try{const r=await fetch(base+'/action-recovery-private-test',{signal:AbortSignal.timeout(1000)});if(r.ok){ready=true;break}}catch{/* starting */}await delay(300)}assert(ready)
 browser=await chromium.launch({headless:true,...(process.env.A6_CHROME_EXECUTABLE?{executablePath:process.env.A6_CHROME_EXECUTABLE}:{})})
 const context=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'})
 let created=false,createCalls=0,advanceCalls=0,releaseLate
 const ids=[]
 await context.route(base+'/api/**',async route=>{
  const url=new URL(route.request().url()),path=url.pathname
  const send=body=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)})
  if(path==='/api/session')return send({provider:'unavailable',authenticated:false,dog:null});if(path.endsWith('/capabilities'))return send({advance:true})
  if(path.includes('/dogs/')&&path.endsWith('/trips')){
   if(route.request().method()==='GET')return send({trips:created?[{id:'saved_trip',status:'pending'}]:[]})
   createCalls++;created=true;return send({trip:{id:'saved_trip',status:'pending'}})
  }
  if(path.endsWith('/advance')){
   ids.push(path);advanceCalls++
   if(advanceCalls===1){await new Promise(r=>{releaseLate=r});return send({trip:{id:'saved_trip',status:'done'},phase:'confirmed'}).catch(()=>{})}
   return send({trip:{id:'saved_trip',status:'done'},phase:'confirmed'})
  }
  throw Error('Unexpected test API '+path)
 })
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));await page.goto(base+'/action-recovery-private-test')
 const region=page.getByRole('region',{name:'出行操作'}),button=region.getByRole('button')
 await button.click();for(let i=0;i<100&&!releaseLate;i++)await delay(20);assert(releaseLate)
 check('real React component locks button while advance is pending',await button.isDisabled())
 await page.getByRole('button',{name:'Rebuild capability effect',exact:true}).click()
 await region.getByText('这次读取已中断，已保存的出行仍会保留，可以继续看看。',{exact:true}).waitFor()
 check('real React effect cleanup and setup restores button after abort',await button.isEnabled()&&(await region.getAttribute('aria-busy'))==='false')
 releaseLate();await delay(100)
 check('cancelled late success never broadcasts committed resources',(await page.getByRole('status',{name:'commit count'}).innerText())==='0')
 await button.click();await region.getByText('记录已更新，下面会读出这趟带回来的内容。',{exact:true}).waitFor()
 check('actual React retry uses the saved journey with one creation',createCalls===1&&advanceCalls===2&&ids[0]===ids[1])
 check('only successful live action broadcasts three resource updates',(await page.getByRole('status',{name:'commit count'}).innerText())==='3')
 await page.getByRole('button',{name:'Switch test identity',exact:true}).click();await region.waitFor()
 check('new identity remount has no old cancellation or success notice',!(await region.innerText()).includes('记录已更新')&&!(await region.innerText()).includes('读取已中断'))
 check('React browser has no runtime errors',errors.length===0)
 await page.screenshot({path:join(out,'react-recovery.png'),fullPage:true})
 writeFileSync(join(out,'react-browser-proof.json'),JSON.stringify({head:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),checks,errors,createCalls,advanceCalls,scope:'real React/Next test host mounts actual TripActions; controlled context dependency change and mocked API transport; NOT real product API success flow or normal production reachability'},null,2));console.log(JSON.stringify({passed:true,checks:checks.length}))
}finally{
 if(browser)await browser.close()
 try{execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})}catch{/* gone */}
 unlinkSync(file);rmdirSync(dir)
 // Generated dev route typings still reference the temporary host after it is
 // removed. Preserve them as local evidence instead of leaving stale imports
 // that break a later production typecheck. The runner owns this dev service.
 const devTypes=join(root,'.next/dev/types')
 if(existsSync(devTypes)){
  mkdirSync(join(root,'.local'),{recursive:true})
  renameSync(devTypes,join(root,'.local',`a6-test-types-${Date.now()}`))
 }
 writeFileSync(join(root,'next-env.d.ts'),nextEnv)
}
