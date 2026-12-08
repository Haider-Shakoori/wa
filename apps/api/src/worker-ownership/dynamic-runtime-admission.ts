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
type Session={id:string;organization_id:string;status:string;engine:string;worker_id:string|null;ownership_instance_id:string|null;ownership_epoch:string};
// Called inside the tenant-authorized connect transaction. The caller must
// already have checked active subscription. No external API accepts an
// instance ID from a tenant. Never resurrect an expired runtime lease.
export async function assignDynamicConnect(c:PoolClient,organizationId:string,sessionId:string){
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-dynamic-admission',0))");
 const a=await c.query<{id:string;worker_id:string}>("SELECT i.id::text,i.worker_id FROM relaywa_runtime_admission a JOIN relaywa_runtime_instances i ON i.id=a.instance_id WHERE a.id='global' AND a.accepting AND i.revoked_at IS NULL FOR SHARE OF i");
 const instance=a.rows[0];
 check(instance,'Session admission is closed');
 const rows=await c.query<Session>('SELECT id::text,organization_id::text,status,engine,worker_id,ownership_instance_id::text,ownership_epoch::text FROM whatsapp_sessions WHERE id::text=$1 AND organization_id::text=$2 AND deleted_at IS NULL FOR UPDATE',[sessionId,organizationId]);
 const s=rows.rows[0];check(s,'Session not found');
 if(s.ownership_instance_id===instance.id&&s.worker_id===instance.worker_id)return {assigned:false};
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
