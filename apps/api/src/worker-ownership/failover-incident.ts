// Staged journal primitives; caller owns a transaction, holds host lock,
// and supplies trusted physical evidence. No production driver or HTTP API.
import {randomUUID,createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
const phases=['planned','fenced','backup_verified','auth_ready','ownership_transferred','target_started','verified'] as const;
type Phase=typeof phases[number];
type Member={sessionId:string;organizationId:string;workerId:string;instanceId:string;epoch:string;engine:'baileys'|'chromium'};
type Plan={mode?:'failback';approvalId?:string;priorIncidentId?:string;sourceWorker:string;targetWorker:string;sourceInstance:string;targetInstance:string;sessions:Member[]};
const id=(s:unknown):s is string=>typeof s==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(s);
const uuid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const check=(v:unknown,m:string)=>{if(!v)throw Error(m)};
type Incident={phase:Phase;cohort:Member[];manual_recovery_required:boolean;completed_at:string|null};
async function lock(c:PoolClient,incident:string):Promise<Incident>{
 const r=await c.query<Incident>('SELECT phase,cohort,manual_recovery_required,completed_at FROM relaywa_failover_incidents WHERE id=$1 FOR UPDATE',[incident]);
 const row=r.rows[0];check(row&&!row.completed_at&&!row.manual_recovery_required,'Incident not eligible for automatic progression');return row;
}
export async function beginFailoverIncident(c:PoolClient,host:string,p:Plan){
 check(id(host)&&host.length<=120&&id(p.sourceWorker)&&id(p.targetWorker)&&p.sourceWorker!==p.targetWorker&&uuid(p.sourceInstance)&&uuid(p.targetInstance)&&p.sourceInstance!==p.targetInstance,'Invalid incident identity');
 check(Array.isArray(p.sessions)&&p.sessions.length>0&&p.sessions.length<=1000,'Invalid cohort');
 const seen=new Set<string>();
 const cohort=p.sessions.map(s=>{
  check(uuid(s.sessionId)&&id(s.organizationId)&&s.workerId===p.sourceWorker&&s.instanceId===p.sourceInstance&&/^(0|[1-9][0-9]{0,18})$/.test(s.epoch)&&BigInt(s.epoch)<9223372036854775807n&&['baileys','chromium'].includes(s.engine)&&!seen.has(s.sessionId),'Invalid cohort member');
  seen.add(s.sessionId);return {sessionId:s.sessionId,organizationId:s.organizationId,workerId:s.workerId,instanceId:s.instanceId,epoch:s.epoch,engine:s.engine};
 });
 // Serialize cooldown check with incident creation even across connections.
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-failover:'||$1,0))",[host]);
 const blocked=await c.query('SELECT id FROM relaywa_failover_incidents WHERE host_key=$1 AND (completed_at IS NULL OR cooldown_until>now()) LIMIT 1',[host]);
 check(blocked.rowCount===0,'Host incident or cooldown already active');
 if(p.mode==='failback'){
  check(uuid(p.approvalId)&&uuid(p.priorIncidentId),'Valid supervised failback approval required');
  const prior=await c.query<{source_instance:string;target_instance:string;cohort:Member[]}>("SELECT source_instance::text,target_instance::text,cohort FROM relaywa_failover_incidents WHERE id=$1 AND host_key=$2 AND phase='verified' AND completed_at IS NOT NULL AND cooldown_until<=now() AND NOT manual_recovery_required FOR SHARE",[p.priorIncidentId,host]);
  const old=prior.rows[0];
  check(old&&old.target_instance===p.sourceInstance&&old.source_instance!==p.targetInstance,'Prior incident or fresh target identity mismatch');
  const previous=new Map(old.cohort.map(s=>[s.sessionId,s]));
  check(previous.size===cohort.length&&cohort.every(s=>{
   const former=previous.get(s.sessionId);
   return former&&former.organizationId===s.organizationId&&former.engine===s.engine&&former.workerId===p.targetWorker&&(BigInt(former.epoch)+1n).toString()===s.epoch;
  }),'Failback cohort changed; manual reconciliation required');
  const identities=await c.query<{id:string;worker_id:string;revoked_at:unknown}>('SELECT id::text,worker_id,revoked_at FROM relaywa_runtime_instances WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[[old.source_instance,p.sourceInstance,p.targetInstance]]);
  const original=identities.rows.find(x=>x.id===old.source_instance),source=identities.rows.find(x=>x.id===p.sourceInstance),target=identities.rows.find(x=>x.id===p.targetInstance);
  check(original?.revoked_at&&original.worker_id===p.targetWorker&&source&&!source.revoked_at&&source.worker_id===p.sourceWorker&&target&&!target.revoked_at&&target.worker_id===p.targetWorker,'Failback runtime identity mismatch');
 }else check(p.mode===undefined&&p.approvalId===undefined&&p.priorIncidentId===undefined,'Unexpected failback approval');
 const incident=randomUUID();
 await c.query("INSERT INTO relaywa_failover_incidents(id,host_key,source_instance,target_instance,phase,cohort,operation_kind,approval_id,prior_incident_id) VALUES($1,$2,$3,$4,'planned',$5::jsonb,$6,$7,$8)",[incident,host,p.sourceInstance,p.targetInstance,JSON.stringify(cohort),p.mode==='failback'?'failback':'failover',p.approvalId??null,p.priorIncidentId??null]);
 await c.query("INSERT INTO relaywa_failover_phase_events(incident_id,phase) VALUES($1,'planned')",[incident]);
 return incident;
}
export async function recordFailoverAuthMove(c:PoolClient,incident:string,sessionId:string,reference:string){
 const r=await lock(c,incident);
 check(r.phase==='backup_verified'&&r.cohort.some(s=>s.sessionId===sessionId)&&id(reference),'Invalid auth move');
 const inserted=await c.query('INSERT INTO relaywa_failover_auth_moves(incident_id,session_id,auth_reference) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING session_id',[incident,sessionId,reference]);
 check(inserted.rowCount===1,'Auth move already recorded; supervised inspection required');
}
export async function recordFailoverPhase(c:PoolClient,incident:string,previous:Phase,next:Phase,evidence:Record<string,unknown>){
 const r=await lock(c,incident);
 check(r.phase===previous&&phases.indexOf(previous)>=0&&phases.indexOf(next)===phases.indexOf(previous)+1,'Invalid phase transition');
 check(next!=='ownership_transferred','Ownership transfer requires atomic database transition');
 let safe:Record<string,unknown>={};
 if(next==='fenced'){check(evidence.verified===true,'Fence evidence missing');safe={verified:true}}
 if(next==='backup_verified'){
  const records=await c.query<{session_id:string;backup_id:string;archive_sha256:string}>('SELECT session_id,backup_id::text,archive_sha256 FROM relaywa_failover_backup_records WHERE incident_id=$1 ORDER BY session_id',[incident]);
  check(records.rows.length===r.cohort.length&&r.cohort.every(s=>records.rows.some(b=>b.session_id===s.sessionId)),'Backup cohort incomplete');
  const ref='cohort:'+createHash('sha256').update(JSON.stringify(records.rows.map(b=>[b.session_id,'encrypted:'+b.backup_id+':'+b.archive_sha256]))).digest('hex');
  check(evidence.reference===ref,'Backup cohort reference mismatch');safe={reference:ref};
 }
 if(next==='auth_ready'){
  const moves=await c.query('SELECT count(*)::int AS n FROM relaywa_failover_auth_moves WHERE incident_id=$1',[incident]);
  check(moves.rows[0].n===r.cohort.length,'Auth cohort incomplete');
 }
 if(['auth_ready','ownership_transferred','verified'].includes(next)){check(evidence.count===r.cohort.length,'Cohort count mismatch');safe={count:evidence.count}}
 await c.query('UPDATE relaywa_failover_incidents SET phase=$2,updated_at=now() WHERE id=$1',[incident,next]);
 await c.query('INSERT INTO relaywa_failover_phase_events(incident_id,phase,evidence) VALUES($1,$2,$3::jsonb)',[incident,next,JSON.stringify(safe)]);
}
export async function finishFailoverIncident(c:PoolClient,incident:string){
 const r=await lock(c,incident);check(r.phase==='verified','Target not verified');
 await c.query("UPDATE relaywa_failover_incidents SET completed_at=now(),updated_at=now(),cooldown_until=now()+interval '10 minutes',manual_failback=true WHERE id=$1",[incident]);
}
export async function requireFailoverManualRecovery(c:PoolClient,incident:string){
 await c.query('UPDATE relaywa_failover_incidents SET manual_recovery_required=true,updated_at=now() WHERE id=$1 AND completed_at IS NULL',[incident]);
}

type BackupRecord={sessionId:string;backupId:string;archiveSha256:string;manifest:{sha256:string;files:number;entries:number;bytes:number};keyReference:string};
export async function recordFailoverBackup(c:PoolClient,incident:string,b:BackupRecord){
 const r=await lock(c,incident);
 const member=r.cohort.find(s=>s.sessionId===b.sessionId);
 const hash=(v:unknown)=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
 const m=b.manifest;
 check(r.phase==='fenced'&&member&&uuid(b.backupId)&&hash(b.archiveSha256)&&m&&hash(m.sha256)&&Number.isSafeInteger(m.files)&&m.files>0&&Number.isSafeInteger(m.entries)&&m.entries>=m.files&&m.entries<=100000&&Number.isSafeInteger(m.bytes)&&m.bytes>=0&&m.bytes<=2*1024**3&&id(b.keyReference),'Invalid backup recovery record');
 const inserted=await c.query('INSERT INTO relaywa_failover_backup_records(incident_id,session_id,organization_id,source_instance,source_epoch,engine,backup_id,archive_sha256,tree_sha256,file_count,entry_count,byte_count,key_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING backup_id',[incident,b.sessionId,member!.organizationId,member!.instanceId,member!.epoch,member!.engine,b.backupId,b.archiveSha256,m.sha256,m.files,m.entries,m.bytes,b.keyReference]);
 check(inserted.rowCount===1,'Backup record already exists; supervised inspection required');
}
// Host-only read operation. Not a customer API and never authorizes a restore.
export async function readFailoverBackupRecord(c:PoolClient,incident:string,sessionId:string){
 const r=await c.query('SELECT b.* FROM relaywa_failover_backup_records b WHERE b.incident_id=$1 AND b.session_id=$2',[incident,sessionId]);
 return r.rows[0]??null;
}
