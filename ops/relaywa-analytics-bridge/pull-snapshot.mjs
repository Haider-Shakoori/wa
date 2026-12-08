// VPS-side signed D1 export reader. Private key remains local; no API token.
import { readFile,writeFile } from 'node:fs/promises';
import { sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { normalizeRow } from '../../apps/api/scripts/sync-cloudflare-pageviews.mjs';

export function createSignedReader({endpoint,key,fetchImpl=fetch,now=Date.now}){
 const base=new URL(endpoint);
 if(base.protocol!=='https:'||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw Error('Expected dedicated HTTPS export origin');
 return async path=>{
  if(!/^\/v1\/(high|page\?after=\d+&high=\d+)$/.test(path))throw Error('Invalid export path');
  const stamp=String(now());
  const sig=sign('sha256',Buffer.from(['relaywa-analytics-export-v1','GET',path,stamp].join('\n')),{key,dsaEncoding:'ieee-p1363'}).toString('base64');
  const response=await fetchImpl(base.origin+path,{headers:{'x-relaywa-timestamp':stamp,'x-relaywa-signature':sig},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw Error('Export endpoint returned HTTP '+response.status);
  return response.json();
 };
}
export async function exportSnapshot({read,start,maxRows=100000}){
 if(!Number.isSafeInteger(start)||start<0)throw Error('Invalid start cursor');
 const high=Number((await read('/v1/high')).max_id);
 if(!Number.isSafeInteger(high)||high<start)throw Error('Source boundary regressed');
 let cursor=start;const rows=[];
 while(cursor<high){
  const data=await read('/v1/page?after='+cursor+'&high='+high);
  if(!Array.isArray(data.rows)||!data.rows.length||data.rows.length>250)throw Error('Invalid export page');
  for(const row of data.rows){
   const normalized=normalizeRow(row);
   if(normalized[0]<=cursor||normalized[0]>high)throw Error('Invalid source order');
   cursor=normalized[0];rows.push(row);
   if(rows.length>maxRows)throw Error('Export safety limit reached');
  }
 }
 return {source:'cloudflare-d1-relaywa',start,high,rows};
}
async function main(){
 const start=Number(process.argv[2]),dest=process.argv[3];
 if(!dest)throw Error('Expected cursor and destination');
 const key=await readFile(process.env.RELAYWA_ANALYTICS_KEY_FILE??'/var/lib/relaywa-analytics-bridge/signing-key.pem');
 const read=createSignedReader({endpoint:process.env.RELAYWA_ANALYTICS_EXPORT_URL??'https://relaywa-analytics-export.relaywa8.workers.dev',key});
 const snapshot=await exportSnapshot({read,start});
 await writeFile(dest,JSON.stringify(snapshot),{mode:0o600,flag:'wx'});
 console.log(JSON.stringify({start,high:snapshot.high,records:snapshot.rows.length}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error('Signed analytics export failed:',e.message);process.exitCode=1;});
