// Explicitly launched, staged replacement runtime. The host coordinator must
// establish the physical fence, commit ownership, and grant recovery leases
// before invoking this module. No automatic enrollment or legacy fallback.
import {FencedRuntimePool} from './fenced-runtime-pool.js';
import {createFencedCallbackTransport} from './fenced-callback-transport.js';
import {lstat,realpath,mkdir} from 'node:fs/promises';
import {resolve,join,isAbsolute} from 'node:path';
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);

async function actualManager({engine,store,authRoot}){
 if(engine==='baileys'){
  const {BaileysSessionManager}=await import('./baileys-session.js');
  return new BaileysSessionManager({store,authRoot});
 }
 const {ChromiumSessionManager}=await import('./chromium-session.js');
 return new ChromiumSessionManager({store,authRoot});
}
async function privateRoot(path,engine,id){
 check(typeof path==='string'&&isAbsolute(path)&&await realpath(path)===resolve(path),'Auth root must be a private real directory');
 const root=await lstat(path);
 check(root.isDirectory()&&(root.mode&0o077)===0,'Auth root must be private');
 const profile=join(path,engine==='baileys'?id:'session-'+id);
 check(await realpath(profile)===profile&&(await lstat(profile)).isDirectory(),'Transferred auth profile is missing');
 return path;
}
export async function startFencedStandbyRuntime({workerId,instanceId,sessions,apiUrl,token,transport,createManager=actualManager,pollMs=15000,heartbeatMs=10000,dynamicAuthRoots=null,onFault=()=>{}}){
 check(uuid(instanceId)&&Array.isArray(sessions)&&sessions.length>0&&sessions.length<=100,'Invalid recovery manifest');
 check(Number.isSafeInteger(pollMs)&&pollMs>=1000&&Number.isSafeInteger(heartbeatMs)&&heartbeatMs>=1000&&heartbeatMs<=15000,'Invalid polling intervals');
 const entries=new Map(),roots=new Set();
 for(const row of sessions){
  const id=row.id;
  check(uuid(id)&&!entries.has(id)&&row.worker_id===workerId&&row.ownership_instance_id===instanceId&&row.status==='reconnecting'&&['baileys','chromium'].includes(row.engine),'Invalid recovery session binding');
  const authRoot=await privateRoot(row.authRoot,row.engine,id);
  check(!roots.has(authRoot),'Recovery profiles must use separate auth roots');
  roots.add(authRoot);entries.set(id,Object.freeze({...row,authRoot}));
 }
 const callback=transport??createFencedCallbackTransport({apiUrl,token});
 const pool=new FencedRuntimePool({workerId,transport:callback,maxSessions:dynamicAuthRoots?100:entries.size,
  createManager:({engine,store,grant})=>createManager({engine,store,grant,authRoot:entries.get(grant.sessionId).authRoot})});
 let accepting=false,stopping=false,heartbeatTimer,pollTimer,heartbeats,polling,failure;
 const attached=[];
 function fault(reason){
  if(failure)return;
  failure=reason;accepting=false;clearInterval(pollTimer);clearInterval(heartbeatTimer);
  // Notify the coordinator to keep the source fenced and supervise teardown.
  // No automatic restart, auth rollback, or implicit lease takeover.
  try{onFault(reason)}catch{}
 }
 async function renew(){
  for(const id of attached)await pool.heartbeat(id);
 }
 async function discover(){
  if(!dynamicAuthRoots)return;
  const result=await callback('/sessions/dynamic-assignments',{workerId,instanceId});
  check(result?.ownershipAccepted===true&&Array.isArray(result.sessions)&&result.sessions.length<=100,'Dynamic assignment discovery rejected');
  for(const row of result.sessions){
   if(!accepting||stopping)return;
   check(uuid(row.id)&&row.worker_id===workerId&&row.ownership_instance_id===instanceId&&['baileys','chromium'].includes(row.engine)&&typeof row.ownership_epoch==='string'&&/^[1-9][0-9]{0,18}$/.test(row.ownership_epoch),'Invalid dynamic assignment');
   const current=entries.get(row.id);
   if(current){check(current.ownership_epoch===row.ownership_epoch&&current.organization_id===row.organization_id&&current.engine===row.engine,'Dynamic generation changed; supervised recovery required');continue}
   check(row.status==='connecting'&&entries.size<100,'Dynamic session requires supervised recovery');
   const parent=dynamicAuthRoots[row.engine];
   check(typeof parent==='string'&&isAbsolute(parent)&&await realpath(parent)===parent,'Invalid dynamic auth root');
   const stat=await lstat(parent);
   check(stat.isDirectory()&&(stat.mode&0o077)===0,'Dynamic auth root must be private');
   const authRoot=join(parent,'dynamic-'+row.id+'-'+row.ownership_epoch);
   // Exclusively create a fresh profile reservation. Do not reuse old
   // files following a process restart or uncertain earlier attachment.
   await mkdir(authRoot,{mode:0o700});
   entries.set(row.id,Object.freeze({...row,authRoot}));
   await pool.attach(row,row.engine);attached.push(row.id);
   await pool.heartbeat(row.id);
  }
 }
 async function poll(){
  await discover();
  for(const id of attached){
   if(!accepting||stopping)return;
   await pool.pollOnce(id);
  }
 }
 async function close(){
  accepting=false;stopping=true;clearInterval(pollTimer);clearInterval(heartbeatTimer);
  await Promise.allSettled([heartbeats,polling]);
  const results=await Promise.allSettled(attached.map(id=>pool.retire(id)));
  if(results.some(r=>r.status==='rejected'))throw Error('Runtime retirement incomplete; host fencing required');
 }
 try{
  // First attach all sessions with a generation-bound store, then begin
  // renewing before sockets start so a slow restore does not lose its lease.
  for(const [id,row] of entries){await pool.attach(row,row.engine);attached.push(id)}
  await renew();
  heartbeatTimer=setInterval(()=>{
   if(stopping||failure||heartbeats)return;
   heartbeats=renew().catch(()=>fault('recovery-lease-renewal-failed')).finally(()=>{heartbeats=undefined});
  },heartbeatMs);
  for(const id of attached){check(!failure,'Recovery interrupted');await pool.lifecycle(id,'restore')}
  check(!failure,'Recovery interrupted');
  accepting=true;
  pollTimer=setInterval(()=>{
   if(!accepting||stopping||polling)return;
   polling=poll().catch(()=>fault('fenced-poll-outcome-uncertain')).finally(()=>{polling=undefined});
  },pollMs);
  return Object.freeze({
   instanceId,
   get sessionIds(){return Object.freeze([...attached])},
   isAccepting:()=>accepting&&!stopping&&!failure,
   async dispatch(sessionId,messageId,uploaded){
    check(accepting&&!stopping&&!failure&&entries.has(sessionId)&&uuid(messageId),'Replacement runtime not available');
    return pool.dispatchById(sessionId,messageId,uploaded);
   },
   close
  });
 }catch(error){
  fault('replacement-startup-failed');
  await close().catch(()=>{});
  throw error;
 }
}
