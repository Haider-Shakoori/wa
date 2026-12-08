// Staged coordinator composition. No daemon, auto-enrollment or production
// settings. A privileged launcher must supply independently verified host
// inventory, supervisor controls, routes, key material and runtime manifests.
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {createHostLock} from './host-failover-lock.mjs';
import {createDockerFence} from './docker-fence.mjs';
import {moveColdAuthState,inspectColdAuthHandoff} from './cold-auth-handoff.mjs';
import {createEncryptedAuthBackup} from './encrypted-auth-backup.mjs';
import {runFailoverCycle,runSupervisedFailbackCycle} from './failover-coordinator.mjs';
const check=(ok,m)=>{if(!ok)throw Error(m)};
function stableId(incident,session,kind){
 const h=createHash('sha256').update(JSON.stringify([incident,session,kind])).digest('hex').slice(0,32);
 return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
export function createFailoverDriver({hostKey,lockPath,inventory,db,journal,transfer,admission,host,backupKey,backupKeyReference,executeDocker,now=Date.now}){
 check(typeof db?.transaction==='function'&&Buffer.isBuffer(backupKey)&&backupKey.length===32&&typeof backupKeyReference==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(backupKeyReference),'Coordinator database, backup key and key reference required');
 check(typeof host?.observe==='function'&&typeof host?.verifySupervisors==='function'&&typeof host?.prepareTarget==='function'&&typeof host?.verifyTarget==='function','Verified host launcher required');
 check(typeof admission?.closeAdmissionForHandoff==='function'&&typeof admission?.openAdmissionAfterHandoff==='function','Admission control required');
 const lock=createHostLock(lockPath);
 const docker=createDockerFence({source:inventory.source,target:inventory.target,
  verifyHostLock:()=>lock.verify(),verifySupervisors:host.verifySupervisors,execute:executeDocker});
 const tx=fn=>db.transaction(fn);
 const movedRoots=new Map();
 let completedTarget=null;
 const sourceRoots=Object.freeze({...inventory.sourceRoots}),targetRoots=Object.freeze({...inventory.targetRoots});
 const sessionSourceRoots=Object.freeze({...inventory.sessionSourceRoots});
 const sourceFor=session=>sessionSourceRoots[session.sessionId]??sourceRoots[session.engine];
 async function verifyFence(incident,plan){return docker.verifyFence(incident,plan)}
 async function authInput(incident,plan,session){
  check(plan.sessions.some(s=>s.sessionId===session.sessionId&&s.epoch===session.epoch&&s.engine===session.engine),'Unplanned auth handover');
  const handoffId=stableId(incident,session.sessionId,'handoff');
  return {handoffId,sessionId:session.sessionId,sourceWorker:plan.sourceWorker,targetWorker:plan.targetWorker,sourceEpoch:session.epoch,engine:session.engine,
   sourceRoot:sourceFor(session),targetRoot:targetRoots[session.engine],
   verifyFence:async binding=>{
    check(binding.handoffId===handoffId,'Auth fence binding mismatch');
    const proof=await verifyFence(incident,plan);
    return {handoffId,sourceStopped:proof.sourceStopped,sourceRestartBlocked:proof.sourceRestartBlocked,targetStopped:proof.targetRuntimeStopped,exclusiveLockHeld:proof.exclusiveLockHeld};
   }};
 }
 const driver={
  now,withHostLock:fn=>lock.withHostLock(fn),
  verifyFailbackApproval:async(approval,snapshot)=>typeof host.verifyFailbackApproval==='function'&&await lock.verify()&&await host.verifyFailbackApproval(approval,snapshot)===true,
  observe:async()=>{
   check(await lock.verify(),'Host lock lost');
   return host.observe();
  },
  beginIncident:plan=>tx(async c=>{
   // Close admission and reserve the incident in a single transaction.
   // A failed reservation rolls back the closure; a crash after commit
   // leaves admission closed until supervised recovery.
   await admission.closeAdmissionForHandoff(c,plan);
   return journal.beginFailoverIncident(c,hostKey,plan);
  }),
  recordPhase:(incident,previous,next,evidence)=>tx(c=>journal.recordFailoverPhase(c,incident,previous,next,evidence)),
  establishFence:(incident,plan)=>docker.establishFence(incident,plan),
  verifyFence,
  async verifyEncryptedBackup(incident,plan){
   const refs=[];
   for(const session of plan.sessions){
    const name=session.engine==='baileys'?session.sessionId:'session-'+session.sessionId;
    const result=await createEncryptedAuthBackup({authRoot:join(sourceFor(session),name),backupRoot:inventory.backupRoot,backupId:stableId(incident,session.sessionId,'backup'),key:backupKey,verifyFence:async()=>Boolean(await verifyFence(incident,plan))});
    check(result.verified===true,'Session backup not verified');
    await tx(c=>journal.recordFailoverBackup(c,incident,{sessionId:session.sessionId,backupId:stableId(incident,session.sessionId,'backup'),archiveSha256:result.reference.split(':').at(-1),manifest:result.manifest,keyReference:backupKeyReference}));
    refs.push([session.sessionId,result.reference]);
   }
   return {verified:true,reference:'cohort:'+createHash('sha256').update(JSON.stringify(refs.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0))).digest('hex')};
  },
  async moveAuth(incident,plan,session){
   const input=await authInput(incident,plan,session);
   const result=await moveColdAuthState(input);
   movedRoots.set(session.sessionId,result.authRoot);
   return {verified:true,sessionId:session.sessionId,reference:result.authReference};
  },
  recordAuthMove:(incident,sessionId,reference)=>tx(c=>journal.recordFailoverAuthMove(c,incident,sessionId,reference)),
  async transferOwnership(incident,plan,moves){
   await verifyFence(incident,plan);
   // Re-verify every cold move against its persisted integrity record before
   // committing. Never depend only on transient process memory.
   for(const session of plan.sessions){
    const input=await authInput(incident,plan,session);
    const r=await inspectColdAuthHandoff(input);
    check(r.state==='moved-verified'&&moves.some(m=>m.sessionId===session.sessionId&&m.reference===r.authReference),'Auth transfer integrity not verified');
   }
   // Prepare the stopped target's private manifest and explicit API route
   // before authorizing a lease. The host adapter must not launch anything.
   const manifest=plan.sessions.map(s=>({id:s.sessionId,organization_id:s.organizationId,worker_id:plan.targetWorker,ownership_instance_id:plan.targetInstance,ownership_epoch:(BigInt(s.epoch)+1n).toString(),engine:s.engine,status:'reconnecting',authRoot:movedRoots.get(s.sessionId)}));
   const prepared=await host.prepareTarget(incident,plan,manifest,async()=>Boolean(await verifyFence(incident,plan)));
   check(prepared?.verified===true,'Target manifest or route not verified');
   await verifyFence(incident,plan);
   const r=await tx(c=>transfer.transferFencedOwnership(c,incident,hostKey,plan.targetWorker,moves));
   return {...r,committed:true};
  },
  async authorizeTargetRecovery(incident,plan){
   await verifyFence(incident,plan);
   const r=await tx(c=>transfer.authorizeTargetRecovery(c,incident,hostKey,plan.targetWorker));
   return {...r,committed:true};
  },
  async startTarget(incident,plan,moves){
   await verifyFence(incident,plan);
   const r=await docker.startFencedTarget(incident,plan);
   check(r?.started===true,'Target launch not confirmed');
  },
  async verifyTarget(incident,plan){
   const health=await host.verifyTarget(incident,plan,()=>docker.verifySourceStillFenced(incident,plan));
   const sourceStillFenced=await docker.verifySourceStillFenced(incident,plan);
   const verified=sourceStillFenced&&health?.sourceStillFenced===true&&health?.routingVerified===true&&health?.recoveredSessions===plan.sessions.length;
   completedTarget=verified?{incident,instanceId:plan.targetInstance}:null;
   return {...health,sourceStillFenced:verified};
  },
  finishIncident:incident=>tx(async c=>{
   check(completedTarget?.incident===incident&&await lock.verify(),'Target verification or host lock missing');
   await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
   await journal.finishFailoverIncident(c,incident);
   await admission.openAdmissionAfterHandoff(c,incident,completedTarget.instanceId);
  }),
  requireManualRecovery:incident=>tx(c=>journal.requireFailoverManualRecovery(c,incident))
 };
 return Object.freeze({run:()=>runFailoverCycle(driver),runSupervisedFailback:approval=>runSupervisedFailbackCycle(driver,approval)});
}
