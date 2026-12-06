import { setTimeout } from 'node:timers/promises'
import { getDatabase } from '../../lib/db/connection.ts'
import { createAutonomyWorker } from '../../lib/trips/autonomy-worker.ts'
import { createZhihuSearchClient } from '../../lib/zhihu/client.ts'

if(!['autonomy-v13','encounter-v14','program-gifts-v15','runtime-repair-v16'].includes(process.env.APP_DATABASE_MODE))throw new Error('Explicit autonomy-v13, encounter-v14 or program-gifts-v15 mode required')
// Standalone Node must use the protocol core, not Next's server-only entry.
const db=getDatabase(),worker=createAutonomyWorker(db,{provider:createZhihuSearchClient({accessSecret:process.env.ZHIHU_ACCESS_SECRET})})
if(process.argv.includes('--health')){
 console.log(JSON.stringify({schema:db.prepare('PRAGMA user_version').get().user_version,
  plans:db.prepare('SELECT enabled,count(*) count FROM autonomy_plan GROUP BY enabled').all(),
  tasks:db.prepare('SELECT state,count(*) count FROM trip_task GROUP BY state').all()}))
 db.close()
 process.exit(0)
}
let stopped=false
process.once('SIGTERM',()=>{stopped=true})
process.once('SIGINT',()=>{stopped=true})
try{
 do{
  const result=await worker.tick()
  console.log(JSON.stringify({at:result.at,departures:result.departures,processed:result.results.length,
   phases:result.results.map(x=>x.phase)}))
  if(process.argv.includes('--once'))break
  await setTimeout(15_000)
 }while(!stopped)
}finally{db.close()}
