// Linux host-wide exclusive lock. All privileged launch/fence operations must
// share this lock. The directory must be controlled by the coordinator user.
import {constants} from 'node:fs';
import {open,lstat,realpath} from 'node:fs/promises';
import {resolve,dirname,isAbsolute} from 'node:path';
import {spawn} from 'node:child_process';

export function createHostLock(path){
 if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path)throw Error('Invalid host lock path');
 let active=null;
 async function verify(){
  if(!active)return false;
  try{
   const [fdStat,pathStat]=await Promise.all([active.stat(),lstat(path)]);
   return pathStat.isFile()&&fdStat.dev===pathStat.dev&&fdStat.ino===pathStat.ino&&pathStat.nlink===1&&(pathStat.mode&0o077)===0;
  }catch{return false}
 }
 return Object.freeze({
  verify,
  async withHostLock(fn){
   if(active)return {action:'hold',reason:'lock-busy'};
   const parent=dirname(path),st=await lstat(parent);
   if(await realpath(parent)!==parent||!st.isDirectory()||(st.mode&0o077)!==0||typeof process.getuid==='function'&&st.uid!==process.getuid())throw Error('Host lock directory not trusted');
   const fd=await open(path,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
   try{
    const file=await fd.stat();
    if(!file.isFile()||file.nlink!==1||(file.mode&0o077)!==0||typeof process.getuid==='function'&&file.uid!==process.getuid())throw Error('Host lock file not trusted');
    // flock operates on the inherited open file description. The parent
    // keeps that description open after the helper exits, retaining the lock.
    const status=await new Promise((ok,fail)=>{
     const child=spawn('/usr/bin/flock',['-n','-E','75','3'],{stdio:['ignore','ignore','ignore',fd.fd]});
     child.once('error',fail);child.once('exit',(code,signal)=>signal?fail(Error('Host lock helper interrupted')):ok(code));
    });
    if(status===75)return {action:'hold',reason:'lock-busy'};
    if(status!==0)throw Error('Host lock acquisition failed');
    active=fd;
    if(!await verify())throw Error('Host lock identity changed');
    return await fn();
   }finally{
    if(active===fd)active=null;
    await fd.close();
   }
  }
 });
}
