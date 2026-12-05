import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { autonomyMigrations } from '../lib/db/migrations-autonomy.ts'
import { createChatHandlers } from '../lib/messages/chat-http.ts'
import { POST as retiredReply } from '../app/api/chat/reply/route.ts'

test('owner-only chat never projects or mutates retained legacy replies across older history pages',async t=>{
  const {db}=mailboxDatabase(t,autonomyMigrations),owner=ownedDog(db,'owner_only')
  const handlers=createChatHandlers(db)
  const request=(body,query='')=>new Request('http://local.test/api/chat'+query,{method:body?'POST':'GET',headers:{cookie:owner.cookie,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})})
  const saved=[]
  for(let i=0;i<43;i++) {
    const response=await handlers.save(request({dogId:owner.id,text:'主人原文'+i,clientMessageId:'owner_'+i}))
    assert.equal(response.status,200);saved.push(await response.json())
  }
  const at=new Date().toISOString()
  db.prepare(`INSERT INTO chat_reply(message_id,status,claim_id,lease_until,attempts,reply_text,model_name,created_at,updated_at)
    VALUES(?,'done',NULL,NULL,1,?,?,?,?)`).run(saved[0].id,'旧候选回复不得显示','legacy',at,at)
  const legacy=db.prepare('SELECT * FROM chat_reply').all()
  const first=await (await handlers.history(request(null,`?dogId=${owner.id}`))).json()
  const second=await (await handlers.history(request(null,`?dogId=${owner.id}&before=${first.nextBefore}`))).json()
  assert.equal(first.messages.length,40);assert.equal(second.messages.length,3)
  assert.equal(new Set([...first.messages,...second.messages].map(row=>row.id)).size,43)
  for(const item of [...first.messages,...second.messages])assert.deepEqual(Object.keys(item).sort(),['createdAt','dogId','id','text'])
  assert.doesNotMatch(JSON.stringify([first,second]),/旧候选回复不得显示|modelConfigured|reply_text|"reply"/)
  assert.deepEqual(db.prepare('SELECT * FROM chat_reply').all(),legacy,'legacy storage stays untouched')
})

test('owner save/history ignore model configuration with zero outgoing calls; retired endpoint is unconditional404',async t=>{
  const {db}=mailboxDatabase(t,autonomyMigrations),owner=ownedDog(db,'offline_owner')
  const handlers=createChatHandlers(db),original=globalThis.fetch
  const names=['CHAT_MODEL_BASE_URL','CHAT_MODEL_API_KEY','CHAT_MODEL_NAME'],previous=names.map(name=>process.env[name])
  let network=0
  globalThis.fetch=async()=>{network++;throw new Error('No external network permitted')}
  Object.assign(process.env,{CHAT_MODEL_BASE_URL:'not-a-url',CHAT_MODEL_API_KEY:'unused-synthetic',CHAT_MODEL_NAME:'unused'})
  try {
    const req=(body)=>new Request('http://local.test/api/chat'+(body?'':`?dogId=${owner.id}`),{method:body?'POST':'GET',headers:{cookie:owner.cookie,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})})
    const response=await handlers.save(req({dogId:owner.id,text:'只保存这段话',clientMessageId:'no_network'}))
    assert.equal(response.status,200)
    const saved=await response.json(),before=db.prepare('SELECT total_changes() n').get().n
    const read=await handlers.history(req())
    assert.equal(read.status,200);assert.deepEqual(await read.json(),{messages:[saved],nextBefore:null})
    assert.equal(db.prepare('SELECT total_changes() n').get().n,before)
    assert.equal(retiredReply().status,404)
    assert.equal(network,0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM chat_reply').get().n,0)
    const source=readFileSync('app/api/chat/reply/route.ts','utf8')
    assert.doesNotMatch(source,/getDatabase|createChatHandlers|request\.json|fetch\(/)
  }finally{
    globalThis.fetch=original
    names.forEach((name,index)=>{if(previous[index]===undefined)delete process.env[name];else process.env[name]=previous[index]})
  }
})
