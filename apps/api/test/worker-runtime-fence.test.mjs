import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';
import pg from 'pg';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
const src=await readFile(new URL('../src/worker-ownership/runtime-fence.ts',import.meta.url),'utf8');
const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const fenceUrl='data:text/javascript;base64,'+Buffer.from(js).toString('base64');
const f=await import(fenceUrl);
const acquisitionSource=await readFile(new URL('../src/worker-ownership/fenced-acquisition.ts',import.meta.url),'utf8');
const acquisitionJs=ts.transpileModule(acquisitionSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const acquisitionUrl='data:text/javascript;base64,'+Buffer.from(acquisitionJs).toString('base64');
const routerSource=await readFile(new URL('../src/worker-ownership/fenced-callback.ts',import.meta.url),'utf8');
const routerJs=ts.transpileModule(routerSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText.replace("'./runtime-fence'",JSON.stringify(fenceUrl)).replace("'./fenced-acquisition'",JSON.stringify(acquisitionUrl));
const routerUrl='data:text/javascript;base64,'+Buffer.from(routerJs).toString('base64');
const {handleFencedCallback}=await import(routerUrl);
const dynamicSource=await readFile(new URL('../src/worker-ownership/dynamic-runtime-admission.ts',import.meta.url),'utf8');
const dynamicUrl='data:text/javascript;base64,'+Buffer.from(ts.transpileModule(dynamicSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText).toString('base64');
const identitySource=await readFile(new URL('../src/worker-ownership/runtime-instance-callback.ts',import.meta.url),'utf8');
const identityJs=ts.transpileModule(identitySource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText.replace("'./fenced-callback'",JSON.stringify(routerUrl)).replace("'./dynamic-runtime-admission'",JSON.stringify(dynamicUrl));
const {handleInstanceCallback}=await import('data:text/javascript;base64,'+Buffer.from(identityJs).toString('base64'));
const require=createRequire(import.meta.url);
const gateSource=await readFile(new URL('../src/worker-ownership/legacy-ownership-gate.ts',import.meta.url),'utf8');
const gateJs=ts.transpileModule(gateSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText.replace("'@nestjs/common'",JSON.stringify(pathToFileURL(require.resolve('@nestjs/common')).href));
const gate=await import('data:text/javascript;base64,'+Buffer.from(gateJs).toString('base64'));
test('callback router denies untrusted worker identifiers and unsupported paths before SQL',async()=>{
 const unexpected=()=>{throw Error('unexpected transaction')};
 const body={workerId:'primary',sessionId:'s',organizationId:'o',ownershipEpoch:'1'};
 assert.deepEqual(await handleFencedCallback(unexpected,{workerId:'other'},'/sessions/status',body,unexpected),{ownershipAccepted:false});
 assert.deepEqual(await handleFencedCallback(unexpected,{workerId:'primary'},'/commands/unrecognized',body,unexpected),{ownershipAccepted:false});
});
test('malformed or unsafe grants fail without querying the database',async()=>{
 const c={query:()=>{throw Error('unexpected SQL')}};
 for(const epoch of ['-1','01','9223372036854775808','1e2',1,null])assert.equal(await f.lockRuntimeOwnership(c,{sessionId:'s',organizationId:'o',workerId:'w',epoch}),false);
 assert.equal(await f.renewOwnedSession(c,{sessionId:'s',organizationId:'o',workerId:'w',epoch:'1'},45001),false);
});
const url=process.env.RELAYWA_OWNERSHIP_TEST_DATABASE_URL;
test('runtime fences reject old owner, stale generation, wrong attempt and historical claims',{skip:!url},async()=>{
 const parsed=new URL(url);assert.equal(parsed.pathname,'/relaywa_ownership_test');assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 // Dedicated schema prevents collision with handoff tests running concurrently.
 const c=new pg.Client({connectionString:url});await c.connect();
 try{
  await c.query('BEGIN');
  await c.query(`CREATE TEMP TABLE whatsapp_sessions(id text PRIMARY KEY,organization_id text,worker_id text,ownership_epoch bigint DEFAULT 0,deleted_at timestamptz,worker_lease_expires_at timestamptz,last_heartbeat_at timestamptz,updated_at timestamptz) ON COMMIT DROP;
 CREATE TEMP TABLE whatsapp_session_commands(id text PRIMARY KEY,session_id text,organization_id text,worker_id text,status text,attempts int,completed_at timestamptz,last_error text) ON COMMIT DROP;
 CREATE TEMP TABLE whatsapp_messages(id text PRIMARY KEY,session_id text,organization_id text,worker_id text,status text,attempts int,provider_message_id text,sent_at timestamptz,failed_at timestamptz,last_error text,bull_job_id text,retry_pending boolean DEFAULT false,updated_at timestamptz,direction text DEFAULT 'outbound',message_type text DEFAULT 'text',max_attempts int DEFAULT 4,retry_expires_at timestamptz DEFAULT now()+interval '2 minutes',next_attempt_at timestamptz,claimed_at timestamptz) ON COMMIT DROP;
 INSERT INTO whatsapp_sessions(id,organization_id,worker_id,ownership_epoch,worker_lease_expires_at) VALUES ('s','o','primary',1,now()+interval '1 hour');
 INSERT INTO whatsapp_messages(id,session_id,organization_id,worker_id,status,attempts) VALUES ('m','s','o','primary','queued',1),('historical','s','o','primary','claimed',1),('old-generation','s','o','primary','queued',0),('retry','s','o','primary','queued',0);
 INSERT INTO whatsapp_session_commands(id,session_id,organization_id,worker_id,status,attempts) VALUES ('cmd','s','o','primary','queued',0);`);
 const sql=await readFile(new URL('../migrations/058_worker_claim_epochs.sql',import.meta.url),'utf8');await c.query(sql);await c.query(sql);
 // Use a temporary instance table so this test does not touch other tests.
 await c.query(`CREATE TEMP TABLE relaywa_runtime_instances(id uuid PRIMARY KEY,worker_id text,token_sha256 text,revoked_at timestamptz) ON COMMIT DROP;
 ALTER TABLE whatsapp_sessions ADD COLUMN ownership_instance_id uuid;`);
 const instanceA=randomUUID(),instanceB=randomUUID(),tokenA=randomBytes(32).toString('base64url'),tokenB=randomBytes(32).toString('base64url');
 const digest=v=>createHash('sha256').update(v).digest('hex');
 await c.query("INSERT INTO relaywa_runtime_instances VALUES ($1,'primary',$2,NULL),($3,'primary',$4,NULL)",[instanceA,digest(tokenA),instanceB,digest(tokenB)]);
 await c.query("UPDATE whatsapp_sessions SET ownership_instance_id=$1 WHERE id='s'",[instanceA]);
 const g={sessionId:'s',organizationId:'o',workerId:'primary',epoch:'1'};
 const m={...g,id:'m',attempt:'2'},cmd={...g,id:'cmd',attempt:'1'};
 const body={workerId:'primary',sessionId:'s',organizationId:'o',ownershipEpoch:'1'};
 const tx=fn=>fn(c),principal={workerId:'primary'};
 let delegated=0;const delegate=async(client,path,input)=>{assert.equal(client,c);assert.equal(input.ownershipEpoch,'1');delegated++;return {ok:true}};
 assert.deepEqual(await handleFencedCallback(tx,principal,'/sessions/profile',body,delegate),{ok:true,ownershipAccepted:true});
 assert.deepEqual(await handleFencedCallback(tx,principal,'/sessions/profile',{...body,ownershipEpoch:'0'},delegate),{ownershipAccepted:false});
 assert.equal(delegated,1);
 const request=(token,input=body)=>handleInstanceCallback(tx,'Bearer '+token,'/sessions/profile',input,delegate);
 assert.deepEqual(await request('legacy-shared-secret'),{ownershipAccepted:false});
 assert.deepEqual(await request(tokenB),{ownershipAccepted:false});
 assert.deepEqual(await request(tokenA,{...body,organizationId:'wrong'}),{ownershipAccepted:false});
 assert.deepEqual(await request(tokenA,{...body,workerId:'standby'}),{ownershipAccepted:false});
 assert.deepEqual(await request(tokenA),{ok:true,ownershipAccepted:true});
 await c.query("UPDATE whatsapp_sessions SET ownership_instance_id=$1 WHERE id='s'",[instanceB]);
 assert.deepEqual(await request(tokenA),{ownershipAccepted:false});
 assert.deepEqual(await request(tokenB),{ok:true,ownershipAccepted:true});
 await c.query("UPDATE relaywa_runtime_instances SET revoked_at=now() WHERE id=$1",[instanceB]);
 assert.deepEqual(await request(tokenB),{ownershipAccepted:false});
 assert.equal(delegated,3);
 const db={transaction:fn=>fn(c)};
 let legacyCalls=0;
 const legacy=async scoped=>{assert.equal(gate.isTransactionScoped(scoped),true);await scoped.query('SELECT 1');legacyCalls++;return true};
 await assert.rejects(()=>gate.withLegacyOwnership(db,'session','s','primary',legacy),/Legacy session ownership rejected/);
 await assert.rejects(()=>gate.withLegacyOwnership(db,'message','m','primary',legacy),/Legacy session ownership rejected/);
 // Test a separate legacy-only fixture; never downgrade a real fenced session.
 await c.query("INSERT INTO whatsapp_sessions(id,organization_id,worker_id,ownership_epoch,worker_lease_expires_at) VALUES ('legacy','o','primary',0,now()-interval '1 minute')");
 assert.equal(await gate.withLegacyOwnership(db,'session','legacy','primary',legacy),true);
 await assert.rejects(()=>gate.withLegacyOwnership(db,'session','legacy','standby',legacy),/Legacy session ownership rejected/);
 assert.equal(legacyCalls,1);
 assert.equal(gate.isTransactionScoped(db),false);
 assert.equal(await f.renewOwnedSession(c,g,45000),true);
 assert.equal(await f.lockRuntimeOwnership(c,{...g,organizationId:'other'}),false);
 assert.equal(await f.lockRuntimeOwnership(c,{...g,workerId:'standby'}),false);
 assert.equal(await f.completeOwnedMessage(c,{...g,id:'historical',attempt:'1'},{kind:'sent',providerId:'not-evidence'}),false);
 const transition=(kind,id)=>async()=>{const table=kind==='message'?'whatsapp_messages':'whatsapp_session_commands';return (await c.query("UPDATE "+table+" SET status='claimed',attempts=attempts+1 WHERE id=$1",[id])).rowCount===1;};
 assert.equal(await f.claimWithOwnership(c,'message',{...g,id:'historical',attempt:'2'},()=>{throw Error('historical claim must not transition')}),false);
 assert.equal(await f.claimWithOwnership(c,'message',m,transition('message','m')),true);
 assert.equal(await f.claimWithOwnership(c,'command',cmd,transition('command','cmd')),true);
 assert.equal(await f.claimWithOwnership(c,'message',{...g,id:'old-generation',attempt:'1'},transition('message','old-generation')),true);
 assert.equal(await f.completeOwnedMessage(c,{...m,attempt:'1'},{kind:'failed',error:'old attempt'}),false);
 assert.equal(await f.completeOwnedCommand(c,{...cmd,epoch:'0'}),false);
 assert.equal(await f.completeOwnedCommand(c,cmd),true);
 assert.equal(await f.completeOwnedMessage(c,m,{kind:'sent',providerId:'test-id'}),true);
 assert.equal(await f.completeOwnedMessage(c,m,{kind:'failed',error:'late failure'}),false);
 const retry={...g,id:'retry',attempt:'1'};
 assert.equal(await f.claimWithOwnership(c,'message',retry,transition('message','retry')),true);
 assert.deepEqual(await f.retryOwnedMessage(c,{...retry,epoch:'0'}),{ownershipAccepted:false,scheduled:false});
 assert.deepEqual(await f.retryOwnedMessage(c,retry),{ownershipAccepted:true,scheduled:true});
 assert.deepEqual(await f.retryOwnedMessage(c,retry),{ownershipAccepted:true,scheduled:true});
 assert.equal(await f.completeOwnedMessage(c,retry,{kind:'sent',providerId:'late'}),false);
 assert.equal(await f.claimWithOwnership(c,'message',{...retry,attempt:'2'},transition('message','retry')),true);
 assert.deepEqual(await f.retryOwnedMessage(c,retry),{ownershipAccepted:false,scheduled:false});
 await c.query("UPDATE whatsapp_sessions SET worker_lease_expires_at=now()-interval '1 second'");
 assert.equal(await f.renewOwnedSession(c,g,45000),false);
 assert.equal(await f.lockRuntimeOwnership(c,{...g,workerId:'standby'},false),false);
 await c.query("UPDATE whatsapp_sessions SET worker_id='standby',ownership_epoch=2,worker_lease_expires_at=now()+interval '1 hour'");
 assert.equal(await f.renewOwnedSession(c,g,45000),false);
 assert.equal(await f.renewOwnedSession(c,{...g,workerId:'standby',epoch:'2'},45000),true);
 // A different runtime generation cannot complete the old claim even if
 // the same logical worker name is assigned again.
 await c.query("UPDATE whatsapp_sessions SET worker_id='primary',ownership_epoch=3");
 assert.equal(await f.lockOwnedClaim(c,'message',{...g,id:'old-generation',attempt:'1',epoch:'3'}),false);
 assert.equal((await c.query("SELECT status FROM whatsapp_messages WHERE id='historical'")).rows[0].status,'claimed');
 await c.query('ROLLBACK');
 }finally{await c.end()}
});

test('expired wall-clock lease cannot be used in a long-running transaction',{skip:!url},async()=>{
 const parsed=new URL(url);assert.equal(parsed.pathname,'/relaywa_ownership_test');assert.ok(['localhost','127.0.0.1'].includes(parsed.hostname));
 const c=new pg.Client({connectionString:url});await c.connect();
 try{
  await c.query('BEGIN');
  await c.query('CREATE TEMP TABLE whatsapp_sessions(id text PRIMARY KEY,organization_id text,worker_id text,ownership_epoch bigint,deleted_at timestamptz,worker_lease_expires_at timestamptz,last_heartbeat_at timestamptz,updated_at timestamptz) ON COMMIT DROP');
  await c.query("INSERT INTO whatsapp_sessions(id,organization_id,worker_id,ownership_epoch,worker_lease_expires_at) VALUES ('s','o','w',1,now()+interval '100 milliseconds')");
  await c.query('SELECT pg_sleep(0.2)');
  const grant={sessionId:'s',organizationId:'o',workerId:'w',epoch:'1'};
  assert.equal(await f.lockRuntimeOwnership(c,grant),false);
  assert.equal(await f.renewOwnedSession(c,grant,45000),false);
  await c.query('ROLLBACK');
 }finally{await c.end()}
});
