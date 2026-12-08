import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,readdir,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {createEncryptedAuthBackup,verifyEncryptedAuthBackup,restoreEncryptedAuthBackup} from './encrypted-auth-backup.mjs';
async function fixture(fn){
 const root=await mkdtemp(join(tmpdir(),'relaywa-backup-fixture-'));
 try{
  const authRoot=join(root,'auth'),backupRoot=join(root,'backup');
  await mkdir(authRoot,{mode:0o700});await mkdir(backupRoot,{mode:0o700});
  await writeFile(join(authRoot,'synthetic.json'),'synthetic-only-private-auth-fixture',{mode:0o600});
  const input={authRoot,backupRoot,backupId:randomUUID(),key:randomBytes(32),verifyFence:async()=>true};
  await fn(input,join(backupRoot,input.backupId+'.rwauth'));
 }finally{await rm(root,{recursive:true,force:true})}
}
test('authenticated encrypted backup verifies with no plaintext archive',()=>fixture(async(input,file)=>{
 const r=await createEncryptedAuthBackup(input);assert.equal(r.verified,true);
 assert.equal(r.reference,'encrypted:'+input.backupId+':'+(await verifyEncryptedAuthBackup(file,input.key)).archiveSha256);
 assert.equal((await lstat(file)).mode&0o777,0o600);
 assert.equal((await readFile(file)).includes(Buffer.from('synthetic-only-private-auth-fixture')),false);
 assert.deepEqual(await readdir(input.backupRoot),[input.backupId+'.rwauth']);
 await assert.rejects(()=>createEncryptedAuthBackup(input),{code:'EEXIST'});
 assert.equal((await verifyEncryptedAuthBackup(file,input.key)).archiveSha256,r.reference.split(':').at(-1));
}));
test('wrong key and changed ciphertext fail authentication',()=>fixture(async(input,file)=>{
 await createEncryptedAuthBackup(input);
 await assert.rejects(()=>verifyEncryptedAuthBackup(file,randomBytes(32)));
 const bytes=await readFile(file);bytes[40]^=1;await writeFile(file,bytes);
 await assert.rejects(()=>verifyEncryptedAuthBackup(file,input.key));
}));
test('missing fence and fence lost before publication leave no new archive',()=>fixture(async(input)=>{
 await assert.rejects(()=>createEncryptedAuthBackup({...input,verifyFence:async()=>false}),/Physical fence/);
 let count=0;await assert.rejects(()=>createEncryptedAuthBackup({...input,verifyFence:async()=>++count<3}),/Physical fence/);
 assert.deepEqual(await readdir(input.backupRoot),[]);
}));
test('backup limit and invalid key fail closed',()=>fixture(async(input)=>{
 await assert.rejects(()=>createEncryptedAuthBackup({...input,key:Buffer.alloc(16)}),/32-byte/);
 await assert.rejects(()=>createEncryptedAuthBackup({...input,maxBytes:8}),/size limit/);
 assert.deepEqual(await readdir(input.backupRoot),[]);
}));

test('supervised restore checks trusted archive and tree digests, preserves source and never overwrites',()=>fixture(async(input,file)=>{
 const backup=await createEncryptedAuthBackup(input);
 const restoreRoot=join(input.backupRoot,'..','restore');await mkdir(restoreRoot,{mode:0o700});
 const restoreId=randomUUID();
 const options={backupRoot:input.backupRoot,backupId:input.backupId,restoreRoot,restoreId,key:input.key,
 expectedArchiveSha256:backup.reference.split(':').at(-1),expectedManifest:backup.manifest,authorizeRecovery:async()=>true,verifyFence:async()=>true};
 await assert.rejects(()=>restoreEncryptedAuthBackup({...options,authorizeRecovery:async()=>false}),/not authorized/);
 await assert.rejects(()=>restoreEncryptedAuthBackup({...options,expectedArchiveSha256:'0'.repeat(64)}),/digest does not match/);
 await assert.rejects(()=>restoreEncryptedAuthBackup({...options,expectedManifest:{...backup.manifest,sha256:'0'.repeat(64)}}),/tree integrity mismatch/);
 assert.deepEqual(await readdir(restoreRoot),[]);
 const restored=await restoreEncryptedAuthBackup(options);
 assert.equal(restored.verified,true);assert.deepEqual(restored.manifest,backup.manifest);
 assert.equal(await readFile(join(restored.profilePath,'synthetic.json'),'utf8'),'synthetic-only-private-auth-fixture');
 assert.equal(await readFile(join(input.authRoot,'synthetic.json'),'utf8'),'synthetic-only-private-auth-fixture');
 await assert.rejects(()=>restoreEncryptedAuthBackup(options),{code:'EEXIST'});
 assert.equal(await readFile(join(restored.profilePath,'synthetic.json'),'utf8'),'synthetic-only-private-auth-fixture');
 const bytes=await readFile(file);bytes[40]^=1;await writeFile(file,bytes);
 await assert.rejects(()=>restoreEncryptedAuthBackup({...options,restoreId:randomUUID()}));
 assert.deepEqual(await readdir(restoreRoot),[restoreId]);
}));
