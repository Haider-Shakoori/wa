// Staged Docker fencing adapter. No entry point, scheduler, or default
// production container IDs. A privileged coordinator supplies a fixed
// inventory, exclusive host lock, and independent supervisor verification.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const validId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const validName=name=>typeof name==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(name);
const format='[{{json .Id}},{{json .Name}},{{json .State}},{{json .HostConfig.RestartPolicy}},{{json .HostConfig.AutoRemove}},{{json .Config.Labels}}]';
export function createDockerFence({source,target,verifyHostLock,verifySupervisors,execute=async args=>(await run('/usr/bin/docker',args,{timeout:10000,maxBuffer:1024*1024})).stdout}){
 check(validId(source?.id)&&validId(target?.id)&&source.id!==target.id&&validName(source.name)&&validName(target.name)&&source.name!==target.name,'Invalid pinned Docker inventory');
 check(typeof verifyHostLock==='function'&&typeof verifySupervisors==='function','Independent host lock and supervisor verification required');
 const src=Object.freeze({...source}),dst=Object.freeze({...target});
 // Query only necessary fields, never inspect environment or mount secrets.
 async function inspect(container){
  // JSON array makes labels and state safe to parse without shell evaluation.
  const raw=await execute(['inspect','--type','container','--format',format,container.id]);
  const [id,name,state,restart,autoRemove,labels]=JSON.parse(raw);
  check(id===container.id&&name==='/'+container.name,'Pinned container identity changed');
  check(autoRemove===false&&!labels?.['com.docker.swarm.service.name']&&!labels?.['com.docker.compose.project'],'Unmanaged standalone container required');
  check(state&&restart&&typeof restart.Name==='string','Incomplete container inspection');
  return {state,restart:restart.Name};
 }
 const stopped=s=>['exited','created'].includes(s.state.Status)&&s.state.Running===false&&s.state.Restarting===false&&s.state.Pid===0;
 async function guard(incident,plan){
  check(typeof incident==='string'&&incident.length>0&&plan?.sourceInstance&&plan?.targetInstance,'Missing incident binding');
  check(await verifyHostLock(incident,plan)===true,'Exclusive host lock not verified');
  const supervisors=await verifySupervisors(incident,plan,{source:src,target:dst});
  check(supervisors?.sourceRestartBlocked===true&&supervisors?.targetStartBlocked===true&&supervisors?.inventoryVerified===true,'External supervisor fence not verified');
 }
 async function verifyFence(incident,plan){
  await guard(incident,plan);
  const a=await inspect(src),b=await inspect(dst);
  await guard(incident,plan);
  check(stopped(a)&&stopped(b)&&a.restart==='no'&&b.restart==='no','Docker process or restart fence not verified');
  return {incidentId:incident,sourceStopped:true,sourceRestartBlocked:true,targetRuntimeStopped:true,exclusiveLockHeld:true};
 }
 return Object.freeze({
  async establishFence(incident,plan){
   await guard(incident,plan);
   const a=await inspect(src),b=await inspect(dst);
   // Do not kill a live or partitioned source. The standby here is the
   // dedicated stopped runtime, NOT the heartbeat-only service.
   check(stopped(a)&&stopped(b),'Source and target runtimes must already be stopped');
   if(a.restart!=='no')await execute(['update','--restart=no',src.id]);
   await guard(incident,plan);
   if(b.restart!=='no')await execute(['update','--restart=no',dst.id]);
   return verifyFence(incident,plan);
  },
  verifyFence,
  // Launch only the pinned, pre-provisioned replacement, after the caller
  // has committed transfer and granted the recovery lease. The host lock
  // and independent supervisor fences remain in force. No fallback start.
  async startFencedTarget(incident,plan){
   await verifyFence(incident,plan);
   await execute(['start',dst.id]);
   const a=await inspect(src),b=await inspect(dst);
   await guard(incident,plan);
   check(stopped(a)&&a.restart==='no'&&b.restart==='no'&&b.state.Status==='running'&&b.state.Running===true&&b.state.Restarting===false&&Number.isInteger(b.state.Pid)&&b.state.Pid>0,'Target start or source fence not verified');
   return {started:true};
  },
  async verifySourceStillFenced(incident,plan){
   await guard(incident,plan);
   const a=await inspect(src);
   return stopped(a)&&a.restart==='no';
  }
 });
}
