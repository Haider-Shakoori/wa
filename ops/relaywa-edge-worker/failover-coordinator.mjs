// Staged same-host failover orchestration. No production driver, timer, or
// Docker privileges are provided by this module. Every adapter is trusted
// coordinator code; never expose these operations to customer HTTP requests.
const requiredGates=['runtimeEpochEnforced','legacyPathsFenced','instanceEnrollmentReady','authHandoffReady','encryptedBackupVerified','dispatchRoutingReady','standbyRuntimeReady','exclusiveHostLockReady','restartFencingReady','databaseTransferReady','recoveryDrillPassed'];
const check=(v,m)=>{if(!v)throw Error(m)};
const validId=v=>typeof v==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(v);
const age=(now,v)=>Number.isFinite(v)&&v<=now?now-v:Infinity;
function evaluate(snapshot,now,manual=false){
 if(!snapshot||!Number.isFinite(now))return {action:'hold',reason:'invalid-observation'};
 if(snapshot.enabled!==true||!requiredGates.every(k=>snapshot.gates?.[k]===true))return {action:'hold',reason:'activation-gates-incomplete'};
 if(snapshot.openIncident||snapshot.manualHold||snapshot.cooldownUntil>now)return {action:'hold',reason:'incident-or-cooldown'};
 if(snapshot.apiHealthy!==true||snapshot.databaseHealthy!==true||snapshot.hostHealthy!==true)return {action:'hold',reason:'control-plane-unavailable'};
 if(age(now,snapshot.observedAt)>15000)return {action:'hold',reason:'stale-observation'};
 if(!manual){
  if(!Number.isFinite(snapshot.primaryHeartbeatAt)||snapshot.primaryHeartbeatAt>now)return {action:'hold',reason:'missing-heartbeat-evidence'};
  if(age(now,snapshot.primaryHeartbeatAt)<120000)return {action:'hold',reason:'primary-heartbeat-recent'};
 }else if(snapshot.sourceDrained!==true||snapshot.newDispatchBlocked!==true||snapshot.targetFreshlyProvisioned!==true)return {action:'hold',reason:'supervised-failback-not-ready'};
 if(!Number.isFinite(snapshot.standbyHeartbeatAt)||age(now,snapshot.standbyHeartbeatAt)>45000||snapshot.standbyMode!=='heartbeat-only')return {action:'hold',reason:'standby-not-ready'};
 // A stalled or partitioned but running process is not a proven crash.
 // Automatic promotion is restricted to independently observed stopped
 // primary; other cases require supervised fencing.
 if(snapshot.primaryProcessState!=='stopped'||snapshot.primaryStopConfirmed!==true)return {action:'hold',reason:'primary-not-proven-stopped'};
 if(!Array.isArray(snapshot.sessions)||!snapshot.sessions.length||snapshot.completeSourceInventory!==true||snapshot.targetOwnedSessions!==0)return {action:'hold',reason:'incomplete-or-conflicting-inventory'};
 if(!validId(snapshot.sourceWorker)||!validId(snapshot.targetWorker)||snapshot.sourceWorker===snapshot.targetWorker||!validId(snapshot.sourceInstance)||!validId(snapshot.targetInstance)||snapshot.sourceInstance===snapshot.targetInstance)return {action:'hold',reason:'invalid-runtime-identities'};
 const ids=new Set();
 for(const s of snapshot.sessions){
  if(!s||!validId(s.sessionId)||!validId(s.organizationId)||s.workerId!==snapshot.sourceWorker||s.instanceId!==snapshot.sourceInstance||typeof s.epoch!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(s.epoch)||BigInt(s.epoch)>=9223372036854775807n||!['baileys','chromium'].includes(s.engine)||ids.has(s.sessionId))return {action:'hold',reason:'invalid-source-cohort'};
  ids.add(s.sessionId);
 }
 return {action:'promote',reason:manual?'supervised-failback':'confirmed-process-crash'};
}

export function evaluateFailover(snapshot,now=Date.now()){return evaluate(snapshot,now,false)}

const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
function cohortKey(sessions){
 return JSON.stringify(sessions.map(s=>[s.sessionId,s.organizationId,s.workerId,s.instanceId,s.epoch,s.engine]).sort((a,b)=>a[0].localeCompare(b[0])));
}
// A separate, explicit manual entry point. No use by periodic automatic ticks.
// The privileged host must verify a real operator approval and completed
// previous incident; the DB independently validates the reversal binding.
export async function runSupervisedFailbackCycle(driver,approval){
 if(!approval||!uuid(approval.id)||!uuid(approval.priorIncidentId)||typeof driver.verifyFailbackApproval!=='function')return {action:'hold',reason:'failback-approval-required'};
 return runCycle(driver,approval);
}

// beginIncident must atomically reserve the entire worker cohort, persist the
// intent and reject existing incidents. withHostLock must be host-wide, not a
// JS mutex. recordPhase must durably CAS the previous phase. An interrupted
// incident blocks further ticks until supervised inspection.
export async function runFailoverCycle(driver){return runCycle(driver,null)}
async function runCycle(driver,approval){
 return driver.withHostLock(async()=>{
  const snapshot=await driver.observe();
  const now=driver.now();
  const decision=evaluate(snapshot,now,Boolean(approval));
  if(decision.action!=='promote')return decision;
  if(approval){
   if(approval.sourceInstance!==snapshot.sourceInstance||approval.targetInstance!==snapshot.targetInstance||approval.sourceWorker!==snapshot.sourceWorker||approval.targetWorker!==snapshot.targetWorker||!Array.isArray(approval.sessions)||cohortKey(approval.sessions)!==cohortKey(snapshot.sessions)||!Number.isFinite(approval.expiresAt)||approval.expiresAt<=now||approval.expiresAt>now+300000)return {action:'hold',reason:'failback-approval-binding-mismatch'};
   if(await driver.verifyFailbackApproval(approval,snapshot)!==true)return {action:'hold',reason:'failback-approval-unverified'};
  }
  // Capture only identifiers; no message bodies, auth secrets or tokens.
  const plan=Object.freeze({
   ...(approval?{mode:'failback',approvalId:approval.id,priorIncidentId:approval.priorIncidentId}:{}),
   sourceWorker:snapshot.sourceWorker,targetWorker:snapshot.targetWorker,
   sourceInstance:snapshot.sourceInstance,targetInstance:snapshot.targetInstance,
   sessions:Object.freeze(snapshot.sessions.map(s=>Object.freeze({sessionId:s.sessionId,organizationId:s.organizationId,workerId:s.workerId,instanceId:s.instanceId,epoch:s.epoch,engine:s.engine})))
  });
  const incident=await driver.beginIncident(plan);
  check(validId(incident),'Incident reservation failed');
  let phase='planned';
  const advance=async(next,evidence)=>{
   await driver.recordPhase(incident,phase,next,evidence);
   phase=next;
  };
  async function fence(){
   const p=await driver.verifyFence(incident,plan);
   check(p?.incidentId===incident&&p.sourceStopped===true&&p.sourceRestartBlocked===true&&p.targetRuntimeStopped===true&&p.exclusiveLockHeld===true,'Physical fencing not proven');
   return p;
  }
  try{
   // Must disable external supervisors and restart policies before touching auth.
   await driver.establishFence(incident,plan);
   await fence();await advance('fenced',{verified:true});
   const backup=await driver.verifyEncryptedBackup(incident,plan);
   check(backup?.verified===true&&validId(backup.reference),'Encrypted backup not verified');
   await advance('backup_verified',{reference:backup.reference});
   const moved=[];
   for(const session of plan.sessions){
    await fence();
    const auth=await driver.moveAuth(incident,plan,session);
    check(auth?.verified===true&&auth.sessionId===session.sessionId&&validId(auth.reference),'Auth handoff not verified');
    // Persist every move independently; do not guess after a crash.
    await driver.recordAuthMove(incident,session.sessionId,auth.reference);
    moved.push(Object.freeze({sessionId:session.sessionId,reference:auth.reference}));
   }
   await fence();await advance('auth_ready',{count:moved.length});
   // Must be one database transaction: revoke old instance, validate entire
   // cohort, advance epochs and assign target instance. Never replay claims.
   const transfer=await driver.transferOwnership(incident,plan,moved);
   check(transfer?.committed===true&&transfer.phase==='ownership_transferred'&&transfer.count===plan.sessions.length,'Ownership transfer unverified');
   // Transfer must persist this phase in the SAME database transaction.
   phase='ownership_transferred';
   await fence();
   const recovery=await driver.authorizeTargetRecovery(incident,plan);
   check(recovery?.committed===true&&recovery.count===plan.sessions.length&&recovery.leaseMs===45000,'Recovery lease unverified');
   await fence();
   await driver.startTarget(incident,plan,moved);
   await advance('target_started',{});
   const health=await driver.verifyTarget(incident,plan);
   check(health?.sourceStillFenced===true&&health?.routingVerified===true&&health?.recoveredSessions===plan.sessions.length,'Target recovery unverified');
   await advance('verified',{count:health.recoveredSessions});
   // Persist cooldown; do not automatically fail back.
   await driver.finishIncident(incident,{cooldownUntil:driver.now()+600000,manualFailback:true});
   return {action:'promoted',incidentId:incident,recoveredSessions:health.recoveredSessions};
  }catch{
   // A timeout after an external mutation is ambiguous. Never auto-reverse
   // auth moves, re-run transfer, restart the source, or resend claimed work.
   // Incident remains open even if alert publication fails.
   try{await driver.requireManualRecovery(incident,phase)}catch{}
   return {action:'manual-recovery-required',incidentId:incident,lastConfirmedPhase:phase};
  }
 });
}
