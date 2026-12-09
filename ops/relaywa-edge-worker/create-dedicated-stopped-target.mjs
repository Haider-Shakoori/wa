// Stage private empty roots and a stopped target only after an explicit
// operator-approved provisioning transaction. No live source auth mounts.
import {buildStoppedRuntimeSpec,verifyStoppedRuntimeSpec} from './stopped-runtime-spec.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const check=(v,m)=>{if(!v)throw Error(m)};
export async function createDedicatedStoppedTarget({specInput,verifyHostLock,authorizeProvision,execute=async args=>(await run('/usr/bin/docker',args,{timeout:15000,maxBuffer:1024*1024})).stdout}){
 check(typeof verifyHostLock==='function'&&typeof authorizeProvision==='function','Provisioning approval and host lock required');
 const spec=await buildStoppedRuntimeSpec(specInput);
 const verify=async()=>{check(await verifyHostLock()===true&&await authorizeProvision({instanceId:spec.instanceId,name:spec.name,image:spec.image,dispatchPort:spec.dispatchPort})===true,'Target provisioning approval or lock missing')};
 await verify();
 // Use only create, never run/start/restart. A name conflict or uncertain
 // Docker response requires inspection, not a retry or container deletion.
 const id=(await execute([...spec.args])).trim();
 check(/^[a-f0-9]{64}$/.test(id),'Target creation response uncertain');
 await verify();
 // Only inspect the fields needed to verify the spec, not environment values.
 const format='{"Id":{{json .Id}},"Name":{{json .Name}},"Image":{{json .Image}},"State":{{json .State}},"HostConfig":{"RestartPolicy":{{json .HostConfig.RestartPolicy}},"NetworkMode":{{json .HostConfig.NetworkMode}},"AutoRemove":{{json .HostConfig.AutoRemove}},"Privileged":{{json .HostConfig.Privileged}}},"Config":{"Labels":{{json .Config.Labels}},"Entrypoint":{{json .Config.Entrypoint}},"Cmd":{{json .Config.Cmd}}},"Mounts":{{json .Mounts}}}';
 const actual=JSON.parse(await execute(['inspect','--type','container','--format',format,id]));
 check(actual.Id===id,'Created target identity changed');
 const verified=verifyStoppedRuntimeSpec(spec,actual);
 await verify();
 return Object.freeze({verified:verified.verified,containerId:id,name:spec.name,instanceId:spec.instanceId,started:false});
}
