import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createDedicatedStoppedTarget} from './create-dedicated-stopped-target.mjs';
import {buildStoppedRuntimeSpec,verifyStoppedRuntimeSpec} from './stopped-runtime-spec.mjs';
test('stopped runtime spec separates mounts and rejects unsafe inspection drift',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-runtime-spec-'));
 try{
  const [workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,oldAuth]=['code','deps','control','baileys','chromium','old'].map(n=>join(root,n));
  for(const p of [workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,oldAuth])await mkdir(p,{mode:0o700});
  for(const n of ['callback.token','dispatch.token','provision.json'])await writeFile(join(controlDirectory,n),'synthetic',{mode:0o600});
  await writeFile(join(workerSource,'run-fenced-standby.js'),'// synthetic');
  const instanceId=randomUUID(),name='relaywa-fenced-'+instanceId,image='sha256:'+'a'.repeat(64);
  const options={name,image,instanceId,workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,excludedRoots:[oldAuth],dispatchPort:39445};
  const spec=await buildStoppedRuntimeSpec(options);
  assert.equal(spec.args[0],'create');assert.ok(spec.args.includes('--restart=no'));assert.ok(!spec.args.includes('synthetic'));
  await assert.rejects(()=>buildStoppedRuntimeSpec({...options,baileysRoot:oldAuth}),/overlaps/);
  await assert.rejects(()=>buildStoppedRuntimeSpec({...options,image:'latest'}),/Immutable/);
  const actual={Name:'/'+name,Image:image,Id:'b'.repeat(64),State:{Status:'created',Running:false,Pid:0,Restarting:false},HostConfig:{RestartPolicy:{Name:'no'},NetworkMode:'host',AutoRemove:false,Privileged:false},Config:{Labels:{'relaywa.instance':instanceId,'relaywa.runtime':'fenced'},Entrypoint:['node'],Cmd:['/opt/worker/run-fenced-standby.js','/run/relaywa-instance/manifest.json']},Mounts:spec.mounts.map(m=>({Type:'bind',Source:m.source,Destination:m.target,RW:m.rw}))};
  assert.equal(verifyStoppedRuntimeSpec(spec,actual).verified,true);
  const calls=[];
  const args={specInput:options,verifyHostLock:async()=>true,authorizeProvision:async()=>true,execute:async a=>{calls.push(a[0]);if(a[0]==='create')return actual.Id;if(a[0]==='inspect')return JSON.stringify(actual);throw Error('Unexpected Docker operation')}};
  await assert.rejects(()=>createDedicatedStoppedTarget({...args,authorizeProvision:async()=>false}),/approval/);
  assert.deepEqual(calls,[]);
  const result=await createDedicatedStoppedTarget(args);
  assert.equal(result.started,false);assert.equal(result.containerId,actual.Id);assert.deepEqual(calls,['create','inspect']);
  await assert.rejects(()=>createDedicatedStoppedTarget({...args,execute:async a=>a[0]==='create'?actual.Id:JSON.stringify({...actual,State:{...actual.State,Running:true}})}),/stopped/);
  assert.throws(()=>verifyStoppedRuntimeSpec(spec,{...actual,State:{...actual.State,Running:true}}),/stopped/);
  assert.throws(()=>verifyStoppedRuntimeSpec(spec,{...actual,Mounts:actual.Mounts.map((m,i)=>i===0?{...m,RW:true}:m)}),/mount mismatch/);
 }finally{await rm(root,{recursive:true,force:true})}
});
