import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {SessionStore} from '../src/session-store.js';

const url=process.env.RELAYWA_RETRY_TEST_DATABASE_URL;
test('PostgreSQL retry claims, deadlines, and subscription isolation', {skip:!url}, async()=>{
 const parsed=new URL(url);
 assert.equal(parsed.pathname,'/relaywa_retry_test','dedicated disposable database required');
 assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const pool=new pg.Pool({connectionString:url});
 const store=new SessionStore({databaseUrl:url,workerId:'worker-a'});
 const other=new SessionStore({databaseUrl:url,workerId:'worker-b'});
 try{
  await pool.query(`CREATE TABLE organizations(id text PRIMARY KEY,suspended_at timestamptz);
  CREATE TABLE organization_subscriptions(organization_id text PRIMARY KEY,status text,provider text,stripe_livemode boolean,current_period_end timestamptz,trial_ends_at timestamptz);
  CREATE TABLE whatsapp_sessions(id text PRIMARY KEY,organization_id text,status text,worker_id text,deleted_at timestamptz,worker_lease_expires_at timestamptz);
  CREATE TABLE whatsapp_messages(id text PRIMARY KEY,organization_id text,session_id text,client_message_id text,direction text,message_type text,status text,worker_id text,claimed_at timestamptz,attempts bigint DEFAULT 0,max_attempts bigint DEFAULT 1,updated_at timestamptz,next_attempt_at timestamptz,provider_message_id text,sent_at timestamptz,failed_at timestamptz,last_error text,bull_job_id text);
  INSERT INTO organizations VALUES ('org',NULL),('other-org',NULL);
  INSERT INTO organization_subscriptions VALUES ('org','active','manual',false,now()+interval '1 day',NULL),('other-org','active','manual',false,now()+interval '1 day',NULL);
  INSERT INTO whatsapp_sessions VALUES ('session','org','connected','worker-a',NULL,now()+interval '1 day');`);
  const migration=await readFile(new URL('../../api/migrations/056_safe_outbound_retries.sql',import.meta.url),'utf8');
  await pool.query(migration);await pool.query(migration);
  await pool.query(`INSERT INTO whatsapp_messages(id,organization_id,session_id,direction,message_type,status,max_attempts,retry_expires_at,next_attempt_at)
   VALUES ('m','org','session','outbound','text','queued',4,now()+interval '2 minutes',now()),
   ('cross','other-org','session','outbound','text','queued',4,now()+interval '2 minutes',now()),
   ('historic','org','session','outbound','text','failed',1,NULL,now())`);
  const insertKey=(id)=>pool.query(`INSERT INTO whatsapp_messages(id,organization_id,session_id,client_message_id,direction,message_type,status)
    VALUES ($1,'org','session','same-key','outbound','text','failed')
    ON CONFLICT (organization_id,session_id,client_message_id)
    WHERE direction='outbound' AND client_message_id IS NOT NULL DO NOTHING RETURNING id`,[id]);
  const inserts=await Promise.all([insertKey('key1'),insertKey('key2')]);
  assert.equal(inserts.reduce((n,r)=>n+r.rowCount,0),1);
  assert.equal(await store.claimDirectMessage('cross'),null);
  assert.equal(await other.claimDirectMessage('m'),null);
  assert.equal(await store.claimDirectMessage('historic',true),null);
  const claims=await Promise.all([store.claimDirectMessage('m'),store.claimDirectMessage('m')]);
  assert.equal(claims.filter(Boolean).length,1);
  const row=claims.find(Boolean);assert.equal(Number(row.attempts),1);
  assert.equal(await store.scheduleSafeTextRetry(row,new Date(Date.now()+15000)),true);
  assert.equal(await store.scheduleSafeTextRetry(row,new Date(Date.now()+15000)),false);
  assert.equal(await store.claimDirectMessage('m'),null);
  assert.equal(await store.claimDirectMessage('m',true),null);
  await pool.query("UPDATE whatsapp_messages SET next_attempt_at=now()-interval '1 second' WHERE id='m'");
  await pool.query("UPDATE organization_subscriptions SET status='expired' WHERE organization_id='org'");
  assert.equal((await store.listDueSafeTextRetries()).length,0);
  assert.equal(await store.claimDirectMessage('m',true),null);
  await pool.query("UPDATE organization_subscriptions SET status='active' WHERE organization_id='org'");
  assert.equal((await store.listDueSafeTextRetries()).length,1);
  const retries=await Promise.all([store.claimDirectMessage('m',true),store.claimDirectMessage('m',true)]);
  assert.equal(retries.filter(Boolean).length,1);
  const second=retries.find(Boolean);assert.equal(Number(second.attempts),2);assert.equal(second.id,'m');
  await store.markMessageSent('m','provider-id');
  assert.equal(await store.scheduleSafeTextRetry(second,new Date(Date.now()+30000)),false);
  await store.markMessageFailed('m',new Error('post-send telemetry error'));
  assert.equal((await pool.query("SELECT status FROM whatsapp_messages WHERE id='m'")).rows[0].status,'sent');
  await pool.query(`INSERT INTO whatsapp_messages(id,organization_id,session_id,direction,message_type,status,max_attempts,retry_pending,retry_expires_at,next_attempt_at)
  VALUES ('orphan','org','gone','outbound','text','queued',4,true,now()-interval '1 second',now())`);
  await store.expireSafeTextRetries();
  const expired=(await pool.query("SELECT status,retry_pending FROM whatsapp_messages WHERE id='orphan'")).rows[0];
  assert.deepEqual(expired,{status:'failed',retry_pending:false});
 }finally{await store.close();await other.close();await pool.end()}
});
