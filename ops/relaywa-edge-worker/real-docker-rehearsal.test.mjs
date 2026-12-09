// Real Docker smoke test: only disposable GitHub-hosted CI containers.
// No credentials, WhatsApp sockets, production paths, or database writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,readFile,rm,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,randomBytes} from 'node:crypto';
import {createHostLock} from './host-failover-lock.mjs';
import {createDockerFence} from './docker-fence.mjs';
import {createEncryptedAuthBackup,restoreEncryptedAuthBackup} from './encrypted-auth-backup.mjs';
import {createDedicatedStoppedTarget} from './create-dedicated-stopped-target.mjs';
import {moveColdAuthState} from './cold-auth-handoff.mjs';
const run=promisify(execFile);
const docker=async args=>(await run('docker',args,{timeout:90000,maxBuffer:1024*1024})).stdout.trim();
const enabled=process.env.RELAYWA_REAL_DOCKER_REHEARSAL==='true'&&process.env.GITHUB_ACTIONS==='true'&&process.env.RUNNER_ENVIRONMENT==='github-hosted';
test('disposable real Docker cold handoff, encrypted restore, and pinned target launch',{skip:!enabled,timeout:180000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-docker-drill-'));
 const prefix='relaywa-ci-'+randomUUID();
 const sourceRoot=join(root,'source'),targetRoot=join(root,'target'),backupRoot=join(root,'backup'),restoreRoot=join(root,'restore');
 const sessionId=randomUUID(),handoffId=randomUUID(),incidentId=randomUUID();
 const sourceInstance=randomUUID(),targetInstance=randomUUID();
 const key=randomBytes(32);
 const names=[prefix+'-source',prefix+'-target'];
 try{
  for(const p of [sourceRoot,targetRoot,backupRoot,restoreRoot])await mkdir(p,{mode:0o700});
  const profile=join(sourceRoot,sessionId);await mkdir(profile,{mode:0o700});
  await writeFile(join(profile,'fixture.txt'),'synthetic-profile',{mode:0o600});
  const image=await docker(['image','inspect','alpine:3.22','--format','{{.Id}}']);
  const source={name:names[0],id:await docker(['create','--name',names[0],'--network','none','--restart=no',image,'sh','-c','exit 0'])};
  const target={name:names[1],id:await docker(['create','--name',names[1],'--network','none','--restart=no','--mount','type=bind,source='+targetRoot+',target=/fixture,readonly',image,'sleep','120'])};
  await docker(['start','-a',source.id]);
  const lock=createHostLock(join(root,'host.lock'));
  const plan={sourceInstance,targetInstance};
  await lock.withHostLock(async()=>{
   // In this disposable topology the test owns both containers and there
   // are no external supervisors. Production must prove this separately.
   const fence=createDockerFence({source,target,verifyHostLock:()=>lock.verify(),verifySupervisors:async()=>({sourceRestartBlocked:true,targetStartBlocked:true,inventoryVerified:true})});
   await fence.establishFence(incidentId,plan);
   const verifyFence=async()=>Boolean(await fence.verifyFence(incidentId,plan));
   const backupId=randomUUID();
   const backup=await createEncryptedAuthBackup({authRoot:profile,backupRoot,backupId,key,verifyFence});
   const restored=await restoreEncryptedAuthBackup({backupRoot,backupId,restoreRoot,restoreId:randomUUID(),key,expectedArchiveSha256:backup.reference.split(':').at(-1),expectedManifest:backup.manifest,authorizeRecovery:async()=>true,verifyFence});
   assert.equal(await readFile(join(restored.profilePath,'fixture.txt'),'utf8'),'synthetic-profile');
   const moved=await moveColdAuthState({handoffId,sessionId,sourceWorker:'fixture-source',targetWorker:'fixture-target',sourceEpoch:'1',engine:'baileys',sourceRoot,targetRoot,verifyFence:async()=>{
    const p=await fence.verifyFence(incidentId,plan);
    return {handoffId,sourceStopped:p.sourceStopped,sourceRestartBlocked:p.sourceRestartBlocked,targetStopped:p.targetRuntimeStopped,exclusiveLockHeld:p.exclusiveLockHeld};
   }});
   assert.equal(moved.authReference,'cold-move:'+handoffId+':'+backup.manifest.sha256);
   await assert.rejects(()=>lstat(profile),{code:'ENOENT'});
   await fence.startFencedTarget(incidentId,plan);
   assert.equal(await docker(['exec',target.id,'cat','/fixture/'+handoffId+'/'+sessionId+'/fixture.txt']),'synthetic-profile');
   assert.equal(await fence.verifySourceStillFenced(incidentId,plan),true);
   await assert.rejects(()=>fence.verifyFence(incidentId,plan),/not verified/);
  });
 }finally{
  for(const name of names)await docker(['rm','-f',name]).catch(()=>{});
  key.fill(0);await rm(root,{recursive:true,force:true});
 }
});

test('dedicated target provisioning creates a stopped container with isolated mounts',{skip:!enabled,timeout:180000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-docker-provision-'));
 const instanceId=randomUUID(),name='relaywa-fenced-'+instanceId;
 try{
  const [workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,legacyRoot]=['code','deps','control','baileys','chromium','legacy'].map(n=>join(root,n));
  for(const dir of [workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,legacyRoot])await mkdir(dir,{mode:0o700});
  await writeFile(join(workerSource,'run-fenced-standby.js'),'// fixture only',{mode:0o600});
  for(const n of ['callback.token','dispatch.token','provision.json'])await writeFile(join(controlDirectory,n),'synthetic-not-live',{mode:0o600});
  const image=await docker(['image','inspect','alpine:3.22','--format','{{.Id}}']);
  const lock=createHostLock(join(root,'provision.lock'));
  const result=await lock.withHostLock(()=>createDedicatedStoppedTarget({
   specInput:{name,image,instanceId,workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,excludedRoots:[legacyRoot],dispatchPort:39445},
   verifyHostLock:()=>lock.verify(),authorizeProvision:async()=>true,execute:docker
  }));
  assert.equal(result.verified,true);assert.equal(result.started,false);
  assert.equal(await docker(['inspect','--format','{{.State.Status}}',result.containerId]),'created');
  assert.equal(await docker(['inspect','--format','{{.HostConfig.RestartPolicy.Name}}',result.containerId]),'no');
 }finally{await docker(['rm','-f',name]).catch(()=>{});await rm(root,{recursive:true,force:true})}
});
