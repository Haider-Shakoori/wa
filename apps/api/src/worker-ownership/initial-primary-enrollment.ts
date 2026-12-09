// Privileged initial cutover only; caller holds verified physical fence,
// host lock, approved inventory, and a tested backup. No public endpoint.
import {randomUUID,randomBytes} from 'node:crypto';
import type {PoolClient} from 'pg';
type Member={sessionId:string;organizationId:string;epoch:string;engine:'baileys'|'chromium';status:'connected'|'logged_out'};
type Plan={approvalId:string;instanceId:string;workerId:string;fenceReference:string;backupReference:string;inventory:Member[]};
const check=(v:unknown,m:string)=>{if(!v)throw Error(m)};
const uuid=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const ref=(s:unknown)=>typeof s==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(s);
const validEpoch=(s:unknown):s is string=>typeof s==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(s)&&BigInt(s)<9223372036854775807n;
type Row={id:string;organization_id:string;ownership_epoch:string;ownership_instance_id:string|null;worker_id:string;status:string;engine:string};
export async function bindInitialPrimary(c:PoolClient,p:Plan){
 check(uuid(p.approvalId)&&uuid(p.instanceId)&&ref(p.workerId)&&p.workerId.length<=120&&ref(p.fenceReference)&&ref(p.backupReference),'Invalid primary enrollment evidence');
 check(Array.isArray(p.inventory)&&p.inventory.length>0&&p.inventory.length<=100&&p.inventory.some(s=>s.status==='connected'),'Invalid enrollment inventory');
 const members=new Map<string,Member>();
 for(const s of p.inventory){
  check(uuid(s.sessionId)&&ref(s.organizationId)&&validEpoch(s.epoch)&&['baileys','chromium'].includes(s.engine)&&['connected','logged_out'].includes(s.status)&&!members.has(s.sessionId),'Invalid or duplicate inventory member');
  members.set(s.sessionId,s);
 }
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-enrollment:'||$1,0))",[p.workerId]);
 const identity=await c.query('SELECT id FROM relaywa_runtime_instances WHERE id=$1 AND worker_id=$2 AND revoked_at IS NULL FOR UPDATE',[p.instanceId,p.workerId]);
 check(identity.rowCount===1,'Primary runtime identity not enrolled');
 const old=await c.query('SELECT id FROM relaywa_primary_enrollments WHERE instance_id=$1 OR approval_id=$2',[p.instanceId,p.approvalId]);
 check(old.rowCount===0,'Primary enrollment already recorded');
 // Lock all current assignments, including logged-out sessions. Do not
 // accept partial inventory, unknown statuses, or previously fenced rows.
 const rows=await c.query<Row>('SELECT id::text,organization_id::text,ownership_epoch::text,ownership_instance_id::text,worker_id,status,engine FROM whatsapp_sessions WHERE deleted_at IS NULL AND (worker_id=$1 OR ownership_instance_id=$2) ORDER BY id FOR UPDATE',[p.workerId,p.instanceId]);
 check(rows.rows.length===members.size&&rows.rows.every(row=>{
  const s=members.get(row.id);
  return s&&row.worker_id===p.workerId&&row.ownership_instance_id===null&&row.organization_id===s.organizationId&&row.ownership_epoch===s.epoch&&row.status===s.status&&row.engine===s.engine;
 }),'Approved enrollment inventory changed');
 const ids=[...members.keys()];
 const pending=await c.query("SELECT 1 FROM whatsapp_messages WHERE session_id::text=ANY($1::text[]) AND direction='outbound' AND status='queued' LIMIT 1",[ids]);
 const commands=await c.query("SELECT 1 FROM whatsapp_session_commands WHERE session_id::text=ANY($1::text[]) AND status IN ('queued','claimed') LIMIT 1",[ids]);
 check(pending.rowCount===0&&commands.rowCount===0,'Drain queued work before primary enrollment');
 // Historical outbound claims remain untouched; no automatic retry.
 const inactive=p.inventory.filter(s=>s.status==='logged_out');
 let quarantine:string|null=null;
 if(inactive.length){
  quarantine=randomUUID();
  // There is deliberately no matching bearer credential. Revocation also
  // prevents callback authentication even if the hash is discovered.
  await c.query('INSERT INTO relaywa_runtime_instances(id,worker_id,token_sha256,revoked_at) VALUES($1,$2,$3,clock_timestamp())',[quarantine,p.workerId,randomBytes(32).toString('hex')]);
 }
 const enrollment=randomUUID();
 const inventory=p.inventory.map(s=>({sessionId:s.sessionId,organizationId:s.organizationId,epoch:s.epoch,engine:s.engine,status:s.status}));
 await c.query("INSERT INTO relaywa_primary_enrollments(id,approval_id,worker_id,instance_id,quarantine_instance_id,fence_reference,backup_reference,inventory,phase) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'bound')",[enrollment,p.approvalId,p.workerId,p.instanceId,quarantine,p.fenceReference,p.backupReference,JSON.stringify(inventory)]);
 for(const s of inventory){
  const active=s.status==='connected';
  const changed=await c.query("UPDATE whatsapp_sessions SET worker_id=$2,ownership_instance_id=$3,ownership_epoch=ownership_epoch+1,worker_lease_expires_at=NULL,status=$4,updated_at=clock_timestamp() WHERE id::text=$1 AND ownership_instance_id IS NULL AND ownership_epoch=$5::bigint",[s.sessionId,active?p.workerId:null,active?p.instanceId:quarantine,active?'reconnecting':'logged_out',s.epoch]);
  check(changed.rowCount===1,'Enrollment ownership update failed');
  if(!active)await c.query("INSERT INTO relaywa_inactive_session_dispositions(session_id,organization_id,enrollment_id,prior_worker_id,prior_epoch,quarantine_instance_id,reason) VALUES($1,$2,$3,$4,$5,$6,'logged_out_at_enrollment')",[s.sessionId,s.organizationId,enrollment,p.workerId,s.epoch,quarantine]);
 }
 return {enrollmentId:enrollment,active:inventory.length-inactive.length,inactive:inactive.length};
}
// Only the stopped, enrolled replacement may receive these initial leases.
// The authenticated runtime must still restore its session before dispatch.
export async function authorizeInitialPrimaryRecovery(c:PoolClient,enrollmentId:string){
 const q=await c.query<{instance_id:string;worker_id:string;phase:string;inventory:Member[]}>('SELECT instance_id::text,worker_id,phase,inventory FROM relaywa_primary_enrollments WHERE id=$1 FOR UPDATE',[enrollmentId]);
 const e=q.rows[0];check(e&&e.phase==='bound','Initial recovery already authorized or unavailable');
 const instance=await c.query('SELECT id FROM relaywa_runtime_instances WHERE id=$1 AND worker_id=$2 AND revoked_at IS NULL FOR UPDATE',[e.instance_id,e.worker_id]);
 check(instance.rowCount===1,'Initial recovery identity revoked');
 const expected=e.inventory.filter(s=>s.status==='connected');
 const rows=await c.query<Row&{worker_lease_expires_at:unknown}>('SELECT id::text,organization_id::text,ownership_epoch::text,worker_id,status,engine,worker_lease_expires_at FROM whatsapp_sessions WHERE ownership_instance_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE',[e.instance_id]);
 const byId=new Map(rows.rows.map(s=>[s.id,s]));
 check(rows.rows.length===expected.length&&expected.length>0&&expected.every(s=>{
  const r=byId.get(s.sessionId);return r&&r.organization_id===s.organizationId&&r.worker_id===e.worker_id&&r.engine===s.engine&&r.status==='reconnecting'&&r.ownership_epoch===(BigInt(s.epoch)+1n).toString()&&r.worker_lease_expires_at===null;
 }),'Initial recovery cohort changed');
 const updated=await c.query("UPDATE whatsapp_sessions SET worker_lease_expires_at=clock_timestamp()+interval '45 seconds',updated_at=clock_timestamp() WHERE ownership_instance_id=$1 AND deleted_at IS NULL AND worker_lease_expires_at IS NULL",[e.instance_id]);
 check(updated.rowCount===expected.length,'Initial recovery lease grant failed');
 await c.query("UPDATE relaywa_primary_enrollments SET phase='recovery_authorized',recovery_authorized_at=clock_timestamp() WHERE id=$1",[enrollmentId]);
 return {count:expected.length,leaseMs:45000};
}
