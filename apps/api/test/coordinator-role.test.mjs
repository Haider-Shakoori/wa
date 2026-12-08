import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
async function load(name){
 const src=await readFile(new URL('../src/worker-ownership/'+name+'.ts',import.meta.url),'utf8');
 return import('data:text/javascript;base64,'+Buffer.from(ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText).toString('base64'));
}
const {enrollFencedInstance}=await load('enroll-fenced-instance');
const {bindInitialPrimary,authorizeInitialPrimaryRecovery}=await load('initial-primary-enrollment');
const url=process.env.RELAYWA_OWNERSHIP_TEST_DATABASE_URL;
test('restricted coordinator can enroll and authorize but cannot read payloads or mutate messages',{skip:!url},async()=>{
 const parsed=new URL(url);assert.equal(parsed.pathname,'/relaywa_ownership_test');assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const c=new pg.Client({connectionString:url});await c.connect();
 const suffix=randomUUID().replaceAll('-',''),schema='fixture_'+suffix,role='coordinator_'+suffix;
 try{
 await c.query('BEGIN');
 await c.query('CREATE SCHEMA '+schema);
 await c.query('SET LOCAL search_path='+schema+',pg_catalog');
 await c.query(`CREATE TABLE whatsapp_sessions(id text PRIMARY KEY,organization_id text,worker_id text,engine text,status text,deleted_at timestamptz,worker_lease_expires_at timestamptz,last_heartbeat_at timestamptz,updated_at timestamptz,phone_number text);
 CREATE TABLE whatsapp_messages(id text PRIMARY KEY,session_id text,direction text,status text,attempts bigint,text_body text);
 CREATE TABLE whatsapp_session_commands(id text PRIMARY KEY,session_id text,status text,attempts bigint);`);
 for(const name of ['057_worker_ownership_foundation.sql','058_worker_claim_epochs.sql','059_runtime_instance_identity.sql','060_failover_incident_journal.sql','061_supervised_failback.sql','062_failover_backup_records.sql','063_primary_enrollment.sql','064_dynamic_runtime_admission.sql']){
  await c.query(await readFile(new URL('../migrations/'+name,import.meta.url),'utf8'));
 }
 const grants=execFileSync(process.execPath,[fileURLToPath(new URL('../../../ops/relaywa-edge-worker/render-coordinator-role.mjs',import.meta.url)),schema],{encoding:'utf8'}).replaceAll('relaywa_failover_coordinator',role).replace(/^BEGIN;$/m,'').replace(/^COMMIT;$/m,'');
 await c.query(grants);
 const instanceId=randomUUID(),sessionId=randomUUID(),organizationId=randomUUID(),workerId='fixture';
 await c.query("INSERT INTO whatsapp_sessions(id,organization_id,worker_id,engine,status) VALUES($1,$2,$3,'baileys','connected')",[sessionId,organizationId,workerId]);
 await c.query("INSERT INTO whatsapp_messages(id,session_id,direction,status,text_body) VALUES('m',$1,'outbound','claimed','synthetic')",[sessionId]);
 await c.query('SET LOCAL ROLE '+role);
 await enrollFencedInstance(c,{instanceId,workerId,tokenSha256:'a'.repeat(64)});
 const result=await bindInitialPrimary(c,{approvalId:randomUUID(),instanceId,workerId,fenceReference:'fixture',backupReference:'fixture',inventory:[{sessionId,organizationId,epoch:'0',engine:'baileys',status:'connected'}]});
 assert.equal(result.active,1);
 assert.equal((await authorizeInitialPrimaryRecovery(c,result.enrollmentId)).count,1);
 for(const sql of ["SELECT text_body FROM whatsapp_messages","SELECT phone_number FROM whatsapp_sessions","SELECT token_sha256 FROM relaywa_runtime_instances","UPDATE whatsapp_messages SET status='sent'","DELETE FROM whatsapp_sessions","ALTER TABLE whatsapp_sessions ADD COLUMN unsafe text"]){
  await c.query('SAVEPOINT deny_check');
  await assert.rejects(()=>c.query(sql),{code:'42501'});
  await c.query('ROLLBACK TO SAVEPOINT deny_check');
 }
 await c.query('RESET ROLE');
 await c.query('ROLLBACK');
 }finally{await c.end()}
});
