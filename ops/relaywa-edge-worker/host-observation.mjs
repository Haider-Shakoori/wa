// Read-only observation adapter for a pinned, pre-provisioned host topology.
// No inferred health, no log scraping, no automatic stopping of workers.
// A trusted deployment must independently attest all activation gates.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const check=(v,m)=>{if(!v)throw Error(m)};
const id=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const fmt='[{{json .Id}},{{json .Name}},{{json .State}},{{json .HostConfig.RestartPolicy}},{{json .Config.Labels}}]';
const stopped=s=>['created','exited'].includes(s?.Status)&&s.Running===false&&s.Restarting===false&&s.Pid===0;
const ms=v=>v==null?null:new Date(v).getTime();
export function createHostObservation({hostKey,source,target,db,health,verifyInventory,readActivation,readStandbyHeartbeat,execute=async args=>(await run('/usr/bin/docker',args,{timeout:5000,maxBuffer:1024*1024})).stdout,now=Date.now}){
 check(typeof hostKey==='string'&&hostKey.length>0&&id(source?.id)&&id(target?.id)&&source.id!==target.id&&uuid(source.instanceId)&&uuid(target.instanceId)&&source.instanceId!==target.instanceId,'Pinned topology required');
 check(typeof db?.transaction==='function'&&[health,verifyInventory,readActivation,readStandbyHeartbeat].every(x=>typeof x==='function'),'Independent observation inputs required');
 async function inspect(c){
  const [identity,name,state,restart,labels]=JSON.parse(await execute(['inspect','--type','container','--format',fmt,c.id]));
  check(identity===c.id&&name==='/'+c.name&&labels?.['relaywa.instance']===c.instanceId&&labels?.['relaywa.runtime']==='fenced','Runtime inventory drift');
  return {state,restart:restart?.Name};
 }
 return async function observe(){
  const observedAt=now();
  try{
   const activation=await readActivation();
   // Do not even query runtime state when disabled.
   if(activation?.enabled!==true)return {enabled:false,observedAt};
   const [a,b,api,standby]=await Promise.all([inspect(source),inspect(target),health(),readStandbyHeartbeat()]);
   const data=await db.transaction(async c=>{
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await c.query("SET LOCAL statement_timeout='4000ms'");
    const instances=(await c.query('SELECT id::text,worker_id,revoked_at FROM relaywa_runtime_instances WHERE id=ANY($1::uuid[])',[[source.instanceId,target.instanceId]])).rows;
    const rows=(await c.query('SELECT id::text,organization_id::text,worker_id,ownership_instance_id::text,ownership_epoch::text,engine,status,last_heartbeat_at FROM whatsapp_sessions WHERE deleted_at IS NULL AND (ownership_instance_id=ANY($1::uuid[]) OR worker_id=ANY($2::text[])) ORDER BY id',[[source.instanceId,target.instanceId],[source.workerId,target.workerId]])).rows;
    const incidents=(await c.query('SELECT completed_at,cooldown_until,manual_recovery_required FROM relaywa_failover_incidents WHERE host_key=$1 AND (completed_at IS NULL OR cooldown_until>clock_timestamp())',[hostKey])).rows;
    return {instances,rows,incidents};
   });
   const active=data.instances.length===2&&[source,target].every(x=>data.instances.some(i=>i.id===x.instanceId&&i.worker_id===x.workerId&&!i.revoked_at));
   const cohort=data.rows.filter(r=>r.worker_id===source.workerId&&r.ownership_instance_id===source.instanceId&&['connected','connecting','reconnecting','disconnected'].includes(r.status));
   const complete=active&&cohort.length>0&&cohort.length<=100&&cohort.length===data.rows.length&&await verifyInventory(cohort)===true;
   const beats=cohort.map(r=>ms(r.last_heartbeat_at));
   return {enabled:true,gates:activation.gates,observedAt,apiHealthy:api===true,databaseHealthy:true,hostHealthy:true,
    primaryHeartbeatAt:beats.length&&beats.every(Number.isFinite)?Math.max(...beats):null,
    standbyHeartbeatAt:standby?.instanceId===target.instanceId?ms(standby.heartbeatAt):null,standbyMode:standby?.mode,
    primaryProcessState:stopped(a.state)?'stopped':'running-or-unknown',primaryStopConfirmed:stopped(a.state)&&a.restart==='no'&&stopped(b.state)&&b.restart==='no',
    sourceWorker:source.workerId,targetWorker:target.workerId,sourceInstance:source.instanceId,targetInstance:target.instanceId,
    completeSourceInventory:complete,targetOwnedSessions:data.rows.filter(r=>r.worker_id===target.workerId||r.ownership_instance_id===target.instanceId).length,
    sessions:cohort.map(r=>({sessionId:r.id,organizationId:r.organization_id,workerId:r.worker_id,instanceId:r.ownership_instance_id,epoch:r.ownership_epoch,engine:r.engine})),
    openIncident:data.incidents.some(i=>!i.completed_at),manualHold:data.incidents.some(i=>i.manual_recovery_required),
    cooldownUntil:Math.max(0,...data.incidents.map(i=>ms(i.cooldown_until)??0))};
  }catch{return {enabled:false,observedAt,hostHealthy:false}}
 };
}
