import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { listDynamicAssignments } from './dynamic-runtime-admission';
import { handleFencedCallback } from './fenced-callback';

type Body=Record<string,unknown>;
type Tx=<T>(fn:(client:PoolClient)=>Promise<T>)=>Promise<T>;
type Delegate=(client:PoolClient,path:string,body:Body)=>Promise<Record<string,unknown>>;
const denied=()=>({ownershipAccepted:false} as const);

// No shared dispatch-secret fallback. Instance enrollment is an offline,
// privileged coordinator action, never exposed on this callback endpoint.
// Revocation and handoff must follow the same instance-before-session order.
export async function handleInstanceCallback(
 transaction:Tx,authorization:unknown,path:unknown,input:unknown,delegate:Delegate
):Promise<Record<string,unknown>>{
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))return denied();
 if(typeof path!=='string'||!input||typeof input!=='object'||Array.isArray(input))return denied();
 const body=input as Body;
 const discovery=path==='/sessions/dynamic-assignments';
 if(discovery&&process.env.FENCED_DYNAMIC_ADMISSION_ENABLED!=='true')return denied();
 if(!discovery&&(typeof body.sessionId!=='string'||!body.sessionId||typeof body.organizationId!=='string'||!body.organizationId))return denied();
 const hash=createHash('sha256').update(authorization.slice(7),'ascii').digest('hex');
 return transaction(async client=>{
   const identity=await client.query<{id:string;worker_id:string}>(`SELECT id::text,worker_id FROM relaywa_runtime_instances
      WHERE token_sha256=$1 AND revoked_at IS NULL FOR SHARE`,[hash]);
   const instance=identity.rows[0];
   if(!instance||body.workerId!==instance.worker_id)return denied();
   if(discovery){
    if(body.instanceId!==instance.id)return denied();
    return {ownershipAccepted:true,sessions:await listDynamicAssignments(client,instance.id,instance.worker_id)};
   }
   const session=await client.query(`SELECT id FROM whatsapp_sessions
      WHERE id::text=$1 AND organization_id::text=$2 AND worker_id=$3
      AND ownership_instance_id=$4::uuid AND deleted_at IS NULL FOR UPDATE`,
      [body.sessionId,body.organizationId,instance.worker_id,instance.id]);
   if(session.rowCount!==1)return denied();
   // Reuse the existing transaction. Never open a second connection after
   // authenticating and locking ownership.
   return handleFencedCallback(fn=>fn(client),{workerId:instance.worker_id},path,body,delegate);
 });
}
