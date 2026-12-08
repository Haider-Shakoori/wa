import type {PoolClient} from 'pg';
// Privileged offline enrollment only. No customer or worker HTTP endpoint.
// A trusted host coordinator must verify the process is stopped and fenced.
export async function enrollFencedInstance(c:PoolClient,input:{instanceId:string;workerId:string;tokenSha256:string}){
 if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.instanceId)||!/^[a-zA-Z0-9._:-]{1,120}$/.test(input.workerId)||!/^[a-f0-9]{64}$/.test(input.tokenSha256))throw Error('Invalid runtime enrollment');
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('relaywa-enrollment:'||$1,0))",[input.workerId]);
 const active=await c.query('SELECT id FROM relaywa_runtime_instances WHERE worker_id=$1 AND revoked_at IS NULL FOR UPDATE',[input.workerId]);
 if(active.rowCount!==0)throw Error('Worker already has an active instance');
 const created=await c.query('INSERT INTO relaywa_runtime_instances(id,worker_id,token_sha256) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',[input.instanceId,input.workerId,input.tokenSha256]);
 if(created.rowCount!==1)throw Error('Runtime enrollment conflicts with existing identity');
 return {instanceId:input.instanceId};
}
