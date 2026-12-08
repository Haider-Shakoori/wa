// Staged journal primitives; caller owns a transaction, holds host lock,
// and supplies trusted physical evidence. No production driver or HTTP API.
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
const phases=['planned','fenced','backup_verified','auth_ready','ownership_transferred','target_started','verified'] as const;
type Phase=typeof phases[number];
type Member={sessionId:string;organizationId:string;workerId:string;instanceId:string;epoch:string;engine:'baileys'|'chromium'};
type Plan={sourceWorker:string;targetWorker:string;sourceInstance:string;targetInstance:string;sessions:Member[]};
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
 const incident=randomUUID();
 await c.query("INSERT INTO relaywa_failover_incidents(id,host_key,source_instance,target_instance,phase,cohort) VALUES($1,$2,$3,$4,'planned',$5::jsonb)",[incident,host,p.sourceInstance,p.targetInstance,JSON.stringify(cohort)]);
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
 if(next==='backup_verified'){check(id(evidence.reference),'Backup evidence missing');safe={reference:evidence.reference}}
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
