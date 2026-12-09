import type { PoolClient } from 'pg';

// Staged runtime adapter. The caller MUST authenticate a registered runtime
// instance and own the entire DB transaction. Never derive a grant from a
// callback's current DB owner: it must be captured at acquisition time.
export type OwnershipGrant={sessionId:string;organizationId:string;workerId:string;epoch:string};
type WorkKind='message'|'command';
type WorkClaim=OwnershipGrant&{id:string;attempt:string};
const decimal=(s:unknown)=>typeof s==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(s)&&BigInt(s)<=9223372036854775807n;
const valid=(g:OwnershipGrant)=>g&&typeof g.sessionId==='string'&&g.sessionId.length>0&&typeof g.organizationId==='string'&&g.organizationId.length>0&&typeof g.workerId==='string'&&/^[a-zA-Z0-9._:-]{1,120}$/.test(g.workerId)&&decimal(g.epoch);
const workTables={message:'whatsapp_messages',command:'whatsapp_session_commands'} as const;
function table(kind:WorkKind){if(kind!=='message'&&kind!=='command')throw new Error('Unsupported work kind');return workTables[kind]}

// Session lock is held until COMMIT. Transfers must also lock the session
// first. Expired leases never authorize a different worker to take ownership.
export async function lockRuntimeOwnership(c:PoolClient,g:OwnershipGrant,requireLiveLease=true):Promise<boolean>{
 if(!valid(g))return false;
 const r=await c.query(`SELECT id FROM whatsapp_sessions
 WHERE id::text=$1 AND organization_id::text=$2 AND worker_id=$3
 AND ownership_epoch=$4::bigint AND deleted_at IS NULL
 FOR UPDATE`,[g.sessionId,g.organizationId,g.workerId,g.epoch]);
 if(r.rowCount!==1)return false;
 if(!requireLiveLease)return true;
 // Evaluate wall clock only after the lock has been acquired. A transaction
 // timestamp or an expression evaluated before waiting for a lock is stale.
 const lease=await c.query('SELECT 1 FROM whatsapp_sessions WHERE id::text=$1 AND worker_lease_expires_at>clock_timestamp()',[g.sessionId]);
 return lease.rowCount===1;
}
export async function renewOwnedSession(c:PoolClient,g:OwnershipGrant,leaseMs:number){
 if(!Number.isSafeInteger(leaseMs)||leaseMs<1000||leaseMs>45000)return false;
 if(!await lockRuntimeOwnership(c,g))return false;
 const r=await c.query(`UPDATE whatsapp_sessions SET worker_lease_expires_at=clock_timestamp()+($5::int*interval '1 millisecond'),
 last_heartbeat_at=clock_timestamp(),updated_at=clock_timestamp()
 WHERE id::text=$1 AND organization_id::text=$2 AND worker_id=$3 AND ownership_epoch=$4::bigint AND worker_lease_expires_at>clock_timestamp()`,[g.sessionId,g.organizationId,g.workerId,g.epoch,leaseMs]);
 return r.rowCount===1;
}
// The caller supplies the existing authorized queue transition (including
// subscription, scheduling, payload and rate-limit checks). Lock the session
// BEFORE the work row; require a genuinely queued row before invoking it.
// The whole function must run in one transaction. Throwing rolls it back.
export async function claimWithOwnership(c:PoolClient,kind:WorkKind,g:WorkClaim,
 claim:()=>Promise<boolean>){
 const t=table(kind);
 if(!decimal(g.attempt)||g.attempt==='0'||!await lockRuntimeOwnership(c,g))return false;
 const prior=await c.query(`SELECT id FROM ${t}
 WHERE id::text=$1 AND session_id::text=$2 AND organization_id::text=$3
 AND status='queued' AND attempts=$4::bigint-1 FOR UPDATE`,
 [g.id,g.sessionId,g.organizationId,g.attempt]);
 if(prior.rowCount!==1)return false;
 if(!await claim())return false;
 const r=await c.query(`UPDATE ${t} SET claim_ownership_epoch=$5::bigint
 WHERE id::text=$1 AND session_id::text=$2 AND organization_id::text=$3
 AND worker_id=$4 AND status='claimed' AND attempts=$6::bigint`,
 [g.id,g.sessionId,g.organizationId,g.workerId,g.epoch,g.attempt]);
 if(r.rowCount!==1)throw new Error('Claim transition did not match ownership');
 return true;
}
// Do not stamp historical claims during migration. Only claims created in a
// transaction with a verified grant may enter this completion path.
export async function lockOwnedClaim(c:PoolClient,kind:WorkKind,g:WorkClaim){
 const t=table(kind);
 if(!decimal(g.attempt)||g.attempt==='0'||!await lockRuntimeOwnership(c,g))return false;
 const r=await c.query(`SELECT id FROM ${t} WHERE id::text=$1 AND session_id::text=$2
 AND organization_id::text=$3 AND worker_id=$4 AND claim_ownership_epoch=$5::bigint
 AND attempts=$6::bigint AND status='claimed' FOR UPDATE`,
 [g.id,g.sessionId,g.organizationId,g.workerId,g.epoch,g.attempt]);
 return r.rowCount===1;
}
export async function completeOwnedCommand(c:PoolClient,g:WorkClaim,error?:string){
 if(!await lockOwnedClaim(c,'command',g))return false;
 const r=await c.query(`UPDATE whatsapp_session_commands SET status=$2,completed_at=now(),last_error=$3
 WHERE id::text=$1`,[g.id,error===undefined?'completed':'failed',error===undefined?null:error.slice(0,2000)]);
 return r.rowCount===1;
}
export async function completeOwnedMessage(c:PoolClient,g:WorkClaim,result:{kind:'sent';providerId:string}|{kind:'failed';error:string}){
 if(result.kind==='sent'&&(!result.providerId||result.providerId.length>500))return false;
 if(!await lockOwnedClaim(c,'message',g))return false;
 // A known provider ID is not proof of recipient delivery. Never let a
 // failure overwrite recorded send evidence.
 const r=result.kind==='sent'?await c.query(`UPDATE whatsapp_messages SET status='sent',provider_message_id=$2,
 sent_at=now(),last_error=NULL,bull_job_id=NULL,retry_pending=false,updated_at=now()
 WHERE id::text=$1 AND provider_message_id IS NULL AND sent_at IS NULL`,[g.id,result.providerId]):
 await c.query(`UPDATE whatsapp_messages SET status='failed',last_error=$2,failed_at=now(),
 bull_job_id=NULL,retry_pending=false,updated_at=now()
 WHERE id::text=$1 AND provider_message_id IS NULL AND sent_at IS NULL`,[g.id,result.error.slice(0,2000)]);
 return r.rowCount===1;
}

// Only a trusted runtime's proven pre-send failure may call this. Preserve
// the original attempt and deadline; never requeue a claimed historical row.
export async function retryOwnedMessage(c:PoolClient,g:WorkClaim){
 const attempt=Number(g.attempt);
 if(!decimal(g.attempt)||!Number.isInteger(attempt)||attempt<1||attempt>3||!await lockRuntimeOwnership(c,g))return {ownershipAccepted:false,scheduled:false};
 const r=await c.query(`SELECT status,retry_pending FROM whatsapp_messages
 WHERE id::text=$1 AND session_id::text=$2 AND organization_id::text=$3
 AND worker_id=$4 AND claim_ownership_epoch=$5::bigint AND attempts=$6::bigint FOR UPDATE`,
 [g.id,g.sessionId,g.organizationId,g.workerId,g.epoch,g.attempt]);
 if(!r.rows[0])return {ownershipAccepted:false,scheduled:false};
 if(r.rows[0].status==='queued'&&r.rows[0].retry_pending===true)return {ownershipAccepted:true,scheduled:true};
 const delay=[15,30,60][attempt-1];
 const updated=await c.query(`UPDATE whatsapp_messages SET status='queued',retry_pending=true,
 next_attempt_at=now()+($2::int*interval '1 second'),claimed_at=NULL,
 last_error='Session unavailable before send; retry scheduled',updated_at=now()
 WHERE id::text=$1 AND status='claimed' AND direction='outbound' AND message_type='text'
 AND attempts<max_attempts AND max_attempts<=4 AND provider_message_id IS NULL AND sent_at IS NULL
 AND retry_expires_at>now()+($2::int*interval '1 second')`,[g.id,delay]);
 return {ownershipAccepted:true,scheduled:updated.rowCount===1};
}
