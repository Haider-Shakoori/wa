import {writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {patchRetryUi} from './patch-safe-retry-ui.mjs';
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
if(!account||!token)throw Error('Cloudflare credentials unavailable');
const root='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts/relaywa-web',headers={authorization:'Bearer '+token};
const asset='/_next/static/chunks/relay-workspace-qr60-20261013-v1.js';
const priorHash='da1f25161a72e70c1de09c58f507c6d9b942be978a59942ab23f2765e35676dc';
const candidateHash='7437bc4508edc4c251ab8b97908f6d4029dcd1d25248dcd07a3fae348dae8ead';
const sha=s=>createHash('sha256').update(s).digest('hex');
async function api(path,options={}){
 const r=await fetch(root+path,{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(60000)});
 const j=await r.json();if(!r.ok||!j.success)throw Error(path+' HTTP '+r.status+' '+JSON.stringify(j.errors?.map(e=>e.code)));return j.result;
}
async function active(){const d=await api('/deployments'),v=d.deployments?.[0]?.versions;if(v?.length!==1||v[0].percentage!==100)throw Error('Unexpected active deployment');return v[0].version_id;}
async function activate(id,message){await api('/deployments',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({strategy:'percentage',versions:[{version_id:id,percentage:100}],annotations:{'workers/message':message}})});if(await active()!==id)throw Error('Active version mismatch');}
const before=await active(),res=await fetch(root,{headers,signal:AbortSignal.timeout(45000)});
if(!res.ok)throw Error('Cannot read current Worker');
const modules=await res.formData(),settings=await api('/settings'),upload=new FormData();
upload.append('metadata',JSON.stringify({main_module:'index.js',bindings:settings.bindings.map(b=>b.type==='assets'?{type:'assets',name:b.name}:{type:'inherit',name:b.name}),keep_assets:true,...(settings.compatibility_date?{compatibility_date:settings.compatibility_date}:{}),...(settings.compatibility_flags?{compatibility_flags:settings.compatibility_flags}:{}),annotations:{'workers/message':'Stage verified safe retry UI'}}));
let changes=0;
for(const [name,value] of modules.entries()){
 if(name==='recovery-assets.mjs'){
  const s=typeof value==='string'?value:await value.text();
  if(!s.startsWith('export default '))throw Error('Unexpected recovery assets format');
  const assets=JSON.parse(s.slice('export default '.length).trim().replace(/;$/,''));
  if(typeof assets[asset]!=='string'||sha(assets[asset])!==priorHash)throw Error('Live workspace bundle differs from reviewed baseline');
  const analytics=assets['/_next/static/chunks/page-traffic-20261013-v1.js'];
  if(typeof analytics!=='string'||!analytics.includes('RELAYWA_REGISTRATION_REPORT_V1'))throw Error('Registration analytics baseline missing');
  assets[asset]=patchRetryUi(assets[asset]);if(sha(assets[asset])!==candidateHash)throw Error('Candidate hash mismatch');
  await writeFile('/tmp/relaywa-safe-retry-ui.mjs',assets[asset]);
  if(spawnSync(process.execPath,['--check','/tmp/relaywa-safe-retry-ui.mjs']).status!==0)throw Error('Workspace JS syntax check failed');
  upload.append(name,new Blob(['export default '+JSON.stringify(assets)+';\n'],{type:'application/javascript+module'}),name);changes++;
 }else if(typeof value==='string')upload.append(name,new Blob([value],{type:'application/javascript+module'}),name);else upload.append(name,value,name);
}
if(changes!==1||await active()!==before)throw Error('Unexpected module count or deployment drift');
const staged=await api('/versions?bindings_inherit=strict',{method:'POST',body:upload});
const candidate=staged.id??staged.version?.id;
if(!candidate||await active()!==before)throw Error('Staging failed or active deployment drifted');
console.log('SAFE_RETRY_UI_STAGED '+candidate+' PREVIOUS '+before);
const smokeHeaders={'user-agent':'RelayWA-AnalyticsSmoke','cookie':'relaywa_analytics_optout=1','cache-control':'no-cache'};
async function get(url){const r=await fetch(url,{headers:smokeHeaders,signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('Smoke HTTP '+r.status+' '+new URL(url).pathname);return r.text();}
try{
 if(await active()!==before)throw Error('Deployment drift before activation');
 await activate(candidate,'Activate safe outbound retry status UI');
 let verified=false;
 for(let i=0;i<5;i++){
  try{const live=await get('https://relaywa.com'+asset+'?retryRelease='+Date.now());if(sha(live)===candidateHash){verified=true;break;}}catch{}
  await new Promise(r=>setTimeout(r,2000));
 }
 if(!verified)throw Error('Live customer bundle hash mismatch');
 const html=await get('https://relaywa.com/dashboard');
 if(!html.includes('/_next/static/chunks/'))throw Error('Dashboard shell missing');
 const old=await get('https://platform.relaywa.com/_next/static/chunks/page-traffic-20261013-v1.js?retryRelease='+Date.now());
 if(!old.includes('RELAYWA_REGISTRATION_REPORT_V1'))throw Error('Existing registration dashboard unavailable');
 await get('https://relaywa.com/register');await get('https://relaywa.com/');
 const health=JSON.parse(await get('https://api.relaywa.com/api/health'));if(health.status!=='ok')throw Error('API health failed');
 console.log('SAFE_RETRY_UI_LIVE_VERIFIED '+candidate);
}catch(error){
 console.error('Safe retry UI release verification failed: '+error.message);
 if(await active()===candidate){await activate(before,'Rollback safe retry UI smoke failure');console.log('UI_ROLLED_BACK '+before);}
 throw error;
}
