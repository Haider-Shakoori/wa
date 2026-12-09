import test from 'node:test';
import assert from 'node:assert/strict';
import {createScopedRuntimeStore} from '../src/scoped-runtime-store.js';
import {FencedRuntimePool} from '../src/fenced-runtime-pool.js';
const row={id:'session',organization_id:'org',worker_id:'primary',ownership_epoch:'1'};
const message={id:'msg',session_id:'session',organization_id:'org',worker_id:'primary',claim_ownership_epoch:'1',attempts:1,status:'claimed',message_type:'text'};
test('scoped store carries immutable session and attempt information across asynchronous sends',async()=>{
 const calls=[];
 const transport=async(path,body)=>{calls.push({path,body});return {ownershipAccepted:true}};
 const scope=createScopedRuntimeStore(row,'primary',transport);
 await assert.rejects(()=>scope.store.heartbeat('other'),/mismatch/);
 assert.throws(()=>scope.store.markMessageSent('msg','provider'),/context/);
 await scope.runMessage(message,async store=>{
   await Promise.resolve();await store.markMessageSent('msg','provider');
 });
 assert.equal(calls[0].path,'/messages/assert-claim');
 assert.deepEqual(calls[1].body,{messageId:'msg',attempt:'1',providerMessageId:'provider',sessionId:'session',organizationId:'org',workerId:'primary',ownershipEpoch:'1'});
 assert.throws(()=>scope.store.markMessageSent('msg','late'),/context/);
 await assert.rejects(()=>scope.runMessage({...message,claim_ownership_epoch:'2'},()=>{}),/generation/);
 scope.revoke();await assert.rejects(()=>scope.store.heartbeat('session'),/revoked/);
});
test('missing explicit ownership acknowledgement revokes the scope',async()=>{
 let calls=0;const scope=createScopedRuntimeStore(row,'primary',async()=>{calls++;return {ok:true}});
 await assert.rejects(()=>scope.assertOwnership(),/not accepted/);
 assert.equal(scope.isRevoked(),true);
 await assert.rejects(()=>scope.store.heartbeat('session'),/revoked/);assert.equal(calls,1);
});
test('pool prevents simultaneous attachment, verifies claims and retires without logout',async()=>{
 let release;const gate=new Promise(r=>release=r);let disposed=0,sends=0,logouts=0;
 const calls=[];
 const pool=new FencedRuntimePool({workerId:'primary',transport:async(path,body)=>{calls.push({path,body});return {ownershipAccepted:true}},
 createManager:async({store})=>({disconnectRuntime:async()=>{disposed++},logout:async()=>{logouts++},sendText:async(id,m)=>{sends++;await gate;await store.markMessageSent(m.id,'provider')}})});
 const attach=pool.attach(row,'baileys');await assert.rejects(()=>pool.attach(row,'baileys'),/already exists/);await attach;
 await assert.rejects(()=>pool.dispatch({...message,claim_ownership_epoch:'0'}),/generation/);
 const send=pool.dispatch(message);await Promise.resolve();
 await assert.rejects(()=>pool.dispatch(message),/progress/);
 await assert.rejects(()=>pool.retire('session'),/progress/);
 release();await send;assert.equal(sends,1);
 await pool.retire('session');assert.equal(disposed,1);assert.equal(logouts,0);
 await assert.rejects(()=>pool.dispatch(message),/unavailable/);
 assert.ok(calls.some(c=>c.path==='/messages/sent'&&c.body.attempt==='1'));
});
test('failed retirement leaves a revoked entry and blocks replacement',async()=>{
 const pool=new FencedRuntimePool({workerId:'primary',transport:async()=>({ownershipAccepted:true}),createManager:async()=>({disconnectRuntime:async()=>{throw Error('close failed')}})});
 await pool.attach(row,'chromium');await assert.rejects(()=>pool.retire('session'),/close failed/);
 await assert.rejects(()=>pool.attach({...row,ownership_epoch:'2'},'chromium'),/already exists/);
 await assert.rejects(()=>pool.dispatch(message),/revoked/);
});
