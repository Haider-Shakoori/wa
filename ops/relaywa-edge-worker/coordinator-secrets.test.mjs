import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,chmod,symlink,rm,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateBackupKey,loadBackupKey,loadCoordinatorDatabaseCredential} from './coordinator-secrets.mjs';
test('coordinator secrets are private, exclusive and escrow-gated',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-secret-fixture-'));
 try{
  const args={directory:root,keyReference:'test-key-v1',authorize:async()=>true,verifyHostLock:async()=>true};
  await assert.rejects(()=>generateBackupKey({...args,authorize:async()=>false}),/approval/);
  const r=await generateBackupKey(args);
  assert.deepEqual(r,{keyReference:'test-key-v1',created:true,escrowVerified:false});
  assert.equal((await lstat(join(root,'test-key-v1.key'))).mode&0o777,0o600);
  await assert.rejects(()=>generateBackupKey(args),{code:'EEXIST'});
  await assert.rejects(()=>loadBackupKey({...args,verifyEscrow:async()=>false}),/escrow/);
  const key=await loadBackupKey({...args,verifyEscrow:async()=>true});assert.equal(key.length,32);key.fill(0);
  await chmod(join(root,'test-key-v1.key'),0o644);
  await assert.rejects(()=>loadBackupKey({...args,verifyEscrow:async()=>true}),/credential file/);
  await symlink(join(root,'test-key-v1.key'),join(root,'linked.key'));
  await assert.rejects(()=>loadBackupKey({...args,keyReference:'linked',verifyEscrow:async()=>true}));
  const expected={user:'relaywa_failover_coordinator',host:'127.0.0.1',port:5432,database:'fixture'};
  const credentialPath=join(root,'db.json');
  await writeFile(credentialPath,JSON.stringify({...expected,password:'synthetic-fixture-password-only-123456'}),{mode:0o600});
  const db=await loadCoordinatorDatabaseCredential({credentialPath,expected});assert.equal(db.user,expected.user);
  await assert.rejects(()=>loadCoordinatorDatabaseCredential({credentialPath,expected:{...expected,database:'other'}}),/identity mismatch/);
 }finally{await rm(root,{recursive:true,force:true})}
});
