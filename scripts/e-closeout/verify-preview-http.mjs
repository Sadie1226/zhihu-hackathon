/* global fetch */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { mkdir,writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
const root=fileURLToPath(new URL('../../',import.meta.url))
const port=process.env.E_UI_TEST_PORT || '3221'
const base=`http://127.0.0.1:${port}`
const child=spawn(process.execPath,[join(root,'scripts/e-closeout/preview.mjs')],{cwd:root,env:{...process.env,E_UI_PORT:port,E_UI_HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']})
let log=''
child.stdout.on('data',data=>{log+=data});child.stderr.on('data',data=>{log+=data})
try{
  let ready=false
  for(let i=0;i<40;i++){
    if(child.exitCode!==null)throw new Error(log)
    try{ready=(await fetch(base)).ok;if(ready)break}catch{/* waiting for own child */}
    await delay(100)
  }
  assert(ready,log)
  const checks=[]
  for(const [path,type] of [['/','text/html'],['/preview.js','javascript'],['/preview.css','text/css'],['/assets/a5-v25/home/mail.png','image/png'],['/assets/a5-v25/kanshan-journal-complete-v1.woff2','font/woff2']]){
    const response=await fetch(base+path);assert.equal(response.status,200);assert((response.headers.get('content-type') || '').includes(type));assert((await response.arrayBuffer()).byteLength>0);checks.push({path,status:200,type})
  }
  assert.equal((await fetch(base+'/api/session')).status,404)
  assert.equal((await fetch(base+'/api/exchanges',{method:'POST',body:'{}'})).status,405)
  assert.equal((await fetch(base+'/package.json')).status,404)
  const output={kind:'standalone preview HTTP only',checks,noApiGet:true,noApiWrite:true,noDatabaseImported:true,browser:'not run by this script'}
  const out=join(root,'team/2026-11-29/e/closeout-ui/evidence');await mkdir(out,{recursive:true});await writeFile(join(out,'preview-http.json'),JSON.stringify(output,null,2));console.log(JSON.stringify(output,null,2))
}finally{
  if(child.exitCode===null){const closed=new Promise(resolve=>child.once('close',resolve));child.kill('SIGTERM');await closed}
}
