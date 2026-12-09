import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {startFencedStandbyRuntime} from '../src/fenced-standby-runtime.js';
import {startFencedDispatch} from '../src/fenced-direct-dispatch.js';

test('replacement runtime restores isolated profiles and serves authenticated instance-bound dispatch',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-fenced-runtime-fixture-'));
 let runtime,listener;
 try{
  const instanceId=randomUUID(),id=randomUUID(),messageId=randomUUID(),org=randomUUID();
  await mkdir(join(root,id),{mode:0o700});
  const row={id,organization_id:org,worker_id:'standby',ownership_instance_id:instanceId,ownership_epoch:'2',status:'reconnecting',engine:'baileys',authRoot:root};
  let sent=0,restored=0,closed=0,claims=0;
  const calls=[];
  runtime=await startFencedStandbyRuntime({workerId:'standby',instanceId,sessions:[row],pollMs:60000,heartbeatMs:10000,
   transport:async(path,body)=>{
    calls.push(path);assert.equal(body.ownershipEpoch,'2');assert.equal(body.sessionId,id);
    if(path==='/messages/claim'){
     claims++;
     return {ownershipAccepted:true,message:{id:messageId,session_id:id,organization_id:org,worker_id:'standby',claim_ownership_epoch:'2',attempts:1,status:'claimed',message_type:'text'}};
    }
    return {ownershipAccepted:true};
   },
   createManager:async({store,authRoot})=>{
    assert.equal(authRoot,root);
    return {restore:async()=>{restored++},disconnectRuntime:async()=>{closed++},sendText:async(session,msg)=>{sent++;await store.markMessageSent(msg.id,'synthetic-provider')}};
   }
  });
  const secret=randomBytes(32).toString('base64url');
  listener=await startFencedDispatch({runtime,secret});
  const base='http://127.0.0.1:'+listener.server.address().port;
  const request=(session,token)=>fetch(base+'/fenced-dispatch/'+session+'/'+messageId,{method:'POST',headers:{authorization:'Bearer '+token}});
  assert.equal((await request(id,'wrong')).status,401);
  assert.equal((await request(randomUUID(),secret)).status,503);
  assert.equal(claims,0);
  const response=await request(id,secret);
  assert.equal(response.status,200);assert.deepEqual(await response.json(),{sent:true,messageId});
  assert.equal(restored,1);assert.equal(sent,1);
  assert.ok(calls.includes('/sessions/heartbeat'));assert.ok(calls.includes('/messages/assert-claim'));assert.ok(calls.includes('/messages/sent'));
  await listener.close();listener=null;await runtime.close();runtime=null;
  assert.equal(closed,1);
 }finally{if(listener)await listener.close();if(runtime)await runtime.close();await rm(root,{recursive:true,force:true})}
});
test('replacement startup rejects a missing profile before a manager can start',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-fenced-missing-fixture-'));
 try{
  const instanceId=randomUUID();
  await assert.rejects(()=>startFencedStandbyRuntime({workerId:'standby',instanceId,sessions:[{id:randomUUID(),organization_id:'o',worker_id:'standby',ownership_instance_id:instanceId,ownership_epoch:'2',status:'reconnecting',engine:'baileys',authRoot:root}],transport:async()=>{throw Error('unexpected transport')},createManager:async()=>{throw Error('unexpected manager')}}),/ENOENT/);
 }finally{await rm(root,{recursive:true,force:true})}
});

test('dynamic assignment attaches a new generation with fresh auth and never restores old credentials',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-dynamic-fixture-'));
 let runtime;
 try{
  const instanceId=randomUUID(),existing=randomUUID(),fresh=randomUUID(),org=randomUUID(),commandId=randomUUID();
  const oldRoot=join(root,'existing'),dynamicRoot=join(root,'dynamic');
  await mkdir(oldRoot,{mode:0o700});await mkdir(join(oldRoot,existing),{mode:0o700});await mkdir(dynamicRoot,{mode:0o700});
  const row={id:existing,organization_id:org,worker_id:'standby',ownership_instance_id:instanceId,ownership_epoch:'2',status:'reconnecting',engine:'baileys',authRoot:oldRoot};
  const newRow={...row,id:fresh,ownership_epoch:'3',status:'connecting'};
  delete newRow.authRoot;
  let restored=0,connected=0,completed=0,claimed=false;
  runtime=await startFencedStandbyRuntime({workerId:'standby',instanceId,sessions:[row],pollMs:1000,heartbeatMs:1000,dynamicAuthRoots:{baileys:dynamicRoot},
    transport:async(path,body)=>{
     if(path==='/sessions/dynamic-assignments'){assert.equal(body.instanceId,instanceId);return {ownershipAccepted:true,sessions:[newRow]}}
     if(path==='/commands/claim'&&body.sessionId===fresh&&!claimed){
      claimed=true;return {ownershipAccepted:true,command:{id:commandId,session_id:fresh,organization_id:org,worker_id:'standby',claim_ownership_epoch:'3',attempts:'1',status:'claimed',command:'connect'}};
     }
     if(path==='/commands/complete'){assert.equal(body.commandId,commandId);completed++}
     return {ownershipAccepted:true};
    },
    createManager:async({grant,authRoot})=>{
     if(grant.sessionId===fresh)assert.equal(authRoot,join(dynamicRoot,'dynamic-'+fresh+'-3'));
     return {restore:async()=>{restored++},connect:async()=>{connected++},disconnectRuntime:async()=>{}};
    }
  });
  const deadline=Date.now()+5000;
  while(!completed&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
  assert.equal(restored,1);assert.equal(connected,1);assert.equal(completed,1);
  assert.ok(runtime.sessionIds.includes(fresh));
 }finally{if(runtime)await runtime.close();await rm(root,{recursive:true,force:true})}
});
