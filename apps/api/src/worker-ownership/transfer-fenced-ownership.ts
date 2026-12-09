// Staged transactional transfer. Never called by customer HTTP routes.
// Host coordinator must establish physical fencing before entering this
// transaction, keep its exclusive lock, and supply verified auth move refs.
// No message or command rows are modified, including uncertain claims.
import type {PoolClient} from 'pg';
type Member={sessionId:string;organizationId:string;workerId:string;instanceId:string;epoch:string;engine:string};
type Move={sessionId:string;reference:string};
type Incident={id:string;host_key:string;source_instance:string;target_instance:string;phase:string;cohort:Member[];completed_at:unknown;manual_recovery_required:boolean};
const check=(v:unknown,m:string)=>{if(!v)throw Error(m)};
const epoch=(s:string)=>/^(0|[1-9][0-9]{0,18})$/.test(s)&&BigInt(s)<9223372036854775807n;
export async function transferFencedOwnership(c:PoolClient,incidentId:string,host:string,targetWorker:string,moves:Move[]){
 // Serialize ownership transfer against new lifecycle admissions.
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
 const admission=await c.query("SELECT 1 FROM relaywa_runtime_admission WHERE id='global' AND accepting FOR UPDATE");
 check(admission.rowCount===0,'Close runtime admission before ownership transfer');
 const result=await c.query<Incident>('SELECT * FROM relaywa_failover_incidents WHERE id=$1 AND host_key=$2 FOR UPDATE',[incidentId,host]);
 const i=result.rows[0];
 check(i&&i.phase==='auth_ready'&&!i.completed_at&&!i.manual_recovery_required,'Incident not eligible for transfer');
 const cohort=i.cohort;
 check(Array.isArray(cohort)&&cohort.length>0&&cohort.length<=1000,'Invalid cohort');
 const ids=new Set(cohort.map(s=>s.sessionId));
 check(ids.size===cohort.length&&Array.isArray(moves)&&moves.length===ids.size&&new Set(moves.map(m=>m.sessionId)).size===ids.size,'Transfer cohort mismatch');
 // Bind to every recorded auth move, not merely a matching count.
 const recorded=await c.query<{session_id:string;auth_reference:string}>('SELECT session_id,auth_reference FROM relaywa_failover_auth_moves WHERE incident_id=$1',[incidentId]);
 const refs=new Map(recorded.rows.map(r=>[r.session_id,r.auth_reference]));
 check(refs.size===ids.size&&moves.every(m=>ids.has(m.sessionId)&&refs.get(m.sessionId)===m.reference),'Auth reference mismatch');
 // Same lock order as callbacks: instance then session. Sort instance IDs
 // deterministically to serialize transfers that involve either runtime.
 const instances=await c.query<{id:string;worker_id:string;revoked_at:unknown}>('SELECT id::text,worker_id,revoked_at FROM relaywa_runtime_instances WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[[i.source_instance,i.target_instance]]);
 const source=instances.rows.find(r=>r.id===i.source_instance);
 const target=instances.rows.find(r=>r.id===i.target_instance);
 check(source&&target&&!source.revoked_at&&!target.revoked_at&&source.worker_id!==target.worker_id&&target.worker_id===targetWorker,'Runtime identity mismatch or revoked');
 const sessions=await c.query<{id:string;organization_id:string;worker_id:string;ownership_instance_id:string|null;ownership_epoch:string;engine:string;status:string}>(
  'SELECT id::text,organization_id::text,worker_id,ownership_instance_id::text,ownership_epoch::text,engine,status FROM whatsapp_sessions WHERE deleted_at IS NULL AND (ownership_instance_id=ANY($1::uuid[]) OR worker_id=ANY($2::text[])) ORDER BY id FOR UPDATE',
  [[i.source_instance,i.target_instance],[source!.worker_id,target!.worker_id]]);
 // Require entire source ownership cohort, including any unexpected legacy
 // assignment, and no sessions already owned by the destination.
 check(sessions.rows.length===cohort.length,'Source or target inventory changed');
 const byId=new Map(sessions.rows.map(s=>[s.id,s]));
 for(const s of cohort){
  const row=byId.get(s.sessionId);
  check(row&&s.instanceId===i.source_instance&&s.workerId===source!.worker_id&&row.worker_id===s.workerId&&row.ownership_instance_id===s.instanceId&&row.organization_id===s.organizationId&&row.ownership_epoch===s.epoch&&epoch(s.epoch)&&row.engine===s.engine&&['connecting','connected','reconnecting','disconnected'].includes(row.status),'Session ownership, engine or recovery eligibility changed');
 }
 const revoked=await c.query('UPDATE relaywa_runtime_instances SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL',[i.source_instance]);
 check(revoked.rowCount===1,'Source revocation failed');
 for(const s of cohort){
  const changed=await c.query("UPDATE whatsapp_sessions SET worker_id=$2,ownership_instance_id=$3,ownership_epoch=ownership_epoch+1,worker_lease_expires_at=NULL,status='reconnecting',updated_at=now() WHERE id::text=$1 AND ownership_instance_id=$4 AND ownership_epoch=$5::bigint",[s.sessionId,targetWorker,i.target_instance,i.source_instance,s.epoch]);
  check(changed.rowCount===1,'Ownership transfer failed');
 }
 // Journal and data commit together; a lost response is resolved by reading
 // the journal, never by repeating transfer or incrementing epochs again.
 await c.query("UPDATE relaywa_failover_incidents SET phase='ownership_transferred',updated_at=now() WHERE id=$1",[incidentId]);
 await c.query("INSERT INTO relaywa_failover_phase_events(incident_id,phase,evidence) VALUES($1,'ownership_transferred',$2::jsonb)",[incidentId,JSON.stringify({count:cohort.length})]);
 return {count:cohort.length,phase:'ownership_transferred' as const};
}
// Read-only recovery inspection; call in a REPEATABLE READ READ ONLY transaction
// or under the exclusive coordinator lock. Do not start, restart, or reverse a worker
// based solely on this response. Physical fence/auth inspection is separate.
export async function inspectFailoverTransfer(c:PoolClient,incidentId:string,host:string){
 const q=await c.query<Incident>('SELECT * FROM relaywa_failover_incidents WHERE id=$1 AND host_key=$2',[incidentId,host]);
 const i=q.rows[0];if(!i)return {state:'missing' as const};
 const ids=i.cohort.map(s=>s.sessionId);
 const r=await c.query<{id:string;ownership_instance_id:string|null;ownership_epoch:string}>('SELECT id::text,ownership_instance_id::text,ownership_epoch::text FROM whatsapp_sessions WHERE id::text=ANY($1::text[]) AND deleted_at IS NULL',[ids]);
 const a=await c.query<{id:string;revoked_at:unknown}>('SELECT id::text,revoked_at FROM relaywa_runtime_instances WHERE id=ANY($1::uuid[])',[[i.source_instance,i.target_instance]]);
 const source=a.rows.find(x=>x.id===i.source_instance),target=a.rows.find(x=>x.id===i.target_instance);
 const rows=new Map(r.rows.map(s=>[s.id,s]));
 const before=Boolean(source&&!source.revoked_at&&target&&!target.revoked_at&&i.cohort.every(s=>rows.get(s.sessionId)?.ownership_instance_id===i.source_instance&&rows.get(s.sessionId)?.ownership_epoch===s.epoch));
 const after=Boolean(source?.revoked_at&&target&&!target.revoked_at&&i.cohort.every(s=>rows.get(s.sessionId)?.ownership_instance_id===i.target_instance&&rows.get(s.sessionId)?.ownership_epoch===(BigInt(s.epoch)+1n).toString()));
 const phaseAfter=['ownership_transferred','target_started','verified'].includes(i.phase);
 return {state:before&&!phaseAfter?'not-transferred':after&&phaseAfter?'transferred':'inconsistent',phase:i.phase,manualRecovery:i.manual_recovery_required,completed:Boolean(i.completed_at),sessionCount:ids.length};
}

// Called exactly once, immediately before launching the replacement runtime,
// while the host fence is still verified and the target runtime is stopped.
// No live lease is granted during transfer. Existing dispatch eligibility
// must additionally require connected status and an authenticated instance.
export async function authorizeTargetRecovery(c:PoolClient,incidentId:string,host:string,targetWorker:string){
 const q=await c.query<Incident>('SELECT * FROM relaywa_failover_incidents WHERE id=$1 AND host_key=$2 FOR UPDATE',[incidentId,host]);
 const i=q.rows[0];check(i&&i.phase==='ownership_transferred'&&!i.completed_at&&!i.manual_recovery_required,'Incident not eligible for recovery');
 const instances=await c.query<{id:string;worker_id:string;revoked_at:unknown}>('SELECT id::text,worker_id,revoked_at FROM relaywa_runtime_instances WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[[i.source_instance,i.target_instance]]);
 const source=instances.rows.find(r=>r.id===i.source_instance),target=instances.rows.find(r=>r.id===i.target_instance);
 check(source?.revoked_at&&target&&!target.revoked_at&&target.worker_id===targetWorker,'Recovery identity mismatch');
 const r=await c.query<{id:string;organization_id:string;ownership_epoch:string;worker_id:string;status:string;worker_lease_expires_at:unknown}>('SELECT id::text,organization_id::text,ownership_epoch::text,worker_id,status,worker_lease_expires_at FROM whatsapp_sessions WHERE ownership_instance_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE',[i.target_instance]);
 const byId=new Map(r.rows.map(x=>[x.id,x]));
 check(r.rows.length===i.cohort.length&&r.rows.length>0&&i.cohort.every(s=>{
  const row=byId.get(s.sessionId);
  return row&&row.organization_id===s.organizationId&&row.ownership_epoch===(BigInt(s.epoch)+1n).toString()&&row.worker_id===targetWorker&&row.status==='reconnecting'&&row.worker_lease_expires_at===null;
 }),'Target recovery cohort changed or already authorized');
 const updated=await c.query("UPDATE whatsapp_sessions SET worker_lease_expires_at=now()+interval '45 seconds',updated_at=now() WHERE ownership_instance_id=$1 AND deleted_at IS NULL AND worker_lease_expires_at IS NULL",[i.target_instance]);
 check(updated.rowCount===i.cohort.length,'Recovery lease grant failed');
 return {count:i.cohort.length,leaseMs:45000};
}
