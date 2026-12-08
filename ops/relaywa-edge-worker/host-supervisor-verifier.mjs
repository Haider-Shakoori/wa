// Independent supervisor verification for an explicitly audited topology.
// A private operator attestation identifies the *complete* set of external
// supervisors. This verifier checks that every listed systemd unit is masked
// and inactive. It does not infer the absence of cron, watchdogs or other
// launchers from Docker state alone.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {open,lstat,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {resolve,isAbsolute,dirname} from 'node:path';
const run=promisify(execFile);
const check=(v,m)=>{if(!v)throw Error(m)};
export async function readPrivateHostRecord(path){
 check(typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&await realpath(path)===path,'Host record path not trusted');
 const parent=dirname(path),dir=await lstat(parent);
 check(await realpath(parent)===parent&&dir.isDirectory()&&(dir.mode&0o077)===0&&(typeof process.getuid!=='function'||dir.uid===process.getuid()),'Host record directory not trusted');
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const s=await fd.stat();
  check(s.isFile()&&s.nlink===1&&(s.mode&0o077)===0&&s.size>0&&s.size<=65536&&(typeof process.getuid!=='function'||s.uid===process.getuid()),'Host record not trusted');
  return JSON.parse(await fd.readFile('utf8'));
 }finally{await fd.close()}
}
export function createSupervisorVerifier({attestationPath,readRecord=()=>readPrivateHostRecord(attestationPath),now=Date.now,execute=async args=>(await run('/usr/bin/systemctl',args,{timeout:5000,maxBuffer:65536})).stdout}){
 return async function verifySupervisors(incident,plan,{source,target}){
  const denied={sourceRestartBlocked:false,targetStartBlocked:false,inventoryVerified:false};
  try{
   const a=await readRecord(),t=now();
   check(a?.version===1&&a.sourceContainerId===source.id&&a.targetContainerId===target.id&&a.sourceInstance===plan.sourceInstance&&a.targetInstance===plan.targetInstance,'Supervisor inventory binding mismatch');
   check(a.inventoryReviewed===true&&a.externalLaunchersDisabled===true&&a.exclusiveDockerAuthorityVerified===true&&typeof a.reviewReference==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(a.reviewReference),'Independent supervisor audit required');
   check(Number.isFinite(a.reviewedAt)&&Number.isFinite(a.expiresAt)&&a.reviewedAt<=t&&t<a.expiresAt&&a.expiresAt-a.reviewedAt<=3600000,'Supervisor attestation expired');
   check(Array.isArray(a.maskedUnits)&&a.maskedUnits.length<=32&&new Set(a.maskedUnits).size===a.maskedUnits.length,'Invalid supervisor unit inventory');
   for(const unit of a.maskedUnits){
    check(typeof unit==='string'&&/^[A-Za-z0-9_.@:-]{1,160}\.(service|timer|path|socket)$/.test(unit),'Invalid supervisor unit');
    const output=await execute(['show','--property=LoadState,UnitFileState,ActiveState,SubState','--',unit]);
    const fields=Object.fromEntries(output.trim().split('\n').map(s=>s.split('=')));
    check(fields.LoadState==='masked'&&['masked','masked-runtime'].includes(fields.UnitFileState)&&fields.ActiveState==='inactive'&&fields.SubState==='dead','Supervisor not masked and stopped');
   }
   return {sourceRestartBlocked:true,targetStartBlocked:true,inventoryVerified:true};
  }catch{return denied}
 };
}
