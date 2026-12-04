/* global document, innerWidth, isSecureContext, crypto, Crypto */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createServer as socketServer } from 'node:net'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE ?? (() => { throw Error('Set PLAYWRIGHT_MODULE to an installed Playwright entry; no dependency is installed by this runner') })()).href)
const root=process.cwd(),out=resolve(process.env.A6_VALIDATION_DIR ?? '.local/a6-validation')
mkdirSync(out,{recursive:true})
const checks=[],network=[],queries=[],errors=[]
const check=(name,condition)=>{assert.ok(condition,name);checks.push({name,passed:true})}
const socket=socketServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');const port=socket.address().port;await new Promise(r=>socket.close(r))
const host=process.env.A6_BROWSER_HOST ?? '127.0.0.1'
const base=`http://${host}:${port}`,dbPath=join(out,`a5-development-a4-a6-${Date.now()}.sqlite`)
let failNext=true
const upstream=createServer((req,res)=>{
 const url=new URL(req.url,'http://local');queries.push(url.searchParams.get('Query'));res.setHeader('Content-Type','application/json')
 if(failNext){failNext=false;res.statusCode=503;res.end(JSON.stringify({Code:500,Message:'controlled outage'}));return}
 res.end(JSON.stringify({Code:0,Data:{Items:[1,2,3].map(i=>({Title:`受控秋日发现${i}`,ContentText:'受控HTTP协议资料，非真实知乎内容',Url:`https://www.zhihu.com/question/${96101+i}`,AuthorityLevel:1,VoteUpCount:3}))}}))
})
upstream.listen(0,'127.0.0.1');await once(upstream,'listening')
const env={...process.env,DEV_ALLOWED_ORIGINS:host,NODE_ENV:'development',APP_IDENTITY_PROVIDER:'development',DATABASE_PATH:dbPath,A4_ISOLATED_CANDIDATE:'1',CLOSEOUT_ISOLATED_CANDIDATE:'0',B8_ISOLATED_CANDIDATE:'0',UPLOAD_DIR:join(out,'a6-uploads'),ZHIHU_ACCESS_SECRET:'private-controlled-test-only',A6_TEST_UPSTREAM:`http://127.0.0.1:${upstream.address().port}`,NODE_OPTIONS:`--require=${fileURLToPath(new URL('./provider-preload.cjs',import.meta.url))}`}
const original=readFileSync(join(root,'next-env.d.ts')),log=join(out,'product-next.log');writeFileSync(log,'')
let server,browser,db,page
function start(){server=spawn(process.execPath,[join(root,'node_modules/next/dist/bin/next'),'dev','--webpack','--hostname','0.0.0.0','--port',String(port)],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});for(const s of [server.stdout,server.stderr])s.on('data',b=>appendFileSync(log,b))}
function stop(){try{execFileSync('taskkill',['/PID',String(server.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'})}catch{/* This runner's child may already have exited. */}}
async function ready(){for(let i=0;i<160;i++){try{if((await fetch(base+'/api/health',{signal:AbortSignal.timeout(1500)})).ok)return}catch{/* A starting listener can reject the health probe. */}if(server.exitCode!==null)throw Error('Next exited');await delay(300)}throw Error('Next not ready')}
async function api(path,cookie,body){const r=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...(cookie?{cookie}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30000)});return {status:r.status,headers:r.headers,body:await r.json()}}
try{
 start();await ready()
 const old={NODE_ENV:process.env.NODE_ENV,APP_IDENTITY_PROVIDER:process.env.APP_IDENTITY_PROVIDER,DATABASE_PATH:process.env.DATABASE_PATH}
 Object.assign(process.env,{NODE_ENV:'development',APP_IDENTITY_PROVIDER:'development',DATABASE_PATH:dbPath})
 const {resolveAuthContext}=await import(pathToFileURL(join(root,'lib/auth/session.ts')))
 const {insertDog}=await import(pathToFileURL(join(root,'tests/helpers/mailbox-fixtures.mjs')))
 async function account(id,name){const login=await api('/api/auth/development',null,{});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];if(!db){db=new DatabaseSync(dbPath);db.exec('PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000')}const auth=resolveAuthContext(new Request(base,{headers:{cookie}}),db);insertDog(db,id,auth.ownerId);db.prepare('UPDATE dog SET name=? WHERE id=?').run(name,id);return {id,cookie,owner:auth.ownerId}}
 const a=await account('a6_owner','小叶'),b=await account('a6_peer','青椒')
 for(const k of Object.keys(old)){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k]}
 const at=new Date(Date.now()-60000).toISOString()
 db.prepare(`INSERT INTO exchange(id,from_dog,to_dog,kind,payload,deliver_after_trip_seq,created_at,delivered_at) VALUES('a6_source',?,?,'greeting',?,1,?,?)`).run(b.id,a.id,JSON.stringify({kind:'greeting',line:'树影落在信纸上，想听听你最近想看什么。',weather:'晴'}),at,at)
 browser=await chromium.launch({headless:true,...(process.env.A6_CHROME_EXECUTABLE ? {executablePath:process.env.A6_CHROME_EXECUTABLE} : {})})
 const ctx=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'})
 let syncSeen=false
 await ctx.routeWebSocket(new RegExp('/_next/hmr'),socket=>{const up=socket.connectToServer();up.onMessage(message=>{if(typeof message!=='string'){socket.send(message);return}const v=JSON.parse(message),kind=v.type||v.action;if(kind==='sync'){if(syncSeen)return;syncSeen=true}if(!['reloadPage','serverComponentChanges'].includes(kind))socket.send(message)})})
 const [name,value]=a.cookie.split('=');await ctx.addCookies([{name,value,domain:host,path:'/',httpOnly:true,sameSite:'Lax'}])
 page=await ctx.newPage();page.on('pageerror',e=>errors.push(e.message));page.on('response',r=>{if(r.url().startsWith(base+'/api/'))network.push({path:new URL(r.url()).pathname,method:r.request().method(),status:r.status()})})
 await page.goto(base+'/mailbox');
 const features=await page.evaluate(()=>({secure:isSecureContext,uuid:typeof crypto.randomUUID,random:typeof crypto.getRandomValues}))
 check('real LAN HTTP lacks randomUUID but retains secure random bytes',!features.secure&&features.uuid==='undefined'&&features.random==='function')
 writeFileSync(join(out,'browser-capabilities.json'),JSON.stringify({base,features,scope:'desktop Chrome at non-localhost LAN HTTP, not a physical phone'},null,2))
 await page.getByRole('button',{name:'拆开看看',exact:true}).click();await page.getByRole('button',{name:'留个回应',exact:true}).click()
 await page.getByRole('textbox').fill('我想看秋天的树')
 const replyResponse=page.waitForResponse(r=>r.url()===base+'/api/replies'&&r.request().method()==='POST')
 await page.getByRole('button',{name:'回一句',exact:true}).click();const submitted=await replyResponse;assert.equal(submitted.status(),200)
 const posted=await submitted.json(),materialId=posted.material.material.id,replyId=posted.reply.id
 check('browser writes original reply and material through actual Next',db.prepare('SELECT text FROM reply WHERE id=?').get(replyId).text==='我想看秋天的树')
 await page.goto(base+'/trip')
 // The action label is supplied by A6; select its accessible operation region.
 const actions=page.getByRole('region',{name:'出行操作'})
 await actions.waitFor()
 const first=page.waitForResponse(r=>r.url().endsWith('/advance')&&r.request().method()==='POST')
 await actions.getByRole('button').first().click();const failed=await first;assert.equal(failed.status(),503)
 await actions.getByRole('alert').waitFor()
 const trip=db.prepare('SELECT * FROM trip WHERE dog_id=?').get(a.id)
 check('actual Next first search failure leaves same active trip and material unconsumed',trip.status==='running'&&db.prepare('SELECT consumed_at FROM reply_material WHERE id=?').get(materialId).consumed_at===null&&db.prepare('SELECT count(*) n FROM message WHERE trip_id=?').get(trip.id).n===0)
 const second=page.waitForResponse(r=>r.url()===`${base}/api/trips/${trip.id}/advance`&&r.request().method()==='POST')
 await actions.getByRole('button').first().click();const passed=await second;assert.equal(passed.status(),200,JSON.stringify(await passed.json()))
 await page.getByRole('heading',{name:'这趟带回来的',exact:true}).waitFor()
 const stored=db.prepare('SELECT * FROM reply_material WHERE id=?').get(materialId),binding=db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(trip.id),message=db.prepare('SELECT * FROM message WHERE trip_id=?').get(trip.id)
 check('browser retries existing trip and actual Next first adoption consumes exactly once',db.prepare('SELECT count(*) n FROM trip WHERE dog_id=?').get(a.id).n===1&&stored.consumed_trip_id===trip.id&&binding.message_id===message.id&&db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status==='done')
 check('real adapter receives actual material query both attempts',queries.length===2&&queries.every(q=>q===stored.text))
 check('production receipt and Finds persisted without manual evidence insertion',db.prepare('SELECT count(*) n FROM trip_discovery_receipt WHERE trip_id=?').get(trip.id).n===1&&db.prepare('SELECT count(*) n FROM find WHERE trip_id=?').get(trip.id).n===3)
 await page.locator('blockquote').filter({hasText:message.text}).waitFor();await page.getByRole('heading',{name:'受控秋日发现1',exact:true}).waitFor()
 check('formal trip page reads stored automatic Message and Finds',true)
 const before=JSON.stringify(stored)
 const replay=await api(`/api/trips/${trip.id}/advance`,a.cookie,{})
 check('actual Next replay stable and no repeated search',replay.status===200&&replay.body.phase==='confirmed'&&queries.length===2&&JSON.stringify(db.prepare('SELECT * FROM reply_material WHERE id=?').get(materialId))===before)
 check('foreign actor cannot advance another trip',(await api(`/api/trips/${trip.id}/advance`,b.cookie,{})).status===404)
 for(const width of [320,375,1440]){await page.setViewportSize({width,height:900});await page.screenshot({path:join(out,`trip-static-${width}.png`),fullPage:true});check(`trip ${width} no horizontal overflow`,await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))}
 await page.goto(base+'/journal');await page.getByRole('button',{name:'翻开这一趟',exact:true}).click();await page.getByText(message.text,{exact:true}).waitFor()
 check('browser journal opens same persisted automatic return',true)
 await page.reload();await page.getByRole('button',{name:'翻开这一趟',exact:true}).click();await page.getByText(message.text,{exact:true}).waitFor()
 check('journal reload retains same content without search',queries.length===2)
 await ctx.close();stop();start();await ready();const coldContext=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'});await coldContext.addCookies([{name,value,domain:host,path:'/',httpOnly:true,sameSite:'Lax'}]);page=await coldContext.newPage();page.on('pageerror',e=>errors.push(e.message));await page.goto(base+'/trip');await page.locator('blockquote').filter({hasText:message.text}).waitFor()
 const cold=await api(`/api/trips/${trip.id}/advance`,a.cookie,{})
 check('actual Next process restart reopens schema12 and replays without provider',cold.status===200&&cold.body.phase==='confirmed'&&queries.length===2&&JSON.stringify(db.prepare('SELECT * FROM reply_material WHERE id=?').get(materialId))===before)
 // Independent browser recovery: the create reaches Next, but its response is lost;
 // another tab completes it before the original tab retries with its stable key.
 const cLogin=await api('/api/auth/development',null,{}),cCookie=cLogin.headers.get('set-cookie').split(';')[0]
 const {createHash}=await import('node:crypto')
 const cOwner=db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=?').get(createHash('sha256').update(cCookie.split('=')[1]).digest('hex')).owner_id
 insertDog(db,'a6_lost_create',cOwner)
 const recoverCtx=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'})
 let recoverySyncSeen=false
 await recoverCtx.routeWebSocket(new RegExp('/_next/hmr'),socket=>{const up=socket.connectToServer();up.onMessage(message=>{if(typeof message!=='string'){socket.send(message);return}const v=JSON.parse(message),kind=v.type||v.action;if(kind==='sync'){if(recoverySyncSeen)return;recoverySyncSeen=true}if(!['reloadPage','serverComponentChanges'].includes(kind))socket.send(message)})})
 const [cn,cv]=cCookie.split('=');await recoverCtx.addCookies([{name:cn,value:cv,domain:host,path:'/',httpOnly:true,sameSite:'Lax'}])
 let drop=true;const retryKeys=[]
 await recoverCtx.route(base+'/api/dogs/a6_lost_create/trips',async route=>{if(route.request().method()==='POST')retryKeys.push(route.request().postDataJSON().requestId);if(drop&&route.request().method()==='POST'){drop=false;const actual=await route.fetch();assert.equal(actual.status(),200);await route.abort('failed')}else await route.continue()})
 const originalTab=await recoverCtx.newPage();await originalTab.goto(base+'/trip');const originalAction=originalTab.getByRole('region',{name:'出行操作'})
 await originalAction.getByRole('button').first().click();await originalAction.getByRole('alert').waitFor()
 const lostTrip=db.prepare('SELECT * FROM trip WHERE dog_id=?').get('a6_lost_create');check('lost create response persisted exactly one pending journey',lostTrip.status==='pending')
 const workerTab=await recoverCtx.newPage();await workerTab.goto(base+'/trip');await workerTab.getByRole('region',{name:'出行操作'}).getByRole('button').first().click();await workerTab.getByRole('heading',{name:'这趟带回来的',exact:true}).waitFor()
 const callsBeforeRetry=queries.length
 writeFileSync(join(out,'retry-keys-before.json'),JSON.stringify(retryKeys))
 const createReplay=originalTab.waitForResponse(r=>r.url()===base+'/api/dogs/a6_lost_create/trips'&&r.request().method()==='POST')
 await originalAction.getByRole('button').first().click();assert.equal((await createReplay).status(),200);await originalTab.getByRole('heading',{name:'这趟带回来的',exact:true}).waitFor()
 check('browser lost-create retry after another tab completes replays original done trip without second creation',db.prepare('SELECT count(*) n FROM trip WHERE dog_id=?').get('a6_lost_create').n===1&&queries.length===callsBeforeRetry)
 check('fallback create key survives actual lost HTTP response with identical UUIDv4 on retry',retryKeys.length===2&&retryKeys[0]===retryKeys[1]&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(retryKeys[0]))
 writeFileSync(join(out,'retry-keys.json'),JSON.stringify(retryKeys))
 await recoverCtx.close()
 const dLogin=await api('/api/auth/development',null,{}),dCookie=dLogin.headers.get('set-cookie').split(';')[0]
 const dOwner=db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=?').get(createHash('sha256').update(dCookie.split('=')[1]).digest('hex')).owner_id
 insertDog(db,'a6_conflict_create',dOwner)
 const conflictCtx=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'})
 const [dn,dv]=dCookie.split('=');await conflictCtx.addCookies([{name:dn,value:dv,domain:host,path:'/',httpOnly:true,sameSite:'Lax'}])
 let compete=true
 await conflictCtx.route(base+'/api/dogs/a6_conflict_create/trips',async route=>{if(compete&&route.request().method()==='POST'){compete=false;const competitor=await api('/api/dogs/a6_conflict_create/trips',dCookie,{trigger:'auto',requestId:globalThis.crypto.randomUUID()});assert.equal(competitor.status,200)}await route.continue()})
 const conflictPage=await conflictCtx.newPage();await conflictPage.goto(base+'/trip');const conflictAction=conflictPage.getByRole('region',{name:'出行操作'})
 await conflictAction.getByRole('button').first().click();await conflictAction.getByRole('alert').waitFor()
 await conflictAction.getByRole('button').first().click();await conflictPage.getByRole('heading',{name:'这趟带回来的',exact:true}).waitFor()
 check('browser explicit create409 recovers competing active journey on retry without extra pending row',db.prepare('SELECT count(*) n FROM trip WHERE dog_id=?').get('a6_conflict_create').n===1&&db.prepare('SELECT status FROM trip WHERE dog_id=?').get('a6_conflict_create').status==='done')
 await conflictCtx.close()

 // Responsive static review: actual stylesheet, no runtime CSS injected.
 const homeMeasurements=[]
 for(const viewport of [{width:320,height:812},{width:375,height:812},{width:1440,height:900},{width:812,height:375}]){
  await page.setViewportSize(viewport);await page.goto(base+'/home');await page.locator('.home-room').waitFor()
  await page.locator('.room-background').evaluate(async e=>{if(!e.complete)await new Promise(r=>e.addEventListener('load',r,{once:true}))})
  await page.getByRole('link',{name:/查看旅途/}).filter({hasNotText:'读取中'}).waitFor()
  const bounds=await page.evaluate(()=>{
   const box=s=>{const e=document.querySelector(s),r=e.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}}
   return {viewport:innerWidth,scroll:document.documentElement.scrollWidth,room:box('.home-room'),speech:box('.room-speech'),actor:box('.room-actor'),dock:box('.home-dock'),controls:[...document.querySelectorAll('.scene-left-ui button,.scene-left-ui a')].filter(e=>!e.disabled).map(e=>{const r=e.getBoundingClientRect();const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return {name:e.getAttribute('aria-label')||e.textContent.trim(),left:r.left,right:r.right,width:r.width,height:r.height,hit:!!hit&&(hit===e||e.contains(hit))}})}
  })
  homeMeasurements.push({...viewport,...bounds})
  check(`home ${viewport.width}x${viewport.height} fits viewport and room`,bounds.scroll<=viewport.width&&bounds.room.left>=0&&bounds.room.right<=viewport.width+.5)
  check(`home ${viewport.width}x${viewport.height} actor foot anchor and speech remain inside room`,(bounds.actor.left+bounds.actor.right)/2>=bounds.room.left-.5&&(bounds.actor.left+bounds.actor.right)/2<=bounds.room.right+.5&&bounds.actor.bottom<=bounds.room.bottom+.5&&bounds.speech.left>=bounds.room.left-.5&&bounds.speech.right<=bounds.room.right+.5)
  if(viewport.width===320){
   check('320 portrait all existing home controls visible and hit-testable',bounds.controls.length>=7&&bounds.controls.every(c=>c.left>=bounds.room.left-.5&&c.right<=bounds.room.right+.5&&c.hit))
   await page.getByRole('button',{name:'档案',exact:true}).click();await page.getByRole('button',{name:'关闭面板'}).waitFor();check('320 profile opens from existing home control',true);await page.getByRole('button',{name:'关闭面板'}).click()
   await page.getByRole('button',{name:'设置',exact:true}).click();await page.getByRole('button',{name:'关闭面板'}).waitFor();check('320 settings opens from existing home control',true);await page.getByRole('button',{name:'关闭面板'}).click()
  }
  await page.screenshot({path:join(out,`home-static-${viewport.width}x${viewport.height}.png`),fullPage:true})
 }
 writeFileSync(join(out,'home-layout.json'),JSON.stringify(homeMeasurements,null,2))
 // No safe randomness: readable failure, no writes through the actual Next entry.
 Object.assign(process.env,{NODE_ENV:'development',APP_IDENTITY_PROVIDER:'development',DATABASE_PATH:dbPath})
 const noRandom=await account('a6_no_random','无随机测试')
 for(const k of Object.keys(old)){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k]}
 const noCtx=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'})
 await noCtx.addInitScript(()=>{Object.defineProperty(Crypto.prototype,'randomUUID',{value:undefined,configurable:true});Object.defineProperty(Crypto.prototype,'getRandomValues',{value:undefined,configurable:true})})
 const [nn,nv]=noRandom.cookie.split('=');await noCtx.addCookies([{name:nn,value:nv,domain:host,path:'/',httpOnly:true,sameSite:'Lax'}])
 const noPage=await noCtx.newPage();await noPage.goto(base+'/trip');const noAction=noPage.getByRole('region',{name:'出行操作'})
 await noAction.getByRole('button').click();await noAction.getByRole('alert').waitFor()
 check('no random source shows Chinese failure with zero trip and Message rows',/当前浏览器无法安全创建出行记录/.test(await noAction.getByRole('alert').innerText())&&db.prepare('SELECT count(*) n FROM trip WHERE dog_id=?').get(noRandom.id).n===0&&db.prepare('SELECT count(*) n FROM message JOIN trip ON message.trip_id=trip.id WHERE trip.dog_id=?').get(noRandom.id).n===0)
 await noPage.screenshot({path:join(out,'no-random-chinese-error.png'),fullPage:true});await noCtx.close()


 // Actual journal/mailbox routes: sealed presentation is metadata-only and singular.
 const sealedAt=new Date().toISOString()
 db.prepare(`INSERT INTO exchange(id,from_dog,to_dog,kind,payload,deliver_after_trip_seq,created_at) VALUES('sealed_in_1204',?,?,'greeting',?,99,?)`).run(b.id,a.id,JSON.stringify({kind:'greeting',line:'PRIVATE_SEALED_IN_1204',weather:'晴'}),sealedAt)
 db.prepare(`INSERT INTO exchange(id,from_dog,to_dog,kind,payload,deliver_after_trip_seq,created_at) VALUES('sealed_out_1204',?,?,'greeting',?,99,?)`).run(a.id,b.id,JSON.stringify({kind:'greeting',line:'MY_OUTGOING_NOTE_1204',weather:'晴'}),sealedAt)
 await page.setViewportSize({width:375,height:812});await page.goto(base+'/journal')
 await page.getByRole('button',{name:/^来往/}).click()
 let sealed=page.getByRole('region',{name:'在途来信'});await sealed.waitFor()
 const card=sealed.locator('..')
 const badgeCount=await card.locator('span').filter({hasText:/^在路上$/}).count()
 check('sealed journal card has exactly one title, status and envelope',await card.getByText('有一份东西还在路上',{exact:true}).count()===1&&badgeCount===1&&await card.locator('img').count()===1)
 check('sealed journal card retains partner metadata and no open control or content images',/收到/.test(await card.innerText())&&await card.getByRole('button',{name:'拆开看看',exact:true}).count()===0&&await card.locator('img:not([src*="mail.png"])').count()===0)
 const bodies=await page.evaluate(async()=>{
  const responses=await Promise.all(['/api/dogs/a6_owner/inbox?filter=all','/api/exchanges?from_dog=a6_owner'].map(url=>fetch(url,{cache:'no-store'})))
  return Promise.all(responses.map(async response=>({status:response.status,body:await response.json()})))
 })
 // The UI assertions cover actual application reads, including all runtime network payloads.
 check('sealed recipient private payload is absent from actual journal DOM',!(await page.locator('body').innerText()).includes('PRIVATE_SEALED_IN_1204'))
 check('actual inbox response is sealed and omits private recipient payload',bodies[0].status===200&&!JSON.stringify(bodies[0].body).includes('PRIVATE_SEALED_IN_1204')&&bodies[1].status===200&&JSON.stringify(bodies[1].body).includes('MY_OUTGOING_NOTE_1204'))
 for(const width of [320,375,1440]){
  await page.setViewportSize({width,height:900});await page.screenshot({path:join(out,`sealed-static-${width}.png`),fullPage:true})
  check(`sealed journal ${width} fits viewport`,await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 }
 await page.reload();await page.getByRole('button',{name:/^来往/}).click();await page.getByRole('region',{name:'在途来信'}).waitFor()
 check('sealed journal reload keeps one title and no private body',await page.getByText('有一份东西还在路上',{exact:true}).count()===1&&!(await page.locator('body').innerText()).includes('PRIVATE_SEALED_IN_1204'))
 await page.getByRole('button',{name:'寄出',exact:true}).click();await page.getByText('MY_OUTGOING_NOTE_1204',{exact:true}).waitFor()
 check('undelivered outgoing letter keeps sender note and state',/尚未送达/.test(await page.locator('body').innerText())&&db.prepare("SELECT delivered_at FROM exchange WHERE id='sealed_out_1204'").get().delivered_at===null)
 await page.getByRole('navigation',{name:'收寄分类'}).getByRole('button',{name:/^收到/}).click();await page.getByRole('region',{name:'在途来信'}).waitFor()
 await page.getByRole('button',{name:'拆开看看',exact:true}).click();await page.getByRole('region',{name:'这一封的内容'}).waitFor()
 check('arrived letter still opens original body and reply with stored read marker',/树影落在信纸上/.test(await page.getByRole('region',{name:'这一封的内容'}).innerText())&&db.prepare("SELECT read_at FROM exchange WHERE id='a6_source'").get().read_at!==null)
 await page.getByRole('button',{name:'收好，回到这一页',exact:true}).click()
 await page.goto(base+'/mailbox');await page.getByText('有一份东西还在路上',{exact:true}).waitFor()
 check('mailbox remains sealed without recipient private payload',!(await page.locator('body').innerText()).includes('PRIVATE_SEALED_IN_1204')&&await page.getByText('有一份东西还在路上',{exact:true}).count()===1)
 check('sealed display does not mark undelivered letter read',db.prepare("SELECT read_at FROM exchange WHERE id='sealed_in_1204'").get().read_at===null)

 check('material private and database valid',!JSON.stringify(db.prepare('SELECT * FROM snapshot').all()).includes(materialId)&&db.prepare('PRAGMA integrity_check').get().integrity_check==='ok'&&db.prepare('PRAGMA foreign_key_check').all().length===0)
 check('no browser runtime errors',errors.length===0)
 writeFileSync(join(out,'product-proof.json'),JSON.stringify({head:execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),checks,queries,network,pageErrors:errors,node:process.version,tripId:trip.id,materialId,replyId,binding,scope:'browser reply/create/advance retry to actual Next route, production adapter/search/executor/return, journal and Next restart',provider:'private process preload redirects only Zhihu transport to controlled HTTP fixture; no business request or response mocked; NOT real Zhihu',identity:'development login; synthetic owned dogs and incoming greeting seeded; not physical-user social chain',excluded:['real Zhihu content/network','production OAuth','physical WeChat/Safari/QQ/Chrome and HTTPS phone checks','human visual approval','two physical phones','release readiness']},null,2))
 console.log(JSON.stringify({passed:true,checks:checks.length,queries:queries.length}))
}catch(e){if(page){await page.screenshot({path:join(out,'failed-page.png'),fullPage:true}).catch(()=>{});writeFileSync(join(out,'failed-dom.txt'),await page.locator('body').innerText().catch(()=>''))}writeFileSync(join(out,'product-failure.json'),JSON.stringify({error:String(e),stack:e.stack,checks,network,queries,errors},null,2));throw e}
finally{if(browser)await browser.close();if(db?.isOpen)db.close();stop();await new Promise(r=>upstream.close(r));writeFileSync(join(root,'next-env.d.ts'),original)}
