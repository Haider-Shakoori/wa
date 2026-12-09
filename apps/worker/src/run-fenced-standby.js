// Explicit replacement entry point. NOT used by the default worker startup.
// A trusted host coordinator must supply the private manifest and tokens.
import {constants} from 'node:fs';
import {open,realpath} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {startFencedStandbyRuntime} from './fenced-standby-runtime.js';
import {startFencedDispatch} from './fenced-direct-dispatch.js';

async function privateText(path,maxBytes){
 if(typeof path!=='string'||!isAbsolute(path)||await realpath(path)!==resolve(path))throw Error('Invalid private file path');
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const stat=await fd.stat();
  if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.size>maxBytes||stat.size<1||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw Error('Private file permission or size rejected');
  return await fd.readFile('utf8');
 }finally{await fd.close()}
}
async function main(){
 if(process.env.FENCED_RUNTIME_ENABLED!=='true'||process.argv.length!==3)throw Error('Replacement runtime not explicitly enabled');
 const manifest=JSON.parse(await privateText(process.argv[2],1024*1024));
 if(manifest.version!==1||!Number.isInteger(manifest.dispatchPort)||manifest.dispatchPort<1024||manifest.dispatchPort>65535)throw Error('Invalid recovery manifest');
 const token=(await privateText(manifest.callbackTokenFile,256)).trim();
 const secret=(await privateText(manifest.dispatchTokenFile,256)).trim();
 if(token===secret)throw Error('Separate callback and dispatch credentials required');
 let runtime,dispatch,closing=false,faulted=false;
 async function shutdown(failed){
  if(closing)return;closing=true;
  const deadline=setTimeout(()=>process.exit(1),30000);
  try{
   await dispatch?.close();
   await runtime?.close();
   process.exitCode=failed?1:0;
  }catch{process.exitCode=1}
  finally{clearTimeout(deadline)}
 }
 process.once('SIGTERM',()=>void shutdown(false));
 process.once('SIGINT',()=>void shutdown(false));
 runtime=await startFencedStandbyRuntime({workerId:manifest.workerId,instanceId:manifest.instanceId,sessions:manifest.sessions,apiUrl:manifest.apiUrl,token,
 dynamicAuthRoots:process.env.FENCED_DYNAMIC_ADMISSION_ENABLED==='true'?{baileys:'/data/fenced-auth/baileys',chromium:'/data/fenced-auth/chromium'}:null,
 onFault:()=>{faulted=true;if(runtime)void shutdown(true)}});
 if(closing||faulted){await runtime.close();throw Error('Recovery interrupted')}
 dispatch=await startFencedDispatch({runtime,secret,port:manifest.dispatchPort});
 if(closing||faulted){await dispatch.close();await runtime.close();throw Error('Recovery interrupted')}
 console.log(JSON.stringify({service:'relaywa-fenced-worker',state:'runtime-started',sessions:runtime.sessionIds.length}));
}
main().catch(()=>{console.error('Fenced replacement runtime failed; supervised recovery required');process.exit(1)});
