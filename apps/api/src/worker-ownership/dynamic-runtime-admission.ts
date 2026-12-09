import type {PoolClient} from 'pg';
const check=(v:unknown,m:string)=>{if(!v)throw Error(m)};
const uuid=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
// Host-only operations. Open admission only after the physical and routing
// verification gates have passed. Close it before draining or transferring.
export async function setRuntimeAdmission(c:PoolClient,instanceId:string,accepting:boolean){
 check(uuid(instanceId)&&typeof accepting==='boolean','Invalid admission request');
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
 const r=await c.query('SELECT id FROM relaywa_runtime_instances WHERE id=$1 AND revoked_at IS NULL FOR UPDATE',[instanceId]);
 check(r.rowCount===1,'Admission runtime unavailable');
 const current=await c.query<{instance_id:string;accepting:boolean}>("SELECT instance_id::text,accepting FROM relaywa_runtime_admission WHERE id='global' FOR UPDATE");
 check(!current.rows[0]?.accepting||current.rows[0].instance_id===instanceId,'Close current admission before replacement');
 await c.query("INSERT INTO relaywa_runtime_admission(id,instance_id,accepting) VALUES('global',$1,$2) ON CONFLICT(id) DO UPDATE SET instance_id=excluded.instance_id,accepting=excluded.accepting,updated_at=clock_timestamp()",[instanceId,accepting]);
}
type Session={id:string;organization_id:string;status:string;engine:string;worker_id:string|null;ownership_instance_id:string|null;ownership_epoch:string;live_lease:boolean};
// Called inside the tenant-authorized connect transaction. The caller must
// already have checked active subscription. No external API accepts an
// instance ID from a tenant. Never resurrect an expired runtime lease.
export async function assignDynamicConnect(c:PoolClient,organizationId:string,sessionId:string){
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
 const a=await c.query<{id:string;worker_id:string}>("SELECT i.id::text,i.worker_id FROM relaywa_runtime_admission a JOIN relaywa_runtime_instances i ON i.id=a.instance_id WHERE a.id='global' AND a.accepting AND i.revoked_at IS NULL FOR SHARE OF i");
 const instance=a.rows[0];
 check(instance,'Session admission is closed');
 const rows=await c.query<Session>('SELECT id::text,organization_id::text,status,engine,worker_id,ownership_instance_id::text,ownership_epoch::text,COALESCE(worker_lease_expires_at>clock_timestamp(),false) AS live_lease FROM whatsapp_sessions WHERE id::text=$1 AND organization_id::text=$2 AND deleted_at IS NULL FOR UPDATE',[sessionId,organizationId]);
 const s=rows.rows[0];check(s,'Session not found');
 if(s.ownership_instance_id===instance.id&&s.worker_id===instance.worker_id){check(s.live_lease,'Runtime recovery required');return {assigned:false};}
 const fresh=s.status==='pending'&&s.worker_id===null&&s.ownership_instance_id===null;
 const quarantined=s.status==='logged_out'&&s.worker_id===null&&s.ownership_instance_id!==null;
 check(fresh||quarantined,'Session is not eligible for dynamic assignment');
 check(['baileys','chromium'].includes(s.engine)&&/^(0|[1-9][0-9]{0,18})$/.test(s.ownership_epoch)&&BigInt(s.ownership_epoch)<9223372036854775807n,'Invalid assignment generation or engine');
 if(quarantined){
  const q=await c.query('SELECT d.session_id FROM relaywa_inactive_session_dispositions d JOIN relaywa_runtime_instances i ON i.id=d.quarantine_instance_id WHERE d.session_id=$1 AND d.organization_id=$2 AND d.quarantine_instance_id=$3 AND i.revoked_at IS NOT NULL',[sessionId,organizationId,s.ownership_instance_id]);
  check(q.rowCount===1,'Inactive disposition not verified');
 }
 const activeWork=await c.query("SELECT 1 FROM whatsapp_session_commands WHERE session_id::text=$1 AND status IN ('queued','claimed') LIMIT 1",[sessionId]);
 const pending=await c.query("SELECT 1 FROM whatsapp_messages WHERE session_id::text=$1 AND direction='outbound' AND status='queued' LIMIT 1",[sessionId]);
 check(activeWork.rowCount===0&&pending.rowCount===0,'Existing work requires reconciliation');
 const capacity=await c.query<{total:number;chromium:number}>("SELECT count(*)::int total,count(*) FILTER(WHERE engine='chromium')::int chromium FROM whatsapp_sessions WHERE ownership_instance_id=$1 AND deleted_at IS NULL",[instance.id]);
 check(capacity.rows[0].total<100&&(s.engine!=='chromium'||capacity.rows[0].chromium<6),'Runtime capacity reached');
 const epoch=(BigInt(s.ownership_epoch)+1n).toString();
 const updated=await c.query("UPDATE whatsapp_sessions SET worker_id=$3,ownership_instance_id=$4,ownership_epoch=$5::bigint,worker_lease_expires_at=clock_timestamp()+interval '45 seconds',status='connecting',updated_at=clock_timestamp() WHERE id::text=$1 AND organization_id::text=$2 AND ownership_epoch=$6::bigint",[sessionId,organizationId,instance.worker_id,instance.id,epoch,s.ownership_epoch]);
 check(updated.rowCount===1,'Dynamic assignment changed');
 await c.query('INSERT INTO relaywa_dynamic_assignments(session_id,organization_id,instance_id,ownership_epoch,engine,assignment_kind) VALUES($1,$2,$3,$4,$5,$6)',[sessionId,organizationId,instance.id,epoch,s.engine,fresh?'new':'reconnect']);
 return {assigned:true};
}
// List only current, live assignments of the authenticated instance.
// No lease extension, cross-worker lookup, or automatic recovery.
export async function listDynamicAssignments(c:PoolClient,instanceId:string,workerId:string){
 const r=await c.query("SELECT s.id::text,s.organization_id::text,s.worker_id,s.ownership_instance_id::text,s.ownership_epoch::text,s.engine,s.status FROM relaywa_dynamic_assignments d JOIN whatsapp_sessions s ON s.id::text=d.session_id AND s.organization_id::text=d.organization_id AND s.ownership_epoch=d.ownership_epoch AND s.ownership_instance_id=d.instance_id WHERE d.instance_id=$1 AND s.worker_id=$2 AND s.deleted_at IS NULL AND s.worker_lease_expires_at>clock_timestamp() ORDER BY d.created_at,s.id LIMIT 100",[instanceId,workerId]);
 return r.rows;
}

// The caller is the tenant-authorized lifecycle API, not a worker callback.
export async function requestDynamicLifecycle(c:PoolClient,organizationId:string,sessionId:string,action:'connect'|'restart'|'logout',commandId:string){
 check(['connect','restart','logout'].includes(action)&&uuid(commandId),'Invalid lifecycle command');
 if(action==='connect')await assignDynamicConnect(c,organizationId,sessionId);
 else{
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
  const a=await c.query<{id:string;worker_id:string}>("SELECT i.id::text,i.worker_id FROM relaywa_runtime_admission a JOIN relaywa_runtime_instances i ON i.id=a.instance_id WHERE a.id='global' AND a.accepting AND i.revoked_at IS NULL FOR SHARE OF i");
  check(a.rows[0],'Session admission is closed');
  const session=await c.query("SELECT id FROM whatsapp_sessions WHERE id::text=$1 AND organization_id::text=$2 AND ownership_instance_id=$3 AND worker_id=$4 AND deleted_at IS NULL AND worker_lease_expires_at>clock_timestamp() FOR UPDATE",[sessionId,organizationId,a.rows[0].id,a.rows[0].worker_id]);
  check(session.rowCount===1,'Runtime recovery required');
 }
 const pending=await c.query("SELECT 1 FROM whatsapp_session_commands WHERE session_id::text=$1 AND organization_id::text=$2 AND status IN ('queued','claimed') LIMIT 1",[sessionId,organizationId]);
 check(pending.rowCount===0,'Lifecycle operation already pending');
 await c.query("INSERT INTO whatsapp_session_commands(id,organization_id,session_id,command,status) VALUES($1,$2,$3,$4,'queued')",[commandId,organizationId,sessionId,action]);
}

// Revalidate the entire observed cohort while the admission lock is held.
// The caller records the incident in this same transaction, before touching
// auth state. If a session was admitted after observation, stop before moves.
type HandoffMember={sessionId:string;organizationId:string;workerId:string;instanceId:string;epoch:string;engine:string};
type HandoffPlan={sourceInstance:string;targetInstance:string;sourceWorker:string;targetWorker:string;sessions:readonly HandoffMember[]};
export async function closeAdmissionForHandoff(c:PoolClient,p:HandoffPlan){
 await setRuntimeAdmission(c,p.sourceInstance,false);
 const r=await c.query<{id:string;organization_id:string;worker_id:string;ownership_instance_id:string;ownership_epoch:string;engine:string;status:string}>(
  'SELECT id::text,organization_id::text,worker_id,ownership_instance_id::text,ownership_epoch::text,engine,status FROM whatsapp_sessions WHERE deleted_at IS NULL AND (ownership_instance_id=ANY($1::uuid[]) OR worker_id=ANY($2::text[])) ORDER BY id FOR UPDATE',
  [[p.sourceInstance,p.targetInstance],[p.sourceWorker,p.targetWorker]]);
 const expected=new Map(p.sessions.map(s=>[s.sessionId,s]));
 check(r.rows.length===expected.size&&expected.size===p.sessions.length&&expected.size>0&&r.rows.every(row=>{
  const s=expected.get(row.id);
  return s&&s.workerId===p.sourceWorker&&s.instanceId===p.sourceInstance&&row.organization_id===s.organizationId&&row.worker_id===s.workerId&&row.ownership_instance_id===s.instanceId&&row.ownership_epoch===s.epoch&&row.engine===s.engine&&['connected','connecting','reconnecting','disconnected'].includes(row.status);
 }),'Source or target inventory changed before handoff');
}
// Called in the same transaction as verified incident completion. The
// database independently checks the full target cohort, live leases and
// source revocation; host proof of actual socket recovery is still required.
export async function openAdmissionAfterHandoff(c:PoolClient,incidentId:string,instanceId:string){
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
 const q=await c.query<{source_instance:string;target_instance:string;cohort:HandoffMember[];phase:string;manual_recovery_required:boolean;completed_at:unknown}>(
  'SELECT source_instance::text,target_instance::text,cohort,phase,manual_recovery_required,completed_at FROM relaywa_failover_incidents WHERE id=$1 FOR UPDATE',[incidentId]);
 const i=q.rows[0];
 check(i&&i.target_instance===instanceId&&i.phase==='verified'&&i.completed_at&&!i.manual_recovery_required,'Incident is not verified and completed');
 const identities=await c.query<{id:string;worker_id:string;revoked_at:unknown}>('SELECT id::text,worker_id,revoked_at FROM relaywa_runtime_instances WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[[i.source_instance,instanceId]]);
 const source=identities.rows.find(r=>r.id===i.source_instance),target=identities.rows.find(r=>r.id===instanceId);
 check(source?.revoked_at&&target&&!target.revoked_at,'Admission runtime identity mismatch');
 const r=await c.query<{id:string;organization_id:string;worker_id:string;ownership_epoch:string;engine:string;status:string;live:boolean}>('SELECT id::text,organization_id::text,worker_id,ownership_epoch::text,engine,status,COALESCE(worker_lease_expires_at>clock_timestamp(),false) AS live FROM whatsapp_sessions WHERE ownership_instance_id=$1 AND deleted_at IS NULL ORDER BY id FOR UPDATE',[instanceId]);
 const members=new Map(i.cohort.map(s=>[s.sessionId,s]));
 check(members.size>0&&r.rows.length===members.size&&r.rows.every(row=>{
  const s=members.get(row.id);
  return s&&row.organization_id===s.organizationId&&row.worker_id===target!.worker_id&&row.ownership_epoch===(BigInt(s.epoch)+1n).toString()&&row.engine===s.engine&&row.status==='connected'&&row.live;
 }),'Target recovery cohort is not connected with live leases');
 await setRuntimeAdmission(c,instanceId,true);
}
