// Same-host API routing for a fenced runtime. Explicit instance routes only.
// Never fall back to the legacy default worker when a session is instance-bound.
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function resolveFencedDispatch(instanceId:string,sessionId:string,messageId:string,configuration=process.env.FENCED_WORKER_DISPATCH_ROUTES??'{}'){
 if(!uuid.test(instanceId)||!uuid.test(sessionId)||!uuid.test(messageId))throw new Error('Invalid fenced dispatch identity');
 const routes=JSON.parse(configuration) as Record<string,{url?:unknown;secret?:unknown}>;
 if(!routes||!Object.prototype.hasOwnProperty.call(routes,instanceId))throw new Error('Fenced worker route not provisioned');
 const route=routes[instanceId];
 if(!route||typeof route.url!=='string'||typeof route.secret!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(route.secret))throw new Error('Invalid fenced worker route');
 const url=new URL(route.url);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/'||url.username||url.password||url.search||url.hash)throw new Error('Fenced route must use a private same-host listener');
 return {url:new URL('/fenced-dispatch/'+sessionId+'/'+messageId,url).href,secret:route.secret};
}
