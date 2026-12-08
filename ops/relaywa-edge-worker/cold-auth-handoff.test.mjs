import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,lstat,symlink,link,readdir,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {authTreeDigest,moveColdAuthState,inspectColdAuthHandoff} from './cold-auth-handoff.mjs';

async function fixture(fn,engine='baileys'){
 const root=await mkdtemp(join(tmpdir(),'relaywa-auth-handoff-test-'));
 try{
  const sourceRoot=join(root,'source'),targetRoot=join(root,'target');
  await mkdir(sourceRoot,{mode:0o700});await mkdir(targetRoot,{mode:0o700});
  const sessionId=randomUUID(),handoffId=randomUUID(),name=engine==='baileys'?sessionId:'session-'+sessionId;
  const from=join(sourceRoot,name),to=join(targetRoot,handoffId,name);
  await mkdir(from,{mode:0o700});await mkdir(join(from,'nested'),{mode:0o700});
  await writeFile(join(from,'fake-credentials.json'),'synthetic auth fixture',{mode:0o600});
  await writeFile(join(from,'nested','fake-state'),Buffer.from([0,1,2,255]),{mode:0o600});
  const validProof=binding=>({handoffId:binding.handoffId,sourceStopped:true,sourceRestartBlocked:true,targetStopped:true,exclusiveLockHeld:true});
  const input={sourceRoot,targetRoot,sessionId,handoffId,engine,sourceWorker:'primary',targetWorker:'standby',sourceEpoch:'1',verifyFence:async binding=>validProof(binding)};
  await fn({root,input,from,to,validProof});
 }finally{await rm(root,{recursive:true,force:true})}
}
for(const engine of ['baileys','chromium'])test('atomic cold move preserves '+engine+' synthetic profile',()=>fixture(async({input,from,to})=>{
 assert.deepEqual(await inspectColdAuthHandoff(input),{state:'not-prepared'});
 const before=await authTreeDigest(from);
 const result=await moveColdAuthState(input);
 assert.equal((await inspectColdAuthHandoff(input)).state,'moved-verified');
 assert.deepEqual(result.manifest,before);
 assert.deepEqual(await authTreeDigest(to),before);
 assert.equal(await readFile(join(to,'fake-credentials.json'),'utf8'),'synthetic auth fixture');
 await assert.rejects(()=>lstat(from),{code:'ENOENT'});
 assert.equal((await lstat(result.authRoot)).mode&0o777,0o700);
 assert.ok(result.authReference.startsWith('cold-move:'+input.handoffId+':'));
 assert.deepEqual(await readdir(input.sourceRoot),[]);
 await assert.rejects(()=>moveColdAuthState(input));
},engine));
test('unfenced source, restartable source, running target or missing lock fails before moving',()=>fixture(async({input,from,validProof})=>{
 for(const field of ['sourceStopped','sourceRestartBlocked','targetStopped','exclusiveLockHeld']){
  await assert.rejects(()=>moveColdAuthState({...input,verifyFence:async b=>({...validProof(b),[field]:false})}),/Physical fence/);
  assert.equal((await lstat(from)).isDirectory(),true);
 }
 assert.deepEqual(await readdir(input.targetRoot),[]);
}));
test('reject traversal, nested or shared roots, pre-existing reservation and non-private root',()=>fixture(async({input,from})=>{
 await assert.rejects(()=>moveColdAuthState({...input,sessionId:'../other'}),/Invalid handover identity/);
 await assert.rejects(()=>moveColdAuthState({...input,targetRoot:input.sourceRoot}),/separate/);
 const nested=join(input.sourceRoot,'nested-root');await mkdir(nested,{mode:0o700});
 await assert.rejects(()=>moveColdAuthState({...input,targetRoot:nested}),/separate/);
 await chmod(input.targetRoot,0o755);
 await assert.rejects(()=>moveColdAuthState(input),/private/);
 await chmod(input.targetRoot,0o700);
 const occupied=join(input.targetRoot,input.handoffId);await mkdir(occupied,{mode:0o700});
 await assert.rejects(()=>moveColdAuthState(input),{code:'EEXIST'});
 assert.equal((await lstat(from)).isDirectory(),true);
}));
test('reject symbolic links, hard links and resource limits',()=>fixture(async({input,from,root})=>{
 const outside=join(root,'outside');await writeFile(outside,'synthetic unrelated file');
 const bad=join(from,'symlink');await symlink(outside,bad);
 await assert.rejects(()=>moveColdAuthState(input),/link or special/);
 await rm(bad);const hard=join(from,'hardlink');await link(outside,hard);
 await assert.rejects(()=>moveColdAuthState(input),/link or special/);
 await rm(hard);
 await assert.rejects(()=>authTreeDigest(from,{maxEntries:1}),/entry limit/);
 await assert.rejects(()=>authTreeDigest(from,{maxBytes:1}),/byte limit/);
 assert.equal((await lstat(from)).isDirectory(),true);
 assert.deepEqual(await readdir(input.targetRoot),[]);
}));
test('fence loss before move preserves source; loss after move requires supervised recovery',()=>fixture(async({input,from,to,validProof})=>{
 let checks=0;
 const first={...input,verifyFence:async b=>({...validProof(b),sourceStopped:++checks<2})};
 await assert.rejects(()=>moveColdAuthState(first),/Physical fence/);
 assert.equal((await lstat(from)).isDirectory(),true);assert.deepEqual(await readdir(input.targetRoot),[]);
 checks=0;
 const last={...input,verifyFence:async b=>({...validProof(b),sourceStopped:++checks<4})};
 await assert.rejects(()=>moveColdAuthState(last),/Physical fence/);
 await assert.rejects(()=>lstat(from),{code:'ENOENT'});
 assert.equal((await lstat(to)).isDirectory(),true);
 assert.equal((await inspectColdAuthHandoff(input)).state,'moved-verified');
 await assert.rejects(()=>moveColdAuthState(input)); // no automatic reverse or overwrite
}));

test('durable journal permits read-only inspection of interrupted pre-move preparation',()=>fixture(async({input,from,validProof})=>{
 let checks=0;
 await assert.rejects(()=>moveColdAuthState({...input,verifyFence:async b=>({...validProof(b),sourceStopped:++checks<3})}),/Physical fence/);
 assert.equal((await lstat(from)).isDirectory(),true);
 assert.equal((await inspectColdAuthHandoff(input)).state,'prepared-not-moved');
}));
test('recovery detects tampered data and conflicting trees without changing either',()=>fixture(async({input,from,to})=>{
 await moveColdAuthState(input);
 await writeFile(join(to,'fake-credentials.json'),'changed fixture');
 assert.deepEqual(await inspectColdAuthHandoff(input),{state:'integrity-mismatch'});
 await mkdir(from,{mode:0o700});
 assert.deepEqual(await inspectColdAuthHandoff(input),{state:'conflict'});
 assert.equal(await readFile(join(to,'fake-credentials.json'),'utf8'),'changed fixture');
 assert.equal((await lstat(from)).isDirectory(),true);
}));
