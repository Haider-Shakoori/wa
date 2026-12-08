// Separate process; no WhatsApp managers, session auth mounts, legacy
// dispatch secret, or database URL. Start only after old background loop
// has stopped and the dedicated API bridge is enabled.
import {open,lstat,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute,dirname,resolve} from 'node:path';
import {RemoteStore} from './remote-store.js';
import {OperationalAlertMailer} from './operational-alerts.js';
import {claimWebhookSafely} from './webhook-fusion.js';
import {deliverWebhook} from './webhook-delivery.js';
import {startBillingNotificationWorker} from './billing-notifications.js';
import {createBackgroundTransport,runBackgroundServices} from './background-services.js';
async function credential(path){
 if(!path||!isAbsolute(path)||resolve(path)!==path||await realpath(path)!==path)throw Error('Invalid background token path');
 const dir=await lstat(dirname(path));
 if(!dir.isDirectory()||(dir.mode&0o077)!==0||dir.uid!==process.getuid())throw Error('Untrusted credential directory');
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const s=await fd.stat();
  if(!s.isFile()||s.nlink!==1||(s.mode&0o777)!==0o600||s.uid!==process.getuid()||s.size!==43)throw Error('Invalid background token file');
  return await fd.readFile('utf8');
 }finally{await fd.close()}
}
async function main(){
 if(process.env.RELAYWA_BACKGROUND_ENABLED!=='true'||process.env.WORKER_DISPATCH_SECRET||process.env.DATABASE_URL)throw Error('Background process not enabled or credential isolation failed');
 const apiUrl=process.env.RELAYWA_API_URL,token=await credential(process.env.RELAYWA_BACKGROUND_TOKEN_FILE);
 const store=new RemoteStore({apiUrl,secret:token,workerId:'relaywa-background-services'});
 store.call=createBackgroundTransport({apiUrl,token});
 const controller=new AbortController();
 process.once('SIGTERM',()=>controller.abort());process.once('SIGINT',()=>controller.abort());
 const stopBilling=startBillingNotificationWorker({store,signal:controller.signal});
 try{await runBackgroundServices({store,alertMailer:new OperationalAlertMailer({store}),claimWebhookSafely,deliverWebhook,signal:controller.signal,report:code=>console.error('[background]',code)})}
 finally{stopBilling();await store.close()}
}
main().catch(()=>{console.error('[background] startup failed');process.exitCode=1});
