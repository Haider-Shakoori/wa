// New instance-authenticated callback transport. No legacy fallback.
// Token is injected by a future privileged coordinator and never logged.
export function createFencedCallbackTransport({apiUrl,token,fetchImpl=fetch,timeoutMs=15000}){
 if(typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error('Invalid runtime instance token');
 const url=new URL('/internal/worker/fenced/callback',apiUrl);
 if(url.protocol!=='https:'||url.username||url.password)throw Error('Fenced callback transport requires HTTPS');
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>30000)throw Error('Invalid callback timeout');
 return async(path,body)=>{
   // Never automatically repeat a mutation with an uncertain response.
   // Prevent forwarding the instance token through redirects.
   const response=await fetchImpl(url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({path,body}),signal:AbortSignal.timeout(timeoutMs)});
   if(response.status===401||response.status===403)return {ownershipAccepted:false};
   if(!response.ok)throw Error('Fenced worker bridge HTTP '+response.status);
   const result=await response.json();
   if(result?.ownershipAccepted!==true)return {ownershipAccepted:false};
   return result;
 };
}
