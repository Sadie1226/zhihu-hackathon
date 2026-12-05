import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {startZhihuOAuth,completeZhihuOAuth} from '../lib/auth/zhihu-oauth.ts'
import {handleAdoptionRequest} from '../lib/adoption/http.ts'
import {openProductionDatabase} from '../lib/db/production-mode.ts'

test('Verified OAuth identity continues through existing production adoption and logout without mock data',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'production-adoption-'))
 const db=openProductionDatabase(join(dir,'app.sqlite'))
 const original={...process.env},transport=globalThis.fetch,requests=[]
 Object.assign(process.env,{NODE_ENV:'production',APP_IDENTITY_PROVIDER:'zhihu',ZHIHU_OAUTH_APP_ID:'1178',ZHIHU_OAUTH_APP_KEY:'mock-only-key',ZHIHU_OAUTH_REDIRECT_URI:'https://kanshan.example.test/auth/callback',ZHIHU_ACCESS_SECRET:'mock-only-access-secret'})
 t.after(()=>{globalThis.fetch=transport;for(const k of Object.keys(process.env))if(!(k in original))delete process.env[k];Object.assign(process.env,original);db.close();rmSync(dir,{recursive:true,force:true})})
 globalThis.fetch=async(url,init)=>{
  requests.push({url:String(url),headers:init?.headers})
  if(String(url).endsWith('/access_token'))return Response.json({access_token:'mock-user-token',expires_in:3600})
  if(String(url).endsWith('/user'))return new Response('{"uid":969570047710216201,"fullname":"Test"}')
  return Response.json({Code:0,Data:{Items:[]}})
 }
 const origin='https://kanshan.example.test'
 const start=startZhihuOAuth(new Request(origin+'/api/auth/zhihu/start'),db)
 const state=new URL(start.headers.get('location')).searchParams.get('state')
 const binding=start.headers.getSetCookie()[0].split(';')[0]
 const done=await completeZhihuOAuth(new Request(origin+'/auth/callback?state='+state+'&authorization_code=mock-code',{headers:{cookie:binding}}),db)
 assert.match(done.headers.get('location'),/oauth=success/)
 const cookie=done.headers.getSetCookie().find(s=>s.startsWith('__Host-zhihu_session=')).split(';')[0]
 const request=(path,body)=>new Request(origin+path,{method:body===undefined?'GET':'POST',headers:{host:'kanshan.example.test',origin,cookie,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})})
 const invoke=(action,body)=>handleAdoptionRequest(request('/api/adoption/'+action,body),action,()=>db)
 const session=await (await invoke('session')).json();assert.equal(session.provider,'zhihu');assert.equal(session.authenticated,true)
 const profile=await(await invoke('profile',{})).json();assert.equal(profile.source,'zhihu');assert.equal(profile.sections.basic.status,'ok');assert.equal(profile.sections.contents.status,'empty')
 const draft={name:'小山',interestCategories:null,tendencies:[-2,0,0,0,1,0]}
 const generation=await(await invoke('generate',draft)).json();assert.equal(generation.source,'zhihu');assert.equal(generation.tags.length,3)
 const payload={...draft,assembly:{outfit:null,cloth:'S02-leaf-cape',accessory:null,face:'F01-neutral'},fingerprint:generation.fingerprint,requestId:'01234567-0123-4123-8123-012345678901'}
 const created=await invoke('create',payload);assert.equal(created.status,200);const dog=(await created.json()).dog
 assert.equal((await(await invoke('create',payload)).json()).dog.id,dog.id)
 assert.equal(db.prepare('SELECT count(*) n FROM dog').get().n,1)
 assert.equal(db.prepare('SELECT provider_subject FROM owner').get().provider_subject,'uid:969570047710216201')
 assert.equal(requests.find(r=>r.url.endsWith('/user')).headers.Authorization,'Bearer mock-user-token')
 assert.ok(requests.filter(r=>r.url.includes('/api/v1/user/')).every(r=>r.headers['X-OAuth-Token']==='mock-user-token'))
 await invoke('logout',{});assert.equal((await(await invoke('session')).json()).authenticated,false)
 assert.equal((await invoke('profile',{})).status,404)
})
