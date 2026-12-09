// Staged target provisioning. The host must pre-create a stopped runtime
// with the exact mount contract below and a dedicated private API route.
// No container creation, automatic restart, or production defaults here.
import {constants} from 'node:fs';
import {open,lstat,realpath,mkdir,link,unlink} from 'node:fs/promises';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const check=(ok,m)=>{if(!ok)throw Error(m)};
const token=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{43}$/.test(s);
const inside=(a,b)=>{const r=relative(a,b);return r!==''&&!isAbsolute(r)&&r!=='..'&&!r.startsWith('../')};
async function privateRoot(input){
 check(typeof input==='string'&&isAbsolute(input)&&resolve(input)===input&&await realpath(input)===input,'Invalid provisioning root');
 const s=await lstat(input);
 check(s.isDirectory()&&(s.mode&0o077)===0&&(typeof process.getuid!=='function'||s.uid===process.getuid()),'Provisioning root must be private and owned');
 return input;
}
async function publish(path,text){
 const partial=path+'.partial';
 const fd=await open(partial,'wx',0o600);
 try{await fd.writeFile(text);await fd.sync()}finally{await fd.close()}
 // No replacement. On uncertain failure retain the private partial for
 // supervised inspection, not an implicit credential rotation.
 await link(partial,path);await unlink(partial);
}
async function syncDir(path){
 const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{await fd.sync()}finally{await fd.close()}
}
// Must run before the target container is created. A token is generated once
// per instance; only its SHA-256 is passed to the privileged DB enrollment.
export async function provisionTargetCredentials({controlRoot,instanceId,workerId,dispatchPort,apiUrl,verifyFence,enroll}){
 check(uuid(instanceId)&&typeof workerId==='string'&&/^[a-zA-Z0-9._:-]{1,120}$/.test(workerId),'Invalid instance identity');
 check(Number.isInteger(dispatchPort)&&dispatchPort>=1024&&dispatchPort<=65535,'Invalid dispatch port');
 const api=new URL(apiUrl);check(api.protocol==='https:'&&!api.username&&!api.password&&!api.search&&!api.hash&&api.pathname==='/','Invalid callback API URL');
 check(typeof verifyFence==='function'&&typeof enroll==='function'&&await verifyFence()===true,'Provisioning fence not verified');
 const root=await privateRoot(controlRoot),dir=join(root,instanceId);
 await mkdir(dir,{mode:0o700});await syncDir(root);
 const callback=randomBytes(32).toString('base64url'),dispatch=randomBytes(32).toString('base64url');
 await publish(join(dir,'callback.token'),callback);
 await publish(join(dir,'dispatch.token'),dispatch);
 await syncDir(dir);
 check(await verifyFence()===true,'Provisioning fence lost');
 const enrolled=await enroll({instanceId,workerId,tokenSha256:createHash('sha256').update(callback,'ascii').digest('hex')});
 check(enrolled?.committed===true,'Runtime enrollment not confirmed');
 // The host-only route file is separate from the runtime manifest and must
 // be mounted/read only by the API. Never print its contents.
 await publish(join(dir,'route.json'),JSON.stringify({instanceId,url:'http://127.0.0.1:'+dispatchPort,secret:dispatch}));
 await publish(join(dir,'provision.json'),JSON.stringify({instanceId,workerId,dispatchPort,apiUrl:api.origin}));
 await syncDir(dir);
 return Object.freeze({instanceId,controlDirectory:dir});
}
// Used while the target is stopped, after auth files have been transferred.
export async function prepareTargetManifest({controlRoot,instanceId,workerId,dispatchPort,apiUrl,manifest,authMounts,verifyFence,verifyRoute}){
 check(uuid(instanceId)&&typeof verifyFence==='function'&&typeof verifyRoute==='function'&&await verifyFence()===true,'Target preparation fence missing');
 const root=await privateRoot(controlRoot),dir=await privateRoot(join(root,instanceId));
 async function readPrivate(name){
  const fd=await open(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   const s=await fd.stat();check(s.isFile()&&s.nlink===1&&(s.mode&0o077)===0&&s.size<=4096&&(typeof process.getuid!=='function'||s.uid===process.getuid()),'Invalid provisioning file');
   return await fd.readFile('utf8');
  }finally{await fd.close()}
 }
 const provision=JSON.parse(await readPrivate('provision.json')),route=JSON.parse(await readPrivate('route.json'));
 const callback=await readPrivate('callback.token'),dispatch=await readPrivate('dispatch.token');
 check(provision.instanceId===instanceId&&provision.workerId===workerId&&provision.dispatchPort===dispatchPort&&provision.apiUrl===new URL(apiUrl).origin&&route.instanceId===instanceId&&route.url==='http://127.0.0.1:'+dispatchPort&&route.secret===dispatch&&token(callback)&&token(dispatch)&&callback!==dispatch,'Provisioning binding mismatch');
 check(Array.isArray(manifest)&&manifest.length>0&&manifest.length<=100,'Invalid recovery cohort');
 const mounts=new Map();
 for(const engine of ['baileys','chromium']){
  if(!manifest.some(s=>s.engine===engine))continue;
  const m=authMounts[engine],hostRoot=await privateRoot(m.hostRoot);
  const containerRoot='/data/fenced-auth/'+engine;
  check(m.containerRoot===containerRoot,'Unexpected container auth mount');
  mounts.set(engine,{hostRoot,containerRoot});
 }
 const seen=new Set(),roots=new Set();
 const sessions=[];
 for(const row of manifest){
  check(uuid(row.id)&&!seen.has(row.id)&&row.worker_id===workerId&&row.ownership_instance_id===instanceId&&row.status==='reconnecting'&&typeof row.ownership_epoch==='string'&&/^[1-9][0-9]{0,18}$/.test(row.ownership_epoch)&&typeof row.organization_id==='string'&&row.organization_id.length>0,'Invalid session manifest binding');
  const mount=mounts.get(row.engine);check(mount,'Unsupported recovery engine');
  const authRoot=await privateRoot(row.authRoot);
  check(inside(mount.hostRoot,authRoot)&&!roots.has(authRoot),'Auth profile outside dedicated mount or shared');
  const profile=join(authRoot,row.engine==='baileys'?row.id:'session-'+row.id);
  check((await lstat(profile)).isDirectory()&&await realpath(profile)===profile,'Transferred profile not available');
  seen.add(row.id);roots.add(authRoot);
  sessions.push({id:row.id,organization_id:row.organization_id,worker_id:workerId,ownership_instance_id:instanceId,ownership_epoch:row.ownership_epoch,engine:row.engine,status:'reconnecting',authRoot:join(mount.containerRoot,relative(mount.hostRoot,authRoot))});
 }
 check(await verifyRoute({instanceId,url:route.url,routeFile:join(dir,'route.json')})===true,'Instance route not independently verified');
 check(await verifyFence()===true,'Target preparation fence lost');
 const output={version:1,workerId,instanceId,apiUrl:provision.apiUrl,dispatchPort,callbackTokenFile:'/run/relaywa-instance/callback.token',dispatchTokenFile:'/run/relaywa-instance/dispatch.token',sessions};
 await publish(join(dir,'manifest.json'),JSON.stringify(output));await syncDir(dir);
 return {verified:true,manifestPath:join(dir,'manifest.json')};
}

// Publish only dispatch routing material into the separate API-readable
// directory. No callback credentials, auth state, or default worker fallback.
export async function publishTargetRoute({controlRoot,routeRoot,instanceId,verifyFence}){
 check(uuid(instanceId)&&typeof verifyFence==='function'&&await verifyFence()===true,'Route provisioning fence missing');
 const source=await privateRoot(join(await privateRoot(controlRoot),instanceId)),target=await privateRoot(routeRoot);
 check(source!==target&&!inside(source,target)&&!inside(target,source),'Route directory must be separate');
 const fd=await open(join(source,'route.json'),constants.O_RDONLY|constants.O_NOFOLLOW);
 let record;
 try{
  const st=await fd.stat();
  check(st.isFile()&&st.nlink===1&&(st.mode&0o077)===0&&st.size>0&&st.size<=4096&&(typeof process.getuid!=='function'||st.uid===process.getuid()),'Invalid source route file');
  record=JSON.parse(await fd.readFile('utf8'));
 }finally{await fd.close()}
 const url=new URL(record.url);
 check(record.instanceId===instanceId&&token(record.secret)&&url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port&&url.pathname==='/'&&!url.username&&!url.password&&!url.search&&!url.hash,'Route binding rejected');
 check(await verifyFence()===true,'Route provisioning fence lost');
 const path=join(target,instanceId+'.json');
 await publish(path,JSON.stringify({instanceId,url:url.origin,secret:record.secret}));await syncDir(target);
 return {verified:true,instanceId};
}
