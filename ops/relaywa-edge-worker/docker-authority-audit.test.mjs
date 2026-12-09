import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {inspectDockerAuthority} from './docker-authority-audit.mjs';
test('Docker authority inspection reports unsafe permissions and cannot independently approve activation',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-docker-audit-'));
 const socketPath=join(root,'docker.sock'),server=createServer();
 try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socketPath,resolve)});
  const execute=async(file,args)=>{
   if(file.endsWith('getfacl'))return 'user::rw-\ngroup::---\nother::---\n';
   if(file.endsWith('ss'))return '';
   if(args[0]==='ps')return 'a'.repeat(12);
   if(args[0]==='inspect')return '[]';
   throw Error('Unexpected inspection');
  };
  await chmod(socketPath,0o660);
  const args={socketPath,coordinatorUid:process.getuid(),execute};
  assert.ok((await inspectDockerAuthority(args)).blockers.includes('DOCKER_SOCKET_NOT_COORDINATOR_ONLY'));
  await chmod(socketPath,0o600);
  const clean=await inspectDockerAuthority(args);
  assert.equal(clean.localChecksPassed,true);assert.equal(clean.exclusiveDockerAuthorityVerified,false);
  const exposed=await inspectDockerAuthority({...args,execute:async(file,a)=>a[0]==='inspect'?JSON.stringify([{Source:root}]):execute(file,a)});
  assert.ok(exposed.blockers.includes('DOCKER_SOCKET_ACCESSIBLE_FROM_CONTAINER'));
 }finally{await new Promise(r=>server.close(r));await rm(root,{recursive:true,force:true})}
});
