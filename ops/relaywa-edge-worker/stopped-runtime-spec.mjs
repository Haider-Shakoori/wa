// Render and verify an explicit stopped-container creation specification.
// This module never executes Docker commands. No real credentials in args.
// Use a reviewed immutable image with its production dependencies intact.
import {lstat,realpath} from 'node:fs/promises';
import {resolve,isAbsolute,relative,join} from 'node:path';
const check=(ok,m)=>{if(!ok)throw Error(m)};
const within=(a,b)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('../'))};
async function dir(p,privateDir){
 check(typeof p==='string'&&isAbsolute(p)&&resolve(p)===p&&await realpath(p)===p&&!p.includes(','),'Invalid mount path');
 const s=await lstat(p);check(s.isDirectory(),'Mount must be a directory');
 if(privateDir)check((s.mode&0o077)===0&&(typeof process.getuid!=='function'||s.uid===process.getuid()),'Private owned mount required');
 return p;
}
export async function buildStoppedRuntimeSpec({name,image,instanceId,workerSource,workerDependencies,controlDirectory,baileysRoot,chromiumRoot,excludedRoots,dispatchPort,dynamicAdmission=false}){
 check(/^relaywa-fenced-[a-f0-9-]{36}$/.test(name)&&name==='relaywa-fenced-'+instanceId&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(instanceId),'Invalid dedicated runtime name');
 check(/^sha256:[a-f0-9]{64}$/.test(image),'Immutable image ID required');
 check(Number.isInteger(dispatchPort)&&dispatchPort>=1024&&dispatchPort<=65535,'Invalid dispatch port');
 check(typeof dynamicAdmission==='boolean','Explicit dynamic admission flag required');
 const code=await dir(workerSource,false),control=await dir(controlDirectory,true),baileys=await dir(baileysRoot,true),chromium=await dir(chromiumRoot,true);
 check(Array.isArray(excludedRoots)&&excludedRoots.length>0,'Explicit existing runtime auth roots required');
 const dependencies=await dir(workerDependencies,false);
 const roots=[code,dependencies,control,baileys,chromium];
 for(let i=0;i<roots.length;i++)for(let j=i+1;j<roots.length;j++)check(!within(roots[i],roots[j])&&!within(roots[j],roots[i]),'Overlapping runtime mounts');
 for(const excluded of excludedRoots){
  const p=await realpath(excluded);
  for(const root of roots)check(!within(p,root)&&!within(root,p),'Runtime mount overlaps existing authentication state');
 }
 for(const name of ['callback.token','dispatch.token','provision.json']){
  const p=join(control,name),s=await lstat(p);
  check(s.isFile()&&s.nlink===1&&(s.mode&0o077)===0&&await realpath(p)===p,'Private provisioning file missing');
 }
 check((await lstat(join(code,'run-fenced-standby.js'))).isFile(),'Staged runtime entrypoint missing');
 const mounts=[
  {source:code,target:'/opt/worker',rw:false},
  {source:dependencies,target:'/opt/worker/node_modules',rw:false},
  {source:control,target:'/run/relaywa-instance',rw:false},
  {source:baileys,target:'/data/fenced-auth/baileys',rw:true},
  {source:chromium,target:'/data/fenced-auth/chromium',rw:true}
 ];
 const args=['create','--name',name,'--restart=no','--network=host','--init','--label','relaywa.runtime=fenced','--label','relaywa.instance='+instanceId,'--env','FENCED_RUNTIME_ENABLED=true','--env','NODE_ENV=production','--env','SAFE_OUTBOUND_RETRIES_ENABLED=true','--workdir','/app','--entrypoint','node'];
 if(dynamicAdmission)args.push('--env','FENCED_DYNAMIC_ADMISSION_ENABLED=true');
 for(const m of mounts)args.push('--mount','type=bind,source='+m.source+',target='+m.target+(m.rw?'':',readonly'));
 args.push(image,'/opt/worker/run-fenced-standby.js','/run/relaywa-instance/manifest.json');
 return Object.freeze({name,image,instanceId,dispatchPort,dynamicAdmission,mounts:Object.freeze(mounts.map(Object.freeze)),args:Object.freeze(args)});
}
// Inspect output must be filtered by the privileged launcher; do not log
// raw Docker inspection or environment values.
export function verifyStoppedRuntimeSpec(spec,actual){
 check(actual?.Name==='/'+spec.name&&actual.Image===spec.image&&/^[a-f0-9]{64}$/.test(actual.Id),'Container identity mismatch');
 check(actual.State?.Status==='created'&&actual.State.Running===false&&actual.State.Pid===0&&actual.State.Restarting===false,'Runtime is not newly created and stopped');
 check(actual.HostConfig?.RestartPolicy?.Name==='no'&&actual.HostConfig.NetworkMode==='host'&&actual.HostConfig.AutoRemove===false&&actual.HostConfig.Privileged===false,'Unexpected runtime host configuration');
 check(actual.Config?.Labels?.['relaywa.instance']===spec.instanceId&&actual.Config.Labels['relaywa.runtime']==='fenced','Instance labels mismatch');
 check(JSON.stringify(actual.Config.Entrypoint)===JSON.stringify(['node'])&&JSON.stringify(actual.Config.Cmd)===JSON.stringify(['/opt/worker/run-fenced-standby.js','/run/relaywa-instance/manifest.json']),'Runtime entrypoint mismatch');
 check(Array.isArray(actual.Mounts)&&actual.Mounts.length===spec.mounts.length&&spec.mounts.every(m=>actual.Mounts.some(a=>a.Type==='bind'&&a.Source===m.source&&a.Destination===m.target&&a.RW===m.rw)),'Runtime mount mismatch');
 return {verified:true,containerId:actual.Id};
}
