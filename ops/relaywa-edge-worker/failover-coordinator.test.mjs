import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {evaluateFailover,runFailoverCycle,runSupervisedFailbackCycle} from './failover-coordinator.mjs';
const now=1800000000000;
const gateNames=['runtimeEpochEnforced','legacyPathsFenced','instanceEnrollmentReady','authHandoffReady','encryptedBackupVerified','dispatchRoutingReady','standbyRuntimeReady','exclusiveHostLockReady','restartFencingReady','databaseTransferReady','recoveryDrillPassed'];
function snapshot(){
 return {enabled:true,gates:Object.fromEntries(gateNames.map(k=>[k,true])),
 apiHealthy:true,databaseHealthy:true,hostHealthy:true,observedAt:now,
 primaryHeartbeatAt:now-121000,standbyHeartbeatAt:now-10000,
 standbyMode:'heartbeat-only',primaryProcessState:'stopped',primaryStopConfirmed:true,
 completeSourceInventory:true,targetOwnedSessions:0,sourceWorker:'primary',targetWorker:'standby',sourceInstance:'instance-1',targetInstance:'instance-2',
 sessions:['a','b'].map(sessionId=>({sessionId,organizationId:'tenant-'+sessionId,workerId:'primary',instanceId:'instance-1',epoch:'7',engine:'baileys'}))};
}
function fixture(patch={}){
 const state={snapshot:snapshot(),incident:null,phase:null,steps:[],moved:[],locked:false};
 const driver={
  now:()=>now,observe:async()=>({...state.snapshot,openIncident:!!state.incident}),
  async withHostLock(fn){if(state.locked)return {action:'hold',reason:'lock-busy'};state.locked=true;try{return await fn()}finally{state.locked=false}},
  async beginIncident(plan){assert.ok(state.locked);assert.equal(state.incident,null);assert.equal(plan.sessions.length,2);state.incident='incident-1';state.phase='planned';state.steps.push('planned');return state.incident},
  async recordPhase(id,previous,next){assert.equal(id,state.incident);assert.equal(previous,state.phase);state.phase=next;state.steps.push(next)},
  async establishFence(){state.steps.push('establish-fence')},
  async verifyFence(id){return {incidentId:id,sourceStopped:true,sourceRestartBlocked:true,targetRuntimeStopped:true,exclusiveLockHeld:true}},
  async verifyEncryptedBackup(){return {verified:true,reference:'backup-1'}},
  async moveAuth(id,plan,session){state.steps.push('move-'+session.sessionId);return {verified:true,sessionId:session.sessionId,reference:'auth-'+session.sessionId}},
  async recordAuthMove(id,sessionId,reference){assert.equal(id,state.incident);state.moved.push({sessionId,reference})},
  async transferOwnership(id,plan,moves){assert.equal(state.phase,'auth_ready');assert.deepEqual(moves,state.moved);state.steps.push('transfer');state.phase='ownership_transferred';state.steps.push(state.phase);return {committed:true,phase:state.phase,count:plan.sessions.length}},
  async authorizeTargetRecovery(id,plan){assert.equal(state.phase,'ownership_transferred');state.steps.push('authorize-recovery');return {committed:true,count:plan.sessions.length,leaseMs:45000}},
  async startTarget(){assert.equal(state.phase,'ownership_transferred');state.steps.push('start-target')},
  async verifyTarget(){return {sourceStillFenced:true,routingVerified:true,recoveredSessions:2}},
  async finishIncident(id,policy){assert.equal(state.phase,'verified');assert.deepEqual(policy,{cooldownUntil:now+600000,manualFailback:true});state.incident=null;state.snapshot.cooldownUntil=policy.cooldownUntil},
  async requireManualRecovery(id,phase){assert.equal(id,state.incident);assert.equal(phase,state.phase);state.steps.push('manual-recovery')},
  ...patch
 };
 return {state,driver};
}
test('only fresh independently confirmed crash plus all readiness gates permits promotion',()=>{
 assert.equal(evaluateFailover(snapshot(),now).action,'promote');
 for(const gate of gateNames){const s=snapshot();s.gates[gate]=false;assert.equal(evaluateFailover(s,now).action,'hold',gate)}
 for(const patch of [
  {enabled:false},{apiHealthy:false},{databaseHealthy:false},{hostHealthy:false},{primaryProcessState:'running'},{primaryProcessState:'unknown'},{primaryStopConfirmed:false},{primaryHeartbeatAt:now-30000},{primaryHeartbeatAt:null},{standbyHeartbeatAt:now-46000},{standbyHeartbeatAt:now+1},{observedAt:now-16000},{completeSourceInventory:false},{targetOwnedSessions:1},{openIncident:true},{manualHold:true},{cooldownUntil:now+1},{sessions:[]}
 ])assert.equal(evaluateFailover({...snapshot(),...patch},now).action,'hold',JSON.stringify(patch));
 const s=snapshot();s.sessions[1].sessionId=s.sessions[0].sessionId;assert.equal(evaluateFailover(s,now).action,'hold');
});
test('cohort promotion is ordered and blocks automatic failback and repeated ticks',async()=>{
 const {driver,state}=fixture();const result=await runFailoverCycle(driver);
 assert.deepEqual(result,{action:'promoted',incidentId:'incident-1',recoveredSessions:2});
 assert.deepEqual(state.steps,['planned','establish-fence','fenced','backup_verified','move-a','move-b','auth_ready','transfer','ownership_transferred','authorize-recovery','start-target','target_started','verified']);
 assert.equal((await runFailoverCycle(driver)).reason,'incident-or-cooldown');
});
test('lost fence blocks auth move and leaves incident open',async()=>{
 const {driver,state}=fixture({verifyFence:async id=>({incidentId:id,sourceStopped:true,sourceRestartBlocked:false,targetRuntimeStopped:true,exclusiveLockHeld:true})});
 assert.equal((await runFailoverCycle(driver)).action,'manual-recovery-required');
 assert.deepEqual(state.steps,['planned','establish-fence','manual-recovery']);assert.equal((await runFailoverCycle(driver)).reason,'incident-or-cooldown');
});
test('unverified encrypted backup blocks auth move',async()=>{
 const {driver,state}=fixture({verifyEncryptedBackup:async()=>({verified:false})});
 assert.equal((await runFailoverCycle(driver)).lastConfirmedPhase,'fenced');assert.equal(state.moved.length,0);assert.ok(!state.steps.includes('start-target'));
});
test('partial auth transfer never starts standby or repeats the move',async()=>{
 const {driver,state}=fixture();
 const move=driver.moveAuth;driver.moveAuth=async(id,plan,s)=>{if(s.sessionId==='b')throw Error('uncertain move');return move(id,plan,s)};
 assert.equal((await runFailoverCycle(driver)).lastConfirmedPhase,'backup_verified');assert.equal(state.moved.length,1);
 assert.ok(!state.steps.includes('transfer'));assert.ok(!state.steps.includes('start-target'));
 assert.equal((await runFailoverCycle(driver)).reason,'incident-or-cooldown');
});
test('ambiguous DB commit prevents target start and does not replay transfer',async()=>{
 let transfers=0;
 const {driver,state}=fixture({transferOwnership:async()=>{transfers++;throw Error('lost commit response')}});
 assert.equal((await runFailoverCycle(driver)).lastConfirmedPhase,'auth_ready');assert.equal(transfers,1);assert.ok(!state.steps.includes('start-target'));
 assert.equal((await runFailoverCycle(driver)).action,'hold');assert.equal(transfers,1);
});
test('partial target recovery remains open, never restarts source',async()=>{
 const {driver,state}=fixture({verifyTarget:async()=>({sourceStillFenced:true,routingVerified:true,recoveredSessions:1})});
 assert.equal((await runFailoverCycle(driver)).lastConfirmedPhase,'target_started');assert.ok(state.incident);assert.equal(state.steps.filter(x=>x==='start-target').length,1);
 assert.equal((await runFailoverCycle(driver)).action,'hold');
});
test('exclusive host lock rejects concurrent tick',async()=>{
 const {driver,state}=fixture();let release;const gate=new Promise(r=>release=r);
 driver.establishFence=async()=>gate;
 const a=runFailoverCycle(driver);await Promise.resolve();
 assert.equal((await runFailoverCycle(driver)).reason,'lock-busy');release();assert.equal((await a).action,'promoted');assert.equal(state.steps.filter(x=>x==='start-target').length,1);
});

test('supervised failback requires explicit verified approval and latest drained cohort, never automatic reversal',async()=>{
 const {driver,state}=fixture();
 Object.assign(state.snapshot,{primaryHeartbeatAt:now-1000,sourceDrained:true,newDispatchBlocked:true,targetFreshlyProvisioned:true});
 const approval={id:randomUUID(),priorIncidentId:randomUUID(),sourceInstance:state.snapshot.sourceInstance,targetInstance:state.snapshot.targetInstance,sourceWorker:state.snapshot.sourceWorker,targetWorker:state.snapshot.targetWorker,sessions:state.snapshot.sessions.map(s=>({...s})),expiresAt:now+60000};
 assert.equal((await runFailoverCycle(driver)).action,'hold');
 assert.equal((await runSupervisedFailbackCycle(driver,approval)).reason,'failback-approval-required');
 driver.verifyFailbackApproval=async()=>false;
 assert.equal((await runSupervisedFailbackCycle(driver,approval)).reason,'failback-approval-unverified');
 driver.verifyFailbackApproval=async()=>true;
 assert.equal((await runSupervisedFailbackCycle(driver,{...approval,expiresAt:now})).reason,'failback-approval-binding-mismatch');
 assert.equal((await runSupervisedFailbackCycle(driver,{...approval,sessions:approval.sessions.slice(0,1)})).reason,'failback-approval-binding-mismatch');
 state.snapshot.sourceDrained=false;
 assert.equal((await runSupervisedFailbackCycle(driver,approval)).reason,'supervised-failback-not-ready');
 state.snapshot.sourceDrained=true;
 const begin=driver.beginIncident;
 driver.beginIncident=async plan=>{assert.equal(plan.mode,'failback');assert.equal(plan.approvalId,approval.id);assert.equal(plan.priorIncidentId,approval.priorIncidentId);return begin(plan)};
 assert.equal((await runSupervisedFailbackCycle(driver,approval)).action,'promoted');
 assert.equal(state.steps.filter(x=>x==='start-target').length,1);
});
