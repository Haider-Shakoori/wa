// Conservative read-only Docker authority evidence. This is a necessary
// check, not proof that root or an external administrator cannot bypass it.
// No permission changes, service restart, or Docker mutation.
import {lstat,realpath} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
export async function inspectDockerAuthority({socketPath='/var/run/docker.sock',coordinatorUid=0,execute=async (file,args)=>(await run(file,args,{timeout:5000,maxBuffer:1024*1024})).stdout}={}){
 const blockers=[];
 try{
  const path=await realpath(socketPath),s=await lstat(path);
  if(!s.isSocket()||s.uid!==coordinatorUid||(s.mode&0o077)!==0)blockers.push('DOCKER_SOCKET_NOT_COORDINATOR_ONLY');
  // getfacl can reveal named ACL grants not apparent from group membership.
  // Missing ACL tooling is explicitly unverified, never success.
  try{
   const acl=await execute('/usr/bin/getfacl',['-cp',path]);
   if(acl.split('\n').some(line=>/^(user|group):[^:]+:/.test(line)))blockers.push('NAMED_DOCKER_SOCKET_ACL');
  }catch{blockers.push('DOCKER_SOCKET_ACL_UNVERIFIED')}
  const listeners=await execute('/usr/bin/ss',['-ltnH','( sport = :2375 or sport = :2376 )']);
  if(listeners.trim())blockers.push('DOCKER_TCP_LISTENER_PRESENT');
  const ids=(await execute('/usr/bin/docker',['ps','-aq'])).trim().split(/\s+/).filter(Boolean);
  for(const id of ids){
   if(!/^[a-f0-9]{12,64}$/.test(id))throw Error('Unexpected container identity');
   const mounts=JSON.parse(await execute('/usr/bin/docker',['inspect','--format','{{json .Mounts}}',id]));
   if(!Array.isArray(mounts))throw Error('Invalid mount inventory');
   for(const m of mounts){
    if(typeof m.Source!=='string')continue;
    // A broader bind such as /run or / may also expose the socket.
    let source;try{source=await realpath(m.Source)}catch{continue}
    if(source===path||path.startsWith(source.endsWith('/')?source:source+'/')){blockers.push('DOCKER_SOCKET_ACCESSIBLE_FROM_CONTAINER');break}
   }
  }
 }catch{blockers.push('DOCKER_AUTHORITY_INSPECTION_FAILED')}
 return Object.freeze({localChecksPassed:blockers.length===0,exclusiveDockerAuthorityVerified:false,blockers:Object.freeze([...new Set(blockers)]),requiresIndependentAdminReview:true});
}
