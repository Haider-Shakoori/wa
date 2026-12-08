import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';
import pg from 'pg';
const src=await readFile(new URL('../src/worker-ownership/handoff-journal.ts',import.meta.url),'utf8');
const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const h=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
test('ownership comparison rejects stale epochs and different workers',()=>{
 assert.equal(h.matchesOwnership({workerId:'a',epoch:'2'},{workerId:'a',epoch:'2'}),true);
 for(const actual of [{workerId:'b',epoch:'2'},{workerId:'a',epoch:'1'},{workerId:null,epoch:'2'}])assert.equal(h.matchesOwnership({workerId:'a',epoch:'2'},actual),false);
 assert.equal(h.matchesOwnership({workerId:'a',epoch:'02'},{workerId:'a',epoch:'02'}),false);
});
const url=process.env.RELAYWA_OWNERSHIP_TEST_DATABASE_URL;
test('handoff journal serializes concurrent planners and requires ordered evidence',{skip:!url},async()=>{
 const parsed=new URL(url);assert.equal(parsed.pathname,'/relaywa_ownership_test');assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const pool=new pg.Pool({connectionString:url});
 async function tx(fn){const c=await pool.connect();try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
 try{
  await pool.query("CREATE TABLE whatsapp_sessions(id text PRIMARY KEY,worker_id text,deleted_at timestamptz,worker_lease_expires_at timestamptz);INSERT INTO whatsapp_sessions VALUES ('s1','primary',NULL,now()-interval '1 hour'),('s2','primary',NULL,now()),('s3','primary',now(),now())");
  const migration=await readFile(new URL('../migrations/057_worker_ownership_foundation.sql',import.meta.url),'utf8');
  await pool.query(migration);await pool.query(migration);
  const plan=()=>tx(c=>h.planHandoff(c,'s1','primary','standby','0'));
  await assert.rejects(()=>tx(c=>h.planHandoff(c,'s1','primary','standby','1')),/Ownership changed/);
  await assert.rejects(()=>tx(c=>h.planHandoff(c,'s3','primary','standby','0')),/Session unavailable/);
  const results=await Promise.allSettled([plan(),plan()]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const id=results.find(r=>r.status==='fulfilled').value;
  await assert.rejects(()=>tx(c=>h.recordAuthReference(c,'s1',id,'auth-test')),/Source fencing not recorded/);
  await assert.rejects(()=>tx(c=>h.recordFenceReference(c,'s2',id,'fence-test')),/session mismatch/);
  await tx(c=>h.recordFenceReference(c,'s1',id,'fence-test'));
  await assert.rejects(()=>tx(c=>h.cancelPlannedHandoff(c,'s1',id)),/supervised recovery/);
  await tx(c=>h.recordAuthReference(c,'s1',id,'auth-test'));
  assert.equal((await pool.query('SELECT state FROM relaywa_session_handoffs WHERE id=$1',[id])).rows[0].state,'auth_ready');
  assert.deepEqual((await pool.query("SELECT worker_id,ownership_epoch FROM whatsapp_sessions WHERE id='s1'")).rows[0],{worker_id:'primary',ownership_epoch:'0'});
  const cancel=await tx(c=>h.planHandoff(c,'s2','primary','standby','0'));await tx(c=>h.cancelPlannedHandoff(c,'s2',cancel));
  const next=await tx(c=>h.planHandoff(c,'s2','primary','standby','0'));assert.notEqual(next,cancel);
  await pool.query("UPDATE whatsapp_sessions SET ownership_epoch=1 WHERE id='s2'");
  await assert.rejects(()=>tx(c=>h.recordFenceReference(c,'s2',next,'old-epoch')),/Ownership changed/);
 }finally{await pool.end()}
});
