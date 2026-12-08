import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {provisionTargetCredentials,prepareTargetManifest} from './provision-fenced-target.mjs';
test('private target credentials and manifest bind unique instance and transferred auth directory',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-target-provision-'));
 try{
  const controlRoot=join(root,'control'),hostRoot=join(root,'auth');
  await mkdir(controlRoot,{mode:0o700});await mkdir(hostRoot,{mode:0o700});
  const instanceId=randomUUID(),id=randomUUID(),authRoot=join(hostRoot,randomUUID());
  await mkdir(authRoot,{mode:0o700});await mkdir(join(authRoot,id),{mode:0o700});
  await writeFile(join(authRoot,id,'fixture.json'),'synthetic');
  let enrolled;
  const options={controlRoot,instanceId,workerId:'standby',dispatchPort:39445,apiUrl:'https://example.invalid',verifyFence:async()=>true,enroll:async input=>{enrolled=input;return {committed:true}}};
  await assert.rejects(()=>provisionTargetCredentials({...options,verifyFence:async()=>false}),/fence/);
  const result=await provisionTargetCredentials(options);
  const dir=result.controlDirectory;
  const callback=await readFile(join(dir,'callback.token'),'utf8'),dispatch=await readFile(join(dir,'dispatch.token'),'utf8');
  assert.notEqual(callback,dispatch);assert.equal(enrolled.tokenSha256,createHash('sha256').update(callback).digest('hex'));
  assert.equal((await lstat(join(dir,'callback.token'))).mode&0o777,0o600);
  await assert.rejects(()=>provisionTargetCredentials(options),{code:'EEXIST'});
  const prepare={...options,manifest:[{id,organization_id:randomUUID(),worker_id:'standby',ownership_instance_id:instanceId,ownership_epoch:'2',engine:'baileys',status:'reconnecting',authRoot}],authMounts:{baileys:{hostRoot,containerRoot:'/data/fenced-auth/baileys'}},verifyRoute:async()=>true};
  await assert.rejects(()=>prepareTargetManifest({...prepare,verifyRoute:async()=>false}),/route/);
  await assert.rejects(()=>prepareTargetManifest({...prepare,manifest:[{...prepare.manifest[0],ownership_instance_id:randomUUID()}]}),/binding/);
  const ready=await prepareTargetManifest(prepare);
  const manifest=JSON.parse(await readFile(ready.manifestPath,'utf8'));
  assert.equal(manifest.sessions[0].authRoot,'/data/fenced-auth/baileys/'+authRoot.split('/').at(-1));
  assert.equal(manifest.callbackTokenFile,'/run/relaywa-instance/callback.token');
  assert.ok(!JSON.stringify(manifest).includes(callback));assert.ok(!JSON.stringify(manifest).includes(dispatch));
  await assert.rejects(()=>prepareTargetManifest(prepare),{code:'EEXIST'});
 }finally{await rm(root,{recursive:true,force:true})}
});
