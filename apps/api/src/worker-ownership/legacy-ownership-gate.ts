import { ForbiddenException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { DatabaseService } from '../database/database.service';

const scopedClients=new WeakSet<object>();
// Internal capability: never accepted as a request field. The fenced callback
// calls this only after instance authentication and locking the exact session.
export function transactionScopedDatabase(client:PoolClient):DatabaseService{
 const db={
  query:(sql:string,params:unknown[]=[])=>client.query(sql,params),
  transaction:<T>(fn:(c:PoolClient)=>Promise<T>)=>fn(client)
 } as unknown as DatabaseService;
 scopedClients.add(db);
 return db;
}
export function isTransactionScoped(db:DatabaseService){return scopedClients.has(db)}
type Kind='session'|'message'|'command';
// Keep the session locked until the legacy controller completes. The new
// coordinator must acquire the same lock before assigning a fenced identity.
export async function withLegacyOwnership<T>(db:DatabaseService,kind:Kind,id:string,worker:string,
 work:(scoped:DatabaseService)=>Promise<T>):Promise<T>{
 return db.transaction(async client=>{
  let sessionId=id,organizationId:string|undefined;
  if(kind!=='session'){
   const table=kind==='message'?'whatsapp_messages':'whatsapp_session_commands';
   const r=await client.query(`SELECT session_id::text,organization_id::text FROM ${table} WHERE id::text=$1`,[id]);
   if(!r.rows[0])throw new ForbiddenException('Work ownership rejected');
   sessionId=r.rows[0].session_id;organizationId=r.rows[0].organization_id;
  }
  const r=await client.query(`SELECT id FROM whatsapp_sessions
   WHERE id::text=$1 AND worker_id=$2 AND deleted_at IS NULL
   AND ownership_instance_id IS NULL
   AND ($3::text IS NULL OR organization_id::text=$3)
   FOR UPDATE`,[sessionId,worker,organizationId??null]);
  if(r.rowCount!==1)throw new ForbiddenException('Legacy session ownership rejected');
  return work(transactionScopedDatabase(client));
 });
}
