import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import {createHostLock} from './host-failover-lock.mjs';
import {createFailoverDriver} from './failover-driver.mjs';
import {verifyEncryptedAuthBackup} from './encrypted-auth-backup.mjs';
test('independent host lock instances serialize on the same inode',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-host-lock-fixture-'));
 try{
  const path=join(root,'host.lock'),a=createHostLock(path),b=createHostLock(path);
  await a.withHostLock(async()=>{
   assert.equal(await a.verify(),true);
   assert.deepEqual(await b.withHostLock(()=>{throw Error('overlap')}),{action:'hold',reason:'lock-busy'});
  });
  assert.equal(await a.verify(),false);
  assert.equal(await b.withHostLock(()=>b.verify()),true);
 }finally{await rm(root,{recursive:true,force:true})}
});
const gates=['runtimeEpochEnforced','legacyPathsFenced','instanceEnrollmentReady','authHandoffReady','encryptedBackupVerified','dispatchRoutingReady','standbyRuntimeReady','exclusiveHostLockReady','restartFencingReady','databaseTransferReady','recoveryDrillPassed'];
async function fixture(fn){
 const root=await mkdtemp(join(tmpdir(),'relaywa-driver-fixture-'));
 try{
  const sourceRoot=join(root,'source'),targetRoot=join(root,'target'),backupRoot=join(root,'backup');
  for(const d of [sourceRoot,targetRoot,backupRoot])await mkdir(d,{mode:0o700});
  const sessionId=randomUUID(),sourceInstance=randomUUID(),targetInstance=randomUUID(),org=randomUUID();
  const sourceProfile=join(sourceRoot,sessionId);await mkdir(sourceProfile,{mode:0o700});
  await writeFile(join(sourceProfile,'synthetic.json'),'synthetic-auth-only',{mode:0o600});
  const source={name:'fixture-source',id:'a'.repeat(64)},target={name:'fixture-target',id:'b'.repeat(64)};
  const rows=new Map([source,target].map(x=>[x.id,[x.id,'/'+x.name,{Status:'exited',Running:false,Restarting:false,Pid:0},{Name:'unless-stopped'},false,{}]]));
  const now=1800000000000,backupKey=randomBytes(32);
  const snapshot={enabled:true,gates:Object.fromEntries(gates.map(k=>[k,true])),apiHealthy:true,databaseHealthy:true,hostHealthy:true,observedAt:now,primaryHeartbeatAt:now-121000,standbyHeartbeatAt:now-1000,standbyMode:'heartbeat-only',primaryProcessState:'stopped',primaryStopConfirmed:true,completeSourceInventory:true,targetOwnedSessions:0,sourceWorker:'primary',targetWorker:'standby',sourceInstance,targetInstance,sessions:[{sessionId,organizationId:org,workerId:'primary',instanceId:sourceInstance,epoch:'1',engine:'baileys'}]};
  const state={phase:null,incident:null,moves:[],backups:[],starts:0,transfers:0,prepared:null,manual:false,admissions:[]};
  const db={transaction:async fn=>fn({fixture:true,query:async()=>({rows:[]})})};
  const journal={
   async beginFailoverIncident(){state.incident=randomUUID();state.phase='planned';return state.incident},
   async recordFailoverPhase(c,id,prev,next){assert.equal(id,state.incident);assert.equal(prev,state.phase);state.phase=next},
   async recordFailoverBackup(c,id,record){assert.equal(state.phase,'fenced');state.backups.push(record)},
   async recordFailoverAuthMove(c,id,s,ref){state.moves.push({sessionId:s,reference:ref})},
   async finishFailoverIncident(){assert.equal(state.phase,'verified');state.completed=true},
   async requireFailoverManualRecovery(){state.manual=true}
  };
  const transfer={
   async transferFencedOwnership(c,id,h,w,moves){assert.equal(state.phase,'auth_ready');assert.deepEqual(moves,state.moves);state.transfers++;state.phase='ownership_transferred';return {phase:state.phase,count:1}},
   async authorizeTargetRecovery(){assert.equal(state.phase,'ownership_transferred');return {count:1,leaseMs:45000}}
  };
  const admission={async closeAdmissionForHandoff(c,plan){state.admissions.push({instance:plan.sourceInstance,accepting:false})},async openAdmissionAfterHandoff(c,id,instance){assert.equal(state.phase,'verified');assert.equal(state.completed,true);state.admissions.push({instance,accepting:true})}};
  const host={
   async observe(){return {...snapshot,openIncident:!!state.incident}},
   async verifySupervisors(){return {sourceRestartBlocked:true,targetStartBlocked:true,inventoryVerified:true}},
   async prepareTarget(id,plan,manifest){state.prepared=manifest;return {verified:true}},
   async verifyTarget(){return {sourceStillFenced:true,routingVerified:true,recoveredSessions:1}}
  };
  const args={hostKey:'fixture-host',lockPath:join(root,'host.lock'),inventory:{source,target,sourceRoots:{baileys:sourceRoot},targetRoots:{baileys:targetRoot},backupRoot},db,journal,transfer,admission,host,backupKey,backupKeyReference:'fixture-key',now:()=>now,
   executeDocker:async args=>{
    const row=rows.get(args.at(-1));assert.ok(row);
    if(args[0]==='inspect')return JSON.stringify(row);
    if(args[0]==='start'){assert.equal(args[1],target.id);assert.equal(state.phase,'ownership_transferred');state.starts++;row[2]={Status:'running',Running:true,Restarting:false,Pid:100};return ''}
    assert.deepEqual(args.slice(0,2),['update','--restart=no']);row[3].Name='no';return '';
   }};
  await fn({args,state,host,sessionId,sourceProfile,targetRoot,backupRoot,backupKey});
 }finally{await rm(root,{recursive:true,force:true})}
}
test('composed coordinator fences, encrypts, moves, prepares manifest, transfers and starts in order',()=>fixture(async({args,state,sourceProfile,backupRoot,backupKey,sessionId})=>{
 const result=await createFailoverDriver(args).run();
 assert.equal(result.action,'promoted');assert.equal(state.transfers,1);assert.equal(state.starts,1);assert.equal(state.backups.length,1);assert.equal(state.backups[0].keyReference,'fixture-key');assert.equal(state.completed,true);assert.deepEqual(state.admissions,[{instance:(await args.host.observe()).sourceInstance,accepting:false},{instance:(await args.host.observe()).targetInstance,accepting:true}]);
 assert.equal(state.prepared[0].ownership_epoch,'2');assert.equal(state.prepared[0].ownership_instance_id,(await args.host.observe()).targetInstance);
 await assert.rejects(()=>lstat(sourceProfile),{code:'ENOENT'});
 assert.equal(await readFile(join(state.prepared[0].authRoot,sessionId,'synthetic.json'),'utf8'),'synthetic-auth-only');
 const files=await readdir(backupRoot);assert.equal(files.length,1);assert.match(files[0],/\.rwauth$/);
 assert.match((await verifyEncryptedAuthBackup(join(backupRoot,files[0]),backupKey)).archiveSha256,/^[a-f0-9]{64}$/);
}));
test('unverified target preparation blocks database transfer and target launch',()=>fixture(async({args,state,host})=>{
 host.prepareTarget=async()=>({verified:false});
 const result=await createFailoverDriver(args).run();
 assert.equal(result.action,'manual-recovery-required');assert.equal(state.phase,'auth_ready');assert.equal(state.transfers,0);assert.equal(state.starts,0);assert.equal(state.manual,true);assert.equal(state.admissions.length,1);assert.equal(state.admissions[0].accepting,false);
 assert.equal((await createFailoverDriver(args).run()).action,'hold');
}));
