import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';
import pg from 'pg';
const src=await readFile(new URL('../src/platform/outbound-reliability.sql.ts',import.meta.url),'utf8');
const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {OUTBOUND_RELIABILITY_SQL,reliabilityDays}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
test('reliability period is strictly allowlisted',()=>{
 assert.equal(reliabilityDays(),7);
 for(const d of ['7','30','90'])assert.equal(reliabilityDays(d),Number(d));
 for(const d of ['0','1',' 7','7.0','999','7; DROP TABLE x',''])assert.equal(reliabilityDays(d),null);
});
const url=process.env.RELAYWA_RELIABILITY_TEST_DATABASE_URL;
test('PostgreSQL report isolates exact event evidence and leaves rows unchanged',{skip:!url},async()=>{
 const parsed=new URL(url);assert.equal(parsed.pathname,'/relaywa_reliability_test');assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const client=new pg.Client({connectionString:url});await client.connect();
 try{
  await client.query('BEGIN');
  await client.query(`CREATE TEMP TABLE whatsapp_messages(id text PRIMARY KEY,organization_id text,session_id text,direction text,status text,attempts int,max_attempts int,created_at timestamptz,claimed_at timestamptz,retry_pending boolean,retry_expires_at timestamptz,last_error text,provider_message_id text) ON COMMIT DROP;
  CREATE TEMP TABLE whatsapp_session_events(organization_id text,session_id text,event_type text,created_at timestamptz,payload text) ON COMMIT DROP;
  INSERT INTO whatsapp_messages VALUES
  ('sent','a','s','outbound','sent',2,4,now()-interval '1 hour',NULL,false,now()-interval '58 minutes',NULL,'p1'),
  ('failed','a','s','outbound','failed',4,4,now()-interval '1 hour',NULL,false,now()-interval '58 minutes','unknown',NULL),
  ('expired','a','s','outbound','failed',1,4,now()-interval '1 hour',NULL,false,now()-interval '58 minutes','Safe retry deadline expired before dispatch',NULL),
  ('pending','a','s','outbound','queued',1,4,now(),NULL,true,now()+interval '1 minute',NULL,NULL),
  ('overdue','a','s','outbound','queued',1,4,now(),NULL,true,now()-interval '1 minute',NULL,NULL),
  ('old','a','s','outbound','claimed',1,1,now()-interval '100 days',now()-interval '100 days',false,NULL,NULL,NULL),
  ('proof','a','s','outbound','claimed',1,1,now()-interval '1 hour',now()-interval '1 hour',false,NULL,NULL,NULL),
  ('conflict','a','s','outbound','claimed',1,1,now()-interval '1 hour',now()-interval '1 hour',false,NULL,NULL,'other'),
  ('multi','a','s','outbound','claimed',1,1,now()-interval '1 hour',now()-interval '1 hour',false,NULL,NULL,NULL),
  ('missing','a','s','outbound','claimed',1,1,now(),NULL,false,NULL,NULL,NULL),
  ('fresh','a','s','outbound','claimed',1,1,now(),now(),false,NULL,NULL,NULL),
  ('inbound','a','s','inbound','received',0,1,now(),NULL,false,NULL,NULL,NULL);
  INSERT INTO whatsapp_session_events VALUES
  ('a','s','message.sent',now(),'{"messageId":"proof","providerMessageId":"p"}'),
  ('a','s','message.sent',now(),'{"messageId":"proof","providerMessageId":"p"}'),
  ('a','s','message.sent',now(),'{"messageId":"conflict","providerMessageId":"different"}'),
  ('a','s','message.sent',now(),'{"messageId":"multi","providerMessageId":"p1"}'),
  ('a','s','message.sent',now(),'{"messageId":"multi","providerMessageId":"p2"}'),
  ('other','s','message.sent',now(),'{"messageId":"old","providerMessageId":"wrong-tenant"}'),
  ('a','other','message.sent',now(),'{"messageId":"old","providerMessageId":"wrong-session"}'),
  ('a','s','message.sent',now()-interval '101 days','{"messageId":"old","providerMessageId":"too-early"}'),
  ('a','s','message.sent',now(),'malformed-json'),
  ('a','s','message.received',now(),'{"messageId":"old","providerMessageId":"inbound"}');`);
  const before=(await client.query('SELECT * FROM whatsapp_messages ORDER BY id')).rows;
  const r=(await client.query(OUTBOUND_RELIABILITY_SQL,[7])).rows[0];
  assert.deepEqual(r,{outbound:10,opted_in:5,retried:2,retried_sent:1,opted_in_failed:2,attempt_limit_failed:1,expired_in_queue:1,expired_before_send:0,pending_retries:1,overdue_retries:1,stale_claimed:4,claimed_without_timestamp:1,evidence_candidate:1,conflicting_evidence:2,no_matching_send_evidence:1});
  assert.deepEqual((await client.query('SELECT * FROM whatsapp_messages ORDER BY id')).rows,before);
  await client.query('ROLLBACK');
 }finally{await client.end()}
});
