// Pure background worker transport: no WhatsApp/session/command methods,
// no automatic replay of ambiguous claims, no redirects or legacy fallback.
const allowed=new Set(['/health-scan','/alerts/admins','/alerts/claim','/alerts/sent','/alerts/reschedule','/billing/claim','/billing/sent','/billing/failed','/webhooks/enqueue','/webhooks/claim','/webhooks/claim-enqueued','/webhooks/delivered','/webhooks/reschedule']);
export function createBackgroundTransport({apiUrl,token,fetchImpl=fetch}){
 const base=new URL(apiUrl);
 if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash||base.pathname!=='/'||typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error('Invalid background bridge configuration');
 return async function call(path,body={}){
  if(!allowed.has(path))throw Error('Background operation not allowed');
  const response=await fetchImpl(base.origin+'/internal/worker/background/callback',{method:'POST',redirect:'error',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({path,body}),signal:AbortSignal.timeout(15000)});
  if(!response.ok){const e=Error('Background bridge HTTP '+response.status);e.statusCode=response.status;throw e}
  return response.json();
 };
}
// Use the existing, reviewed service implementations with the restricted
// transport. No import of engine managers or direct-dispatch listener.
export async function runBackgroundServices({store,alertMailer,claimWebhookSafely,deliverWebhook,signal,now=Date.now,wait=ms=>new Promise(r=>setTimeout(r,ms)),report=()=>{}}){
 let nextHealth=0;
 while(!signal.aborted){
  if(now()>=nextHealth){
   nextHealth=now()+60000;
   try{await store.scanOperationalHealth()}catch{report('health-scan-failed')}
  }
  if(signal.aborted)break;
  try{
   if(alertMailer?.isConfigured()){
    const alert=await store.claimNextSystemAlert();
    if(alert){
     try{await alertMailer.deliver(alert)}
     catch(error){await store.rescheduleSystemAlert(alert,error);await wait(15000);continue}
     // Never reschedule after a successful SMTP send whose acknowledgment
     // failed; preserve the ambiguous claim for reconciliation.
     await store.markSystemAlertSent(alert.id);
    }
   }
  }catch{report('alert-processing-failed')}
  if(signal.aborted)break;
  try{
   const delivery=await claimWebhookSafely(store);
   if(delivery)await deliverWebhook(store,delivery);
  }catch{report('webhook-processing-failed')}
  if(!signal.aborted)await wait(15000);
 }
}
