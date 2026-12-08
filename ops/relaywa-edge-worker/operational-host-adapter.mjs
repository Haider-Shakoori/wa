// Operational composition for a pre-provisioned, audited host. The caller
// supplies the coordinator-only DB connection, pinned inventory and independent
// API mount/routing verification. No cron, default production config or activation.
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {readPrivateHostRecord} from './host-supervisor-verifier.mjs';
import {prepareTargetManifest,publishTargetRoute} from './provision-fenced-target.mjs';
const check=(v,m)=>{if(!v)throw Error(m)};
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
function exactIds(a,b){return Array.isArray(a)&&a.length===b.length&&new Set(a).size===a.length&&b.every(id=>a.includes(id))}
export function createOperationalHostAdapter({observe,verifySupervisors,db,target,controlRoot,routeRoot,authMounts,apiUrl,verifyApiRoute,verifyFailbackApproval,fetchImpl=fetch,recoveryTimeoutMs=90000}){
 check(typeof observe==='function'&&typeof verifySupervisors==='function'&&typeof db?.transaction==='function'&&typeof verifyApiRoute==='function','Operational host dependencies missing');
 check(uuid(target?.instanceId)&&typeof target.workerId==='string'&&Number.isInteger(target.dispatchPort)&&target.dispatchPort>=1024&&target.dispatchPort<=65535,'Pinned target required');
 check(Number.isSafeInteger(recoveryTimeoutMs)&&recoveryTimeoutMs>=1000&&recoveryTimeoutMs<=120000,'Invalid recovery verification timeout');
 const routePath=join(routeRoot,target.instanceId+'.json');
 function binding(plan){check(plan.targetInstance===target.instanceId&&plan.targetWorker===target.workerId,'Target identity changed')}
 return Object.freeze({
  observe,verifySupervisors,verifyFailbackApproval,
  async prepareTarget(incident,plan,manifest,verifyFence){
   binding(plan);
   check(typeof verifyFence==='function'&&await verifyFence()===true,'Preparation fence lost');
   await publishTargetRoute({controlRoot,routeRoot,instanceId:target.instanceId,verifyFence});
   return prepareTargetManifest({controlRoot,instanceId:target.instanceId,workerId:target.workerId,dispatchPort:target.dispatchPort,apiUrl,manifest,authMounts,verifyFence,
    verifyRoute:async()=>await verifyApiRoute({instanceId:target.instanceId,routePath,port:target.dispatchPort})===true});
  },
  async verifyTarget(incident,plan,verifySourceFence){
   binding(plan);
   const expected=plan.sessions.map(s=>s.sessionId),deadline=Date.now()+recoveryTimeoutMs;
   const route=await readPrivateHostRecord(routePath);
   check(route.instanceId===target.instanceId&&route.url==='http://127.0.0.1:'+target.dispatchPort&&typeof route.secret==='string'&&/^[A-Za-z0-9_-]{43}$/.test(route.secret),'Private route identity mismatch');
   while(Date.now()<deadline){
    if(await verifySourceFence()!==true)return {sourceStillFenced:false,routingVerified:false,recoveredSessions:0};
    try{
     const routed=await verifyApiRoute({instanceId:target.instanceId,routePath,port:target.dispatchPort})===true;
     const response=await fetchImpl(route.url+'/fenced-health',{method:'GET',redirect:'error',headers:{authorization:'Bearer '+route.secret},signal:AbortSignal.timeout(4000)});
     const state=response.ok?await response.json():null;
     if(routed&&state?.instanceId===target.instanceId&&state.accepting===true&&exactIds(state.sessionIds,expected)){
      const rows=await db.transaction(async c=>{
       await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
       await c.query("SET LOCAL statement_timeout='4000ms'");
       return (await c.query("SELECT id::text,organization_id::text,worker_id,ownership_epoch::text,engine,status,COALESCE(worker_lease_expires_at>clock_timestamp() AND last_heartbeat_at>clock_timestamp()-interval '30 seconds',false) AS live FROM whatsapp_sessions WHERE ownership_instance_id=$1 AND deleted_at IS NULL ORDER BY id",[target.instanceId])).rows;
      });
      const recovered=rows.filter(r=>plan.sessions.some(s=>s.sessionId===r.id&&s.organizationId===r.organization_id&&s.engine===r.engine&&r.worker_id===target.workerId&&r.ownership_epoch===(BigInt(s.epoch)+1n).toString()&&r.status==='connected'&&r.live===true));
      if(rows.length===expected.length&&exactIds(recovered.map(r=>r.id),expected)&&await verifySourceFence()===true)return {sourceStillFenced:true,routingVerified:true,recoveredSessions:recovered.length};
     }
    }catch{/* transient recovery observation; never resend or start again */}
    await sleep(Math.min(2000,Math.max(0,deadline-Date.now())));
   }
   return {sourceStillFenced:false,routingVerified:false,recoveredSessions:0};
  }
 });
}
