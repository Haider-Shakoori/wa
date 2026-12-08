// Runs in the trusted GitHub runner. Output is a private, temporary data file,
// not a repository artifact or log. Cloudflare credentials never leave the runner.
import { createD1Reader, normalizeRow } from './sync-cloudflare-pageviews.mjs';
import { writeFile } from 'node:fs/promises';
const reader=createD1Reader({account:process.env.CLOUDFLARE_ACCOUNT_ID,database:process.env.CLOUDFLARE_D1_DATABASE_ID,token:process.env.CLOUDFLARE_D1_READ_TOKEN});
const start=Number(process.argv[2]), destination=process.argv[3];
if(!Number.isSafeInteger(start)||start<0||!destination)throw Error('Expected start ID and output file');
const high=Number((await reader('SELECT coalesce(max(id),0) AS max_id FROM website_pageviews'))[0]?.max_id);
if(!Number.isSafeInteger(high)||high<start)throw Error('D1 source boundary regressed');
const rows=[];
let cursor=start;
while(cursor<high){
  const page=await reader('SELECT id,occurred_at,visit_day,visitor_key,path,country_code,traffic_type,bot_family,device_type,referrer_host,is_excluded,bot_verification FROM website_pageviews WHERE id>? AND id<=? ORDER BY id LIMIT 250',[cursor,high]);
  if(!page.length)throw Error('D1 source boundary changed');
  for(const row of page){const normalized=normalizeRow(row);if(normalized[0]<=cursor||normalized[0]>high)throw Error('Invalid page order');cursor=normalized[0];rows.push(row);}
  if(rows.length>100000)throw Error('Export safety limit exceeded');
}
await writeFile(destination,JSON.stringify({source:'cloudflare-d1-relaywa',start,high,rows}),{mode:0o600,flag:'wx'});
console.log(JSON.stringify({start,high,records:rows.length}));
