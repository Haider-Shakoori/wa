import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,lstat,readdir,chmod,symlink,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,randomBytes} from 'node:crypto';
import {migrateLegacyAuthProfile} from './migrate-legacy-auth.mjs';
import {verifyEncryptedAuthBackup} from './encrypted-auth-backup.mjs';
async function fixture(fn){
 const root=await mkdtemp(join(tmpdir(),'relaywa-legacy-copy-fixture-'));
 try{
  const [sourceRoot,targetRoot,backupRoot]=['source','target','backup'].map(n=>join(root,n));
  for(const p of [sourceRoot,targetRoot,backupRoot])await mkdir(p,{mode:0o700});
  const sessionId=randomUUID(),source=join(sourceRoot,sessionId);
  await mkdir(source,{mode:0o755});await chmod(source,0o755);
  await mkdir(join(source,'keys'),{mode:0o755});await chmod(join(source,'keys'),0o755);
  await writeFile(join(source,'creds.json'),'synthetic auth only',{mode:0o644});await chmod(join(source,'creds.json'),0o644);
  await writeFile(join(source,'keys','key.json'),'synthetic key',{mode:0o644});
  const input={migrationId:randomUUID(),sessionId,engine:'baileys',sourceRoot,targetRoot,backupRoot,backupId:randomUUID(),key:randomBytes(32),verifyFence:async()=>true,authorizeMigration:async()=>true};
  await fn(input,source);
 }finally{await rm(root,{recursive:true,force:true})}
}
test('legacy auth migration preserves original bytes and modes, publishes private verified copy and encrypted backup',()=>fixture(async(input,source)=>{
 const r=await migrateLegacyAuthProfile(input);
 assert.equal(r.verified,true);
 assert.equal(await readFile(join(source,'creds.json'),'utf8'),'synthetic auth only');
 assert.equal((await lstat(source)).mode&0o777,0o755);
 assert.equal((await lstat(join(source,'creds.json'))).mode&0o777,0o644);
 assert.equal((await lstat(r.profilePath)).mode&0o777,0o700);
 assert.equal((await lstat(join(r.profilePath,'keys'))).mode&0o777,0o700);
 assert.equal((await lstat(join(r.profilePath,'creds.json'))).mode&0o777,0o600);
 assert.equal(await readFile(join(r.profilePath,'keys','key.json'),'utf8'),'synthetic key');
 const file=join(input.backupRoot,input.backupId+'.rwauth');
 assert.equal((await verifyEncryptedAuthBackup(file,input.key)).archiveSha256,r.backupReference.split(':').at(-1));
 assert.equal(JSON.parse(await readFile(join(r.authRoot,'migration-integrity.json'),'utf8')).sourceContent.sha256,r.sourceContent.sha256);
 await assert.rejects(()=>migrateLegacyAuthProfile(input),{code:'EEXIST'});
}));
test('unapproved, unfenced, linked or oversized source is rejected without touching original',()=>fixture(async(input,source)=>{
 await assert.rejects(()=>migrateLegacyAuthProfile({...input,authorizeMigration:async()=>false}),/approval/);
 await assert.rejects(()=>migrateLegacyAuthProfile({...input,verifyFence:async()=>false}),/fence/);
 await assert.rejects(()=>migrateLegacyAuthProfile({...input,maxBytes:2}),/oversized|size limit/);
 await symlink(join(source,'creds.json'),join(source,'linked'));
 await assert.rejects(()=>migrateLegacyAuthProfile(input),/Unsafe or oversized/);
 assert.deepEqual(await readdir(input.targetRoot),[]);
 assert.deepEqual(await readdir(input.backupRoot),[]);
 assert.equal(await readFile(join(source,'creds.json'),'utf8'),'synthetic auth only');
}));
test('lost fence after copying refuses publication',()=>fixture(async(input)=>{
 let calls=0;
 await assert.rejects(()=>migrateLegacyAuthProfile({...input,verifyFence:async()=>++calls===1}),/fence/);
 assert.deepEqual(await readdir(input.targetRoot),[]);
 assert.deepEqual(await readdir(input.backupRoot),[]);
}));
