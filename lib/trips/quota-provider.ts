import type { DatabaseSync } from 'node:sqlite'
import type { SearchProvider } from './search-proof.ts'
import { quotaDay,quotaHeld,runtimeRepairAvailable } from './degraded-return.ts'
/** The hold survives process/worker restarts. A new Shanghai day can probe again. */
export function quotaAwareProvider(db:DatabaseSync,provider:SearchProvider|undefined,now:()=>Date):SearchProvider|undefined {
 if(!provider || !runtimeRepairAvailable(db))return provider
 return async(query,count)=>{
  const at=now().toISOString()
  if(quotaHeld(db,at))return {ok:false,error:{code:'RATE_LIMITED',detail:'知乎搜索今日额度已用尽',retriable:false},httpStatus:200,upstreamCode:30002,fallback:'cache-or-fixture',alert:false}
  const result=await provider(query,count)
  if(!result.ok && result.upstreamCode===30002)db.prepare('INSERT OR IGNORE INTO search_quota_hold(day,reason,created_at) VALUES(?,?,?)').run(quotaDay(at),'QUOTA',at)
  return result
 }
}
