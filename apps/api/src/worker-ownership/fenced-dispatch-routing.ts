// Same-host API routing for a fenced runtime. Explicit instance routes only.
// Never fall back to the legacy default worker when a session is instance-bound.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function resolveFencedDispatch(instanceId:string,sessionId:string,messageId:string,configuration?:string){
 if(!uuid.test(instanceId)||!uuid.test(sessionId)||!uuid.test(messageId))throw new Error('Invalid fenced dispatch identity');
 const routeDirectory=configuration===undefined?process.env.FENCED_WORKER_DISPATCH_ROUTE_DIR:undefined;
 let route:{url?:unknown;secret?:unknown}|undefined;
 if(routeDirectory!==undefined){
  // This directory is a dedicated read-only API mount. Never mount the
  // worker's callback credentials here. No fallback to env on file failure.
  if(!isAbsolute(routeDirectory)||resolve(routeDirectory)!==routeDirectory||realpathSync(routeDirectory)!==routeDirectory)throw new Error('Invalid fenced route directory');
  const dir=lstatSync(routeDirectory);
  if(!dir.isDirectory()||(dir.mode&0o077)!==0||typeof process.getuid==='function'&&dir.uid!==process.getuid())throw new Error('Untrusted fenced route directory');
  const fd=openSync(join(routeDirectory,instanceId+'.json'),constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
   const stat=fstatSync(fd);
   if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.size<1||stat.size>4096||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw new Error('Untrusted fenced route file');
   const record=JSON.parse(readFileSync(fd,'utf8'));
   if(record?.instanceId!==instanceId)throw new Error('Fenced route instance mismatch');
   route=record;
  }finally{closeSync(fd)}
 }else{
  const routes=JSON.parse(configuration??process.env.FENCED_WORKER_DISPATCH_ROUTES??'{}') as Record<string,{url?:unknown;secret?:unknown}>;
  if(!routes||!Object.prototype.hasOwnProperty.call(routes,instanceId))throw new Error('Fenced worker route not provisioned');
  route=routes[instanceId];
 }
 if(!route||typeof route.url!=='string'||typeof route.secret!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(route.secret))throw new Error('Invalid fenced worker route');
 const url=new URL(route.url);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/'||url.username||url.password||url.search||url.hash)throw new Error('Fenced route must use a private same-host listener');
 return {url:new URL('/fenced-dispatch/'+sessionId+'/'+messageId,url).href,secret:route.secret};
}
