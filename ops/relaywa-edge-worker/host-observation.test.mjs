import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createHostObservation} from './host-observation.mjs';
import {evaluateFailover} from './failover-coordinator.mjs';
function fixture(){
 const now=1800000000000,source={id:'a'.repeat(64),name:'primary',instanceId:randomUUID(),workerId:'primary'},target={id:'b'.repeat(64),name:'replacement',instanceId:randomUUID(),workerId:'standby'};
 const state={Status:'exited',Running:false,Restarting:false,Pid:0};
 const gates=Object.fromEntries(['runtimeEpochEnforced','legacyPathsFenced','instanceEnrollmentReady','authHandoffReady','encryptedBackupVerified','dispatchRoutingReady','standbyRuntimeReady','exclusiveHostLockReady','restartFencingReady','databaseTransferReady','recoveryDrillPassed'].map(k=>[k,true]));
 const rows=[{id:randomUUID(),organization_id:randomUUID(),worker_id:source.workerId,ownership_instance_id:source.instanceId,ownership_epoch:'1',engine:'baileys',status:'connected',last_heartbeat_at:new Date(now-121000).toISOString()}];
 const options={hostKey:'fixture',source,target,now:()=>now,readActivation:async()=>({enabled:true,gates}),health:async()=>true,verifyInventory:async()=>true,readStandbyHeartbeat:async()=>({instanceId:target.instanceId,heartbeatAt:new Date(now-1000).toISOString(),mode:'heartbeat-only'}),
 execute:async args=>{const x=[source,target].find(c=>c.id===args.at(-1));return JSON.stringify([x.id,'/'+x.name,state,{Name:'no'},{'relaywa.instance':x.instanceId,'relaywa.runtime':'fenced'}])},
 db:{transaction:async fn=>fn({query:async sql=>{
  if(sql.startsWith('SET'))return {rows:[]};
  if(sql.includes('FROM relaywa_runtime_instances'))return {rows:[source,target].map(x=>({id:x.instanceId,worker_id:x.workerId,revoked_at:null}))};
  if(sql.includes('FROM whatsapp_sessions'))return {rows};
  if(sql.includes('FROM relaywa_failover_incidents'))return {rows:[]};
  throw Error('unexpected query');
 }})}};
 return {options,now,rows,state,target};
}
test('read-only observation binds full cohort, process state and heartbeat',async()=>{
 const {options,now,rows,state}=fixture();
 assert.equal(evaluateFailover(await createHostObservation(options)(),now).action,'promote');
 state.Status='running';state.Running=true;state.Pid=123;
 assert.equal(evaluateFailover(await createHostObservation(options)(),now).reason,'primary-not-proven-stopped');
 state.Status='exited';state.Running=false;state.Pid=0;
 rows.push({...rows[0],id:randomUUID(),status:'logged_out'});
 assert.equal(evaluateFailover(await createHostObservation(options)(),now).reason,'incomplete-or-conflicting-inventory');
});
test('disabled observation does not inspect Docker or database; stale or missing evidence holds',async()=>{
 const {options,now}=fixture();
 const disabled=await createHostObservation({...options,readActivation:async()=>({enabled:false}),execute:async()=>{throw Error('unexpected inspect')},db:{transaction:async()=>{throw Error('unexpected query')}}})();
 assert.deepEqual(disabled,{enabled:false,observedAt:now});
 assert.equal(evaluateFailover(await createHostObservation({...options,readStandbyHeartbeat:async()=>null})(),now).action,'hold');
 assert.equal(evaluateFailover(await createHostObservation({...options,verifyInventory:async()=>false})(),now).action,'hold');
 assert.equal((await createHostObservation({...options,execute:async()=>{throw Error('unavailable')}})()).enabled,false);
});
