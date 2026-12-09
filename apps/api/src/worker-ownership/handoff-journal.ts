// Internal coordinator foundation. No HTTP route, timer or production caller.
// References are audit identifiers supplied by a future trusted host coordinator;
// they are NOT cryptographic proof of process exit or auth transfer by themselves.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

type Owner = {worker_id:string|null;ownership_epoch:string;deleted_at:Date|null};
type Handoff = {id:string;session_id:string;source_worker:string;target_worker:string;source_epoch:string;state:string};
const workerValid=(s:string)=>/^[a-zA-Z0-9._:-]{1,120}$/.test(s);
const refValid=(s:string)=>/^[a-zA-Z0-9._:-]{1,160}$/.test(s);
const assert=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)};
async function lockSession(client:PoolClient,sessionId:string):Promise<Owner>{
 const r=await client.query<Owner>('SELECT worker_id,ownership_epoch::text,deleted_at FROM whatsapp_sessions WHERE id::text=$1 FOR UPDATE',[sessionId]);
 const row=r.rows[0];assert(row&&!row.deleted_at,'Session unavailable');return row;
}
async function lockHandoff(client:PoolClient,id:string):Promise<Handoff>{
 const r=await client.query<Handoff>('SELECT id::text,session_id,source_worker,target_worker,source_epoch::text,state FROM relaywa_session_handoffs WHERE id=$1 FOR UPDATE',[id]);
 assert(r.rows[0],'Handoff unavailable');return r.rows[0];
}
// Caller owns a transaction. All operations lock session before handoff,
// avoiding deadlocks and making concurrent planners serialize.
export async function planHandoff(client:PoolClient,sessionId:string,source:string,target:string,expectedEpoch:string){
 assert(workerValid(source)&&workerValid(target)&&source!==target,'Invalid worker pair');
 assert(/^(0|[1-9][0-9]*)$/.test(expectedEpoch),'Invalid ownership epoch');
 const owner=await lockSession(client,sessionId);
 assert(owner.worker_id===source&&owner.ownership_epoch===expectedEpoch,'Ownership changed');
 const id=randomUUID();
 const r=await client.query('INSERT INTO relaywa_session_handoffs(id,session_id,source_worker,target_worker,source_epoch,state) VALUES ($1,$2,$3,$4,$5,\'planned\') ON CONFLICT (session_id) WHERE state IN (\'planned\',\'fenced\',\'auth_ready\') DO NOTHING RETURNING id',[id,sessionId,source,target,expectedEpoch]);
 assert(r.rowCount===1,'Open handoff already exists');return id;
}
async function lockedContext(client:PoolClient,sessionId:string,id:string){
 const owner=await lockSession(client,sessionId),h=await lockHandoff(client,id);
 assert(h.session_id===sessionId,'Handoff session mismatch');
 assert(owner.worker_id===h.source_worker&&owner.ownership_epoch===h.source_epoch,'Ownership changed');
 return h;
}
// These two transitions only record evidence REFERENCES. The external
// coordinator must verify real fencing and auth ownership first.
export async function recordFenceReference(client:PoolClient,sessionId:string,id:string,reference:string){
 assert(refValid(reference),'Invalid fence reference');
 const h=await lockedContext(client,sessionId,id);
 assert(h.state==='planned','Handoff is not planned');
 await client.query("UPDATE relaywa_session_handoffs SET state='fenced',fenced_at=now(),fence_reference=$2 WHERE id=$1",[id,reference]);
}
export async function recordAuthReference(client:PoolClient,sessionId:string,id:string,reference:string){
 assert(refValid(reference),'Invalid auth reference');
 const h=await lockedContext(client,sessionId,id);
 assert(h.state==='fenced','Source fencing not recorded');
 await client.query("UPDATE relaywa_session_handoffs SET state='auth_ready',auth_ready_at=now(),auth_reference=$2 WHERE id=$1",[id,reference]);
}
// Deliberately no ownership transfer routine yet: legacy runtime paths have
// not been epoch-fenced. Only cancel before fencing; later recovery must be
// handled by a verified coordinator, not by clearing a journal row.
export async function cancelPlannedHandoff(client:PoolClient,sessionId:string,id:string){
 const h=await lockedContext(client,sessionId,id);
 assert(h.state==='planned','Fenced handoff requires supervised recovery');
 await client.query("UPDATE relaywa_session_handoffs SET state='cancelled',cancelled_at=now() WHERE id=$1",[id]);
}
export function matchesOwnership(expected:{workerId:string;epoch:string},actual:{workerId:string|null;epoch:string}){
 return actual.workerId===expected.workerId&&actual.epoch===expected.epoch&&/^(0|[1-9][0-9]*)$/.test(expected.epoch);
}
