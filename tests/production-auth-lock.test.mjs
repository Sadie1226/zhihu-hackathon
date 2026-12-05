import test from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {openProductionDatabase} from '../lib/db/production-mode.ts'
import {issueOwnerSession} from '../lib/auth/session.ts'

for(const action of ['adoption','oauth'])test(`Production ${action} rechecks revoked session after a real SQLite write-lock wait`,async t=>{
 const keys=['NODE_ENV','APP_IDENTITY_PROVIDER','DATABASE_PATH'],old=Object.fromEntries(keys.map(k=>[k,process.env[k]]))
 const dir=mkdtempSync(join(tmpdir(),'auth-lock-')),path=join(dir,'app.sqlite')
 Object.assign(process.env,{NODE_ENV:'production',APP_IDENTITY_PROVIDER:'zhihu',DATABASE_PATH:path})
 const db=openProductionDatabase(path),issued=issueOwnerSession(db,{provider:'zhihu',subject:'uid:123456789'})
 const cookie=issued.setCookie.split(';')[0],root=pathToFileURL(process.cwd()+'/').href
 t.after(()=>{db.close();for(const k of keys)if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];rmSync(dir,{recursive:true,force:true})})
 const worker=new Worker(`const{parentPort,workerData}=require('node:worker_threads');(async()=>{
 const{DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(workerData.path);db.exec('PRAGMA busy_timeout=5000;PRAGMA foreign_keys=ON');
 const{resolveAuthContext}=await import(workerData.root+'lib/auth/session.ts');
 const proxy=new Proxy(db,{get(t,k){const v=t[k];if(k==='exec')return sql=>{if(sql==='BEGIN IMMEDIATE')parentPort.postMessage('locking');return t.exec(sql)};return typeof v==='function'?v.bind(t):v}});
 const req=new Request('https://kanshan.example.test/create',{headers:{cookie:workerData.cookie}});
 const{createDogWithProfile,generateWithProfile}=await import(workerData.root+'lib/adoption/development.ts');
 const{createZhihuOAuth}=await import(workerData.root+'lib/auth/zhihu-oauth.ts');
 const auth=resolveAuthContext(req,proxy);parentPort.postMessage('ready');await new Promise(r=>parentPort.once('message',r));
 if(workerData.action==='adoption'){
 const profile={source:'zhihu',version:'verified-profile',sections:{basic:{status:'ok'},contents:{status:'empty'},collections:{status:'empty'},followees:{status:'empty'}}};
 const draft={name:'小山',interestCategories:null,tendencies:[0,0,0,0,0,0]};let denied=false;
 try{createDogWithProfile(proxy,auth.ownerId,{...draft,assembly:{outfit:null,cloth:'S02-leaf-cape',accessory:null,face:'F01-neutral'},requestId:'01234567-0123-4123-8123-012345678901',fingerprint:generateWithProfile(draft,profile).fingerprint},profile,()=>{if(resolveAuthContext(req,proxy)?.tokenHash!==auth.tokenHash)throw Error('revoked')})}catch{denied=true}parentPort.postMessage({denied});
 }else{
 const origin='https://kanshan.example.test';const oauth=createZhihuOAuth({env:()=>({...process.env,ZHIHU_OAUTH_APP_ID:'1178',ZHIHU_OAUTH_APP_KEY:'mock-key',ZHIHU_OAUTH_REDIRECT_URI:origin+'/auth/callback'}),fetch:async url=>String(url).endsWith('/access_token')?Response.json({access_token:'mock-token',expires_in:3600}):new Response('{"uid":123456789}')});
 const start=oauth.start(req,proxy),binding=start.headers.getSetCookie()[0].split(';')[0],state=new URL(start.headers.get('location')).searchParams.get('state');
 const result=await oauth.callback(new Request(origin+'/auth/callback?state='+state+'&authorization_code=mock',{headers:{cookie:workerData.cookie+'; '+binding}}),proxy);parentPort.postMessage({denied:result.headers.get('location').includes('failed')});
 }db.close();})().catch(e=>{parentPort.postMessage({error:e.message});process.exitCode=1})`,{eval:true,workerData:{path,root,cookie,action}})
 t.after(()=>worker.terminate())
 assert.equal((await once(worker,'message'))[0],'ready')
 db.exec('BEGIN IMMEDIATE');db.prepare('UPDATE owner_session SET revoked_at=MAX(created_at,?)').run(Date.now())
 const locking=once(worker,'message');worker.postMessage('go');assert.equal((await locking)[0],'locking')
 let finished=false;const result=once(worker,'message').then(x=>{finished=true;return x[0]})
 await delay(150);assert.equal(finished,false,'worker must really wait on the other connection')
 db.exec('COMMIT');assert.deepEqual(await result,{denied:true})
 await once(worker,'exit')
 assert.equal(db.prepare('SELECT count(*) n FROM dog').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM owner_session').get().n,1)
})
