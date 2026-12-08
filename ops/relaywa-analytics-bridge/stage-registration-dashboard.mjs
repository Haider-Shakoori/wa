import {writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {patchDashboard} from './patch-registration-dashboard.mjs';
const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
if(!account||!token)throw Error('Cloudflare credentials unavailable');
const root='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/scripts/relaywa-web',headers={authorization:'Bearer '+token};
async function api(path,options={}){
 const r=await fetch(root+path,{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(60000)});
 const j=await r.json();if(!r.ok||!j.success)throw Error(path+' HTTP '+r.status+' '+JSON.stringify(j.errors?.map(e=>e.code)));return j.result;
}
async function active(){const d=await api('/deployments'),v=d.deployments?.[0]?.versions;if(v?.length!==1||v[0].percentage!==100)throw Error('Unexpected active deployment');return v[0].version_id;}
const before=await active(),res=await fetch(root,{headers,signal:AbortSignal.timeout(45000)});
if(!res.ok)throw Error('Cannot read current Worker');
const modules=await res.formData(),settings=await api('/settings'),upload=new FormData();
upload.append('metadata',JSON.stringify({main_module:'index.js',bindings:settings.bindings.map(b=>b.type==='assets'?{type:'assets',name:b.name}:{type:'inherit',name:b.name}),keep_assets:true,...(settings.compatibility_date?{compatibility_date:settings.compatibility_date}:{}),...(settings.compatibility_flags?{compatibility_flags:settings.compatibility_flags}:{}),annotations:{'workers/message':'Stage registration analytics UI without activation'}}));
let changes=0;
for(const [name,value] of modules.entries()){
 if(name==='recovery-assets.mjs'){
  const s=typeof value==='string'?value:await value.text();
  if(!s.startsWith('export default '))throw Error('Unexpected assets format');
  const assets=JSON.parse(s.slice('export default '.length).trim().replace(/;$/,''));
  const key='/_next/static/chunks/page-traffic-20261013-v1.js';
  if(typeof assets[key]!=='string')throw Error('Missing active dashboard asset');
  assets[key]=patchDashboard(assets[key]);await writeFile('/tmp/relaywa-registration-dashboard.mjs',assets[key]);
  if(spawnSync(process.execPath,['--check','/tmp/relaywa-registration-dashboard.mjs']).status!==0)throw Error('Dashboard JavaScript syntax check failed');
  upload.append(name,new Blob(['export default '+JSON.stringify(assets)+';\n'],{type:'application/javascript+module'}),name);changes++;
 }else if(typeof value==='string')upload.append(name,new Blob([value],{type:'application/javascript+module'}),name);else upload.append(name,value,name);
}
if(changes!==1||await active()!==before)throw Error('Unexpected module count or deployment drift');
const staged=await api('/versions?bindings_inherit=strict',{method:'POST',body:upload});
const candidate=staged.id??staged.version?.id;
if(!candidate||await active()!==before)throw Error('Staging failed or active version changed');
console.log('DASHBOARD_STAGED '+candidate+' ACTIVE_UNCHANGED '+before);
