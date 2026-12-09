import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import ts from 'typescript';
import pg from 'pg';
async function load(name){
 const source=await readFile(new URL('../src/worker-ownership/'+name+'.ts',import.meta.url),'utf8');
 return import('data:text/javascript;base64,'+Buffer.from(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText).toString('base64'));
}
const {bindInitialPrimary,authorizeInitialPrimaryRecovery}=await load('initial-primary-enrollment');
const {enrollFencedInstance}=await load('enroll-fenced-instance');
const {setRuntimeAdmission,requestDynamicLifecycle,listDynamicAssignments}=await load('dynamic-runtime-admission');
const url=process.env.RELAYWA_OWNERSHIP_TEST_DATABASE_URL;
test('initial cutover requires exact inventory, preserves historical work and isolates logged-out session',{skip:!url},async()=>{
 const parsed=new URL(url);assert.equal(parsed.pathname,'/relaywa_ownership_test');assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const c=new pg.Client({connectionString:url});await c.connect();
 try{
 await c.query('BEGIN');await c.query('SET LOCAL search_path=pg_temp,pg_catalog');
 await c.query(`CREATE TEMP TABLE whatsapp_sessions(id text PRIMARY KEY,organization_id text,worker_id text,engine text,status text,deleted_at timestamptz,worker_lease_expires_at timestamptz,updated_at timestamptz);
 CREATE TEMP TABLE whatsapp_messages(id text PRIMARY KEY,session_id text,direction text,status text,attempts bigint);
 CREATE TEMP TABLE whatsapp_session_commands(id text PRIMARY KEY,session_id text,organization_id text,command text,status text,attempts bigint DEFAULT 0);`);
 for(const name of ['057_worker_ownership_foundation.sql','058_worker_claim_epochs.sql','059_runtime_instance_identity.sql','063_primary_enrollment.sql','064_dynamic_runtime_admission.sql']){
  const migration=(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8')).replaceAll('CREATE TABLE IF NOT EXISTS','CREATE TEMP TABLE IF NOT EXISTS');
  await c.query(migration);
 }
 const workerId='primary',instanceId=randomUUID(),organizationId=randomUUID(),active=randomUUID(),inactive=randomUUID();
 await enrollFencedInstance(c,{instanceId,workerId,tokenSha256:'1'.repeat(64)});
 await assert.rejects(()=>enrollFencedInstance(c,{instanceId:randomUUID(),workerId,tokenSha256:'2'.repeat(64)}),/already has an active instance/);
 for(const [id,status] of [[active,'connected'],[inactive,'logged_out']])await c.query('INSERT INTO whatsapp_sessions(id,organization_id,worker_id,engine,status,worker_lease_expires_at,updated_at) VALUES($1,$2,$3,\'baileys\',$4,now()-interval \'1 minute\',now())',[id,organizationId,workerId,status]);
 await c.query("INSERT INTO whatsapp_messages(id,session_id,direction,status,attempts) VALUES('historical',$1,'outbound','claimed',1)",[active]);
 const plan={approvalId:randomUUID(),instanceId,workerId,fenceReference:'test-fence',backupReference:'test-backup',inventory:[{sessionId:active,organizationId,epoch:'0',engine:'baileys',status:'connected'},{sessionId:inactive,organizationId,epoch:'0',engine:'baileys',status:'logged_out'}]};
 await assert.rejects(()=>bindInitialPrimary(c,{...plan,inventory:plan.inventory.slice(0,1)}),/inventory changed/);
 await c.query("INSERT INTO whatsapp_messages(id,session_id,direction,status,attempts) VALUES('queued',$1,'outbound','queued',0)",[active]);
 await assert.rejects(()=>bindInitialPrimary(c,plan),/Drain queued work/);
 await c.query("DELETE FROM whatsapp_messages WHERE id='queued'");
 await c.query("INSERT INTO whatsapp_session_commands(id,session_id,status,attempts) VALUES('pending-command',$1,'queued',0)",[inactive]);
 await assert.rejects(()=>bindInitialPrimary(c,plan),/Drain queued work/);
 await c.query("DELETE FROM whatsapp_session_commands WHERE id='pending-command'");
 await c.query('SAVEPOINT before_bind');
 const first=await bindInitialPrimary(c,plan);
 assert.equal(first.active,1);assert.equal(first.inactive,1);
 await c.query('ROLLBACK TO SAVEPOINT before_bind');
 assert.equal((await c.query('SELECT count(*)::int n FROM relaywa_primary_enrollments')).rows[0].n,0);
 const result=await bindInitialPrimary(c,plan);
 await assert.rejects(()=>bindInitialPrimary(c,plan),/already recorded/);
 const a=(await c.query('SELECT worker_id,ownership_instance_id,ownership_epoch,status,worker_lease_expires_at FROM whatsapp_sessions WHERE id=$1',[active])).rows[0];
 assert.deepEqual(a,{worker_id:workerId,ownership_instance_id:instanceId,ownership_epoch:'1',status:'reconnecting',worker_lease_expires_at:null});
 const b=(await c.query('SELECT worker_id,ownership_instance_id,ownership_epoch,status,worker_lease_expires_at FROM whatsapp_sessions WHERE id=$1',[inactive])).rows[0];
 assert.equal(b.worker_id,null);assert.equal(b.ownership_epoch,'1');assert.equal(b.status,'logged_out');assert.equal(b.worker_lease_expires_at,null);
 assert.ok(b.ownership_instance_id&&b.ownership_instance_id!==instanceId);
 assert.ok((await c.query('SELECT revoked_at FROM relaywa_runtime_instances WHERE id=$1',[b.ownership_instance_id])).rows[0].revoked_at);
 assert.equal((await c.query('SELECT count(*)::int n FROM relaywa_inactive_session_dispositions WHERE session_id=$1',[inactive])).rows[0].n,1);
 assert.equal((await c.query('SELECT count(*)::int n FROM whatsapp_sessions WHERE ownership_instance_id IS NULL AND deleted_at IS NULL')).rows[0].n,0);
 assert.deepEqual(await authorizeInitialPrimaryRecovery(c,result.enrollmentId),{count:1,leaseMs:45000});
 await assert.rejects(()=>authorizeInitialPrimaryRecovery(c,result.enrollmentId),/already authorized/);
 assert.equal((await c.query('SELECT count(*)::int n FROM whatsapp_sessions WHERE worker_lease_expires_at>clock_timestamp()')).rows[0].n,1);
 assert.deepEqual((await c.query('SELECT status,attempts,claim_ownership_epoch FROM whatsapp_messages')).rows,[{status:'claimed',attempts:'1',claim_ownership_epoch:null}]);
 // No assignment until the host explicitly opens admission.
 const fresh=randomUUID();
 await c.query("INSERT INTO whatsapp_sessions(id,organization_id,engine,status) VALUES($1,$2,'baileys','pending')",[fresh,organizationId]);
 await assert.rejects(()=>requestDynamicLifecycle(c,organizationId,fresh,'connect',randomUUID()),/admission is closed/);
 await setRuntimeAdmission(c,instanceId,true);
 await assert.rejects(()=>requestDynamicLifecycle(c,randomUUID(),fresh,'connect',randomUUID()),/Session not found/);
 await assert.rejects(()=>requestDynamicLifecycle(c,organizationId,inactive,'restart',randomUUID()),/Runtime recovery required/);
 await requestDynamicLifecycle(c,organizationId,fresh,'connect',randomUUID());
 await requestDynamicLifecycle(c,organizationId,inactive,'connect',randomUUID());
 await assert.rejects(()=>requestDynamicLifecycle(c,organizationId,fresh,'connect',randomUUID()),/already pending/);
 const assigned=await listDynamicAssignments(c,instanceId,workerId);
 assert.equal(assigned.length,2);
 assert.equal(assigned.find(s=>s.id===fresh).ownership_epoch,'1');
 assert.equal(assigned.find(s=>s.id===inactive).ownership_epoch,'2');
 assert.ok(assigned.every(s=>s.status==='connecting'&&s.ownership_instance_id===instanceId));
 assert.deepEqual(await listDynamicAssignments(c,randomUUID(),workerId),[]);
 assert.equal((await c.query("SELECT count(*)::int n FROM whatsapp_session_commands WHERE command='connect' AND status='queued'")).rows[0].n,2);
 await setRuntimeAdmission(c,instanceId,false);
 await assert.rejects(()=>requestDynamicLifecycle(c,organizationId,active,'logout',randomUUID()),/admission is closed/);
 assert.equal((await c.query("SELECT count(*)::int n FROM relaywa_inactive_session_dispositions")).rows[0].n,1);
 await c.query('ROLLBACK');
 }finally{await c.end()}
});
