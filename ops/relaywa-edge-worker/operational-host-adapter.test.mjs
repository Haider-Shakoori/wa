import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,randomBytes} from 'node:crypto';
import {createSupervisorVerifier,readPrivateHostRecord} from './host-supervisor-verifier.mjs';
import {createOperationalHostAdapter} from './operational-host-adapter.mjs';
test('supervisor proof requires exact pinned identity, current review and masked inactive units',async()=>{
 const source={id:'a'.repeat(64)},target={id:'b'.repeat(64)},plan={sourceInstance:randomUUID(),targetInstance:randomUUID()};
 const now=1800000000000,a={version:1,sourceContainerId:source.id,targetContainerId:target.id,...plan,inventoryReviewed:true,externalLaunchersDisabled:true,exclusiveDockerAuthorityVerified:true,reviewReference:'fixture-review',reviewedAt:now-1000,expiresAt:now+60000,maskedUnits:['fixture.service']};
 let output='LoadState=masked\nUnitFileState=masked\nActiveState=inactive\nSubState=dead';
 const verifier=createSupervisorVerifier({readRecord:async()=>a,now:()=>now,execute:async()=>output});
 assert.equal((await verifier('fixture',plan,{source,target})).inventoryVerified,true);
 output=output.replace('ActiveState=inactive','ActiveState=active');
 assert.equal((await verifier('fixture',plan,{source,target})).inventoryVerified,false);
 a.expiresAt=now;
 assert.equal((await verifier('fixture',plan,{source,target})).sourceRestartBlocked,false);
});
test('target verification requires route, exact instance and connected live database cohort',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-host-probe-'));
 try{
  const instanceId=randomUUID(),id=randomUUID(),org=randomUUID(),workerId='standby',secret=randomBytes(32).toString('base64url'),dispatchPort=39445;
  const route={instanceId,url:'http://127.0.0.1:'+dispatchPort,secret};
  const file=join(root,instanceId+'.json');await writeFile(file,JSON.stringify(route),{mode:0o600});
  assert.deepEqual(await readPrivateHostRecord(file),route);
  const plan={targetInstance:instanceId,targetWorker:workerId,sessions:[{sessionId:id,organizationId:org,epoch:'1',engine:'baileys'}]};
  let status='connected',routeOk=true,fence=true;
  const adapter=createOperationalHostAdapter({observe:async()=>({}),verifySupervisors:async()=>({}),db:{transaction:async fn=>fn({query:async sql=>sql.startsWith('SET')?{rows:[]}:{rows:[{id,organization_id:org,worker_id:workerId,ownership_epoch:'2',engine:'baileys',status,live:true}]}})},target:{instanceId,workerId,dispatchPort},controlRoot:root,routeRoot:root,authMounts:{},apiUrl:'https://example.invalid',verifyApiRoute:async()=>routeOk,recoveryTimeoutMs:1000,fetchImpl:async(url,options)=>{
   assert.equal(url,route.url+'/fenced-health');assert.equal(options.headers.authorization,'Bearer '+secret);
   return {ok:true,json:async()=>({instanceId,accepting:true,sessionIds:[id]})};
  }});
  const result=()=>adapter.verifyTarget('fixture',plan,async()=>fence);
  assert.deepEqual(await result(),{sourceStillFenced:true,routingVerified:true,recoveredSessions:1});
  status='reconnecting';assert.equal((await result()).recoveredSessions,0);
  status='connected';routeOk=false;assert.equal((await result()).routingVerified,false);
  fence=false;assert.equal((await result()).sourceStillFenced,false);
 }finally{await rm(root,{recursive:true,force:true})}
});
