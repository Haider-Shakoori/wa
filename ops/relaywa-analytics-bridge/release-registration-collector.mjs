import {readFile,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {patchRegistrationCollector} from './patch-registration-collector.mjs';
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
if(!account||!token)throw Error('Cloudflare credentials unavailable');
const root='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts/relaywa-web',headers={authorization:'Bearer '+token};
async function api(path,options={}){
 const r=await fetch(root+path,{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(60000)});
 const j=await r.json();if(!r.ok||!j.success)throw Error(path+' HTTP '+r.status+' '+JSON.stringify(j.errors?.map(e=>e.code)));
 return j.result;
}
async function active(){
 const d=await api('/deployments'),v=d.deployments?.[0]?.versions;
 if(v?.length!==1||v[0].percentage!==100)throw Error('Unexpected active deployment');
 return v[0].version_id;
}
const before=await active();
const res=await fetch(root,{headers,signal:AbortSignal.timeout(45000)});
if(!res.ok)throw Error('Cannot retrieve Worker modules');
const modules=await res.formData(),settings=await api('/settings');
const upload=new FormData();upload.append('metadata',JSON.stringify({
 main_module:'index.js',bindings:settings.bindings.map(b=>b.type==='assets'?{type:'assets',name:b.name}:{type:'inherit',name:b.name}),
 keep_assets:true,...(settings.compatibility_date?{compatibility_date:settings.compatibility_date}:{}),
 ...(settings.compatibility_flags?{compatibility_flags:settings.compatibility_flags}:{}),
 annotations:{'workers/message':'Enable first-party registration document tracking'}
}));
let changed=0;
for(const [name,value] of modules.entries()){
 if(name==='website-traffic.mjs'){
   const source=typeof value==='string'?value:await value.text();
   const patched=patchRegistrationCollector(source);
   await writeFile('/tmp/relaywa-register-collector.mjs',patched);
   if(spawnSync(process.execPath,['--check','/tmp/relaywa-register-collector.mjs']).status!==0)throw Error('Patched module syntax error');
   upload.append(name,new Blob([patched],{type:'application/javascript+module'}),name);changed++;
 }else if(typeof value==='string')upload.append(name,new Blob([value],{type:'application/javascript+module'}),name);
 else upload.append(name,value,name);
}
if(changed!==1)throw Error('Expected exactly one collector module');
if(await active()!==before)throw Error('Live version changed');
const staged=await api('/versions?bindings_inherit=strict',{method:'POST',body:upload});
const candidate=staged.id??staged.version?.id;
if(!candidate||await active()!==before)throw Error('Candidate staging failed or active version changed');
console.log('REGISTRATION_CANDIDATE '+candidate+' PREVIOUS '+before);
async function set(id,msg){
 await api('/deployments',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({strategy:'percentage',versions:[{version_id:id,percentage:100}],annotations:{'workers/message':msg}})});
 if(await active()!==id)throw Error('Deployment verification failed');
}
if(process.env.PUBLISH_REGISTRATION_COLLECTOR!=='1')process.exit(0);
let switched=false;
try{
 if(await active()!==before)throw Error('Live version drift');
 switched=true;await set(candidate,'Enable registration page analytics');
 const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/967df9ac-f1f7-468f-86d8-cfb04ac3b752/query';
 async function rows(){
  const r=await fetch(base,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({sql:"SELECT coalesce(max(id),0) AS id FROM website_pageviews WHERE path='/register' AND is_excluded=1"})});
  const j=await r.json();if(!r.ok||!j.success)throw Error('D1 smoke verification failed');
  return Number(j.result[0].results[0].id);
 }
 const initial=await rows();
 let recorded=false;
 for(let i=0;i<8;i++){
  const r=await fetch('https://relaywa.com/register?analytics-smoke='+Date.now(),{headers:{'user-agent':'RelayWA-AnalyticsSmoke','accept':'text/html','cookie':'relaywa_analytics_optout=1','cache-control':'no-cache'},signal:AbortSignal.timeout(12000)});
  if(r.status!==200||!(r.headers.get('content-type')??'').includes('text/html'))throw Error('Registration page unavailable: '+r.status);
  await r.arrayBuffer();
  await new Promise(resolve=>setTimeout(resolve,2000));
  if(await rows()>initial){recorded=true;break;}
 }
 if(!recorded)throw Error('Excluded registration smoke event not recorded');
 const home=await fetch('https://relaywa.com/',{headers:{'user-agent':'RelayWA-AnalyticsSmoke','accept':'text/html'},signal:AbortSignal.timeout(15000)});
 if(home.status!==200)throw Error('Homepage unavailable');
 console.log('REGISTRATION_COLLECTOR_LIVE_VERIFIED '+candidate);
}catch(e){
 console.error('Verification failed:',e.message);
 if(switched&&await active()===candidate)await set(before,'Rollback registration analytics smoke failure');
 throw e;
}
