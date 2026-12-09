import test from 'node:test';
import assert from 'node:assert/strict';
import {captureOwnership,captureWork,scopedCallback} from '../src/runtime-ownership-grant.js';
const row={id:'s',organization_id:'o',worker_id:'primary',ownership_epoch:'1'};
test('delayed callbacks retain immutable old generation and cannot inherit newer ownership',async()=>{
 const grant=captureOwnership({...row},'primary');
 const calls=[];
 const cb=scopedCallback(async(path,body)=>calls.push({path,body}),grant,'/sessions/heartbeat',{ownershipEpoch:'999',workerId:'other'});
 const newGrant=captureOwnership({...row,ownership_epoch:'2'},'primary');
 assert.equal(newGrant.epoch,'2');await cb();
 assert.equal(calls[0].body.ownershipEpoch,'1');assert.equal(calls[0].body.workerId,'primary');
 assert.ok(Object.isFrozen(grant));assert.ok(Object.isFrozen(calls[0].body));
 assert.throws(()=>captureOwnership({...row,ownership_epoch:1},'primary'));
 assert.throws(()=>captureOwnership(row,'standby'));
});
test('work claims must match captured organization, session, worker, generation and attempt',()=>{
 const grant=captureOwnership(row,'primary');
 const work={id:'m',session_id:'s',organization_id:'o',worker_id:'primary',claim_ownership_epoch:'1',attempts:2,status:'claimed'};
 assert.equal(captureWork(grant,work).attempt,'2');
 for(const patch of [{claim_ownership_epoch:null},{claim_ownership_epoch:'2'},{session_id:'other'},{organization_id:'other'},{worker_id:'standby'},{status:'sent'},{attempts:0}])assert.throws(()=>captureWork(grant,{...work,...patch}));
});
