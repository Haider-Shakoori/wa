// Read-only D1 pull. No raw IP, credentials, or visitor keys are logged.
// Run from the API package with a narrowly scoped Cloudflare D1 read token.
// Default is dry run; --apply is required for PostgreSQL writes.
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const SOURCE='cloudflare-d1-relaywa';
const SELECT='id,occurred_at,visit_day,visitor_key,path,country_code,traffic_type,bot_family,device_type,referrer_host,is_excluded,bot_verification';
const COLUMNS='occurred_at,visit_day,visitor_key,path,country_code,traffic_type,bot_family,device_type,referrer_host,is_excluded,bot_verification';
const BATCH=250;
export function normalizeRow(r){
  const id=Number(r.id);
  if(!Number.isSafeInteger(id)||id<=0)throw Error('Invalid D1 event ID');
  const raw=String(r.occurred_at??'');
  const ts=raw.replace(' ','T')+(/(?:Z|[+-]\d\d:\d\d)$/.test(raw)?'':'Z');
  const at=new Date(ts);
  if(!Number.isFinite(at.getTime())||at.toISOString().slice(0,10)!==r.visit_day)throw Error('Invalid UTC timestamp for event '+id);
  if(!/^[a-f0-9]{64}$/.test(r.visitor_key??''))throw Error('Invalid visitor digest for event '+id);
  if(typeof r.path!=='string'||!r.path.startsWith('/')||r.path.length>240||/[?#\r\n]/.test(r.path))throw Error('Unsafe path for event '+id);
  if(!/^[A-Z]{2}$/.test(r.country_code??'')||!['human','bot','suspected_bot'].includes(r.traffic_type)||!['desktop','mobile','tablet','other'].includes(r.device_type))throw Error('Invalid classification for event '+id);
  if(!['verified','unverified','not_checked'].includes(r.bot_verification))throw Error('Invalid bot verification for event '+id);
  if(![0,1,false,true].includes(r.is_excluded))throw Error('Invalid exclusion flag for event '+id);
  if(r.bot_family!=null&&(typeof r.bot_family!=='string'||r.bot_family.length>50))throw Error('Invalid bot family for event '+id);
  if(r.referrer_host!=null&&(typeof r.referrer_host!=='string'||r.referrer_host.length>180||!/^[a-zA-Z0-9.:-]+$/.test(r.referrer_host)))throw Error('Unsafe referrer for event '+id);
  return [id,at.toISOString(),r.visit_day,r.visitor_key,r.path,r.country_code,r.traffic_type,r.bot_family??null,r.device_type,r.referrer_host??null,Boolean(r.is_excluded),r.bot_verification];
}

export function createD1Reader({account,database,token,fetchImpl=fetch}){
  if(!/^[a-f0-9]{32}$/i.test(account??'')||!/^[a-f0-9-]{36}$/i.test(database??'')||!token)throw Error('D1 read credentials not configured');
  const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/d1/database/'+database+'/query';
  return async(sql,params=[])=>{
    const response=await fetchImpl(url,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({sql,params}),signal:AbortSignal.timeout(20000)});
    const json=await response.json();
    if(!response.ok||!json.success||!Array.isArray(json.result)||json.result.some(x=>x.success===false))throw Error('D1 read failed (HTTP '+response.status+')');
    return json.result.flatMap(x=>x.results??[]);
  };
}

const MATCH=`id::text=$1::bigint::text AND occurred_at=$2::timestamptz AND visit_day=$3::date
  AND visitor_key=$4 AND path=$5 AND country_code=$6 AND traffic_type=$7
  AND bot_family IS NOT DISTINCT FROM $8 AND device_type=$9
  AND referrer_host IS NOT DISTINCT FROM $10 AND is_excluded=$11 AND bot_verification=$12`;

export async function applyPage(client,rows,expectedCursor){
  await client.query('BEGIN');
  try{
    const state=(await client.query('SELECT last_id FROM website_analytics_sync_state WHERE source=$1 FOR UPDATE',[SOURCE])).rows[0];
    if(!state||Number(state.last_id)!==expectedCursor)throw Error('Sync cursor changed; retry from committed state');
    let matched=0,imported=0,existing=0,cursor=expectedCursor;
    for(const values of rows){
      const id=values[0];
      if(id<=cursor)throw Error('D1 page is not strictly ordered');
      const prior=await client.query('SELECT 1 FROM website_pageviews WHERE cloudflare_d1_id=$1',[id]);
      if(prior.rowCount){existing++;cursor=id;continue;}
      // Only mark an old D1 snapshot row when its original ID AND every
      // imported field match. Never overwrite an unrelated VPS pageview.
      const match=await client.query('UPDATE website_pageviews SET cloudflare_d1_id=$1::bigint WHERE cloudflare_d1_id IS NULL AND '+MATCH,values);
      if(match.rowCount>1)throw Error('Ambiguous historical match');
      if(match.rowCount===1)matched++;
      else{
        const inserted=await client.query('INSERT INTO website_pageviews (cloudflare_d1_id,'+COLUMNS+') VALUES ($1,$2::timestamptz,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (cloudflare_d1_id) WHERE cloudflare_d1_id IS NOT NULL DO NOTHING',values);
        if(inserted.rowCount!==1)throw Error('Unexpected duplicate source ID; retry');
        imported++;
      }
      cursor=id;
    }
    await client.query('UPDATE website_analytics_sync_state SET last_id=$2,last_synced_at=now(),matched_total=matched_total+$3,imported_total=imported_total+$4 WHERE source=$1',[SOURCE,cursor,matched,imported]);
    await client.query('COMMIT');
    return {cursor,matched,imported,existing};
  }catch(e){await client.query('ROLLBACK');throw e;}
}

export async function sync({readD1,client,apply=false,maxPages=1000}){
  const state=(await client.query('SELECT last_id FROM website_analytics_sync_state WHERE source=$1',[SOURCE])).rows[0];
  if(!state)throw Error('Apply analytics sync migration first');
  let cursor=Number(state.last_id);
  if(!Number.isSafeInteger(cursor)||cursor<0)throw Error('Invalid saved cursor');
  const high=Number((await readD1('SELECT coalesce(max(id),0) AS max_id FROM website_pageviews'))[0]?.max_id);
  if(!Number.isSafeInteger(high)||high<cursor)throw Error('D1 source boundary regressed');
  const out={start:cursor,high,validated:0,matched:0,imported:0,existing:0,apply};
  let pages=0;
  while(cursor<high){
    if(++pages>maxPages)throw Error('Page limit reached; rerun safely from committed cursor');
    const rows=(await readD1('SELECT '+SELECT+' FROM website_pageviews WHERE id > ? AND id <= ? ORDER BY id LIMIT ?',[cursor,high,BATCH])).map(normalizeRow);
    if(!rows.length)throw Error('Source boundary changed during import');
    let last=cursor;
    for(const row of rows){if(row[0]<=last||row[0]>high)throw Error('Invalid D1 page order');last=row[0];}
    out.validated+=rows.length;
    if(apply){
      const result=await applyPage(client,rows,cursor);
      out.matched+=result.matched;out.imported+=result.imported;out.existing+=result.existing;
    }
    cursor=last;
  }
  out.end=cursor;
  return out;
}

async function main(){
  const apply=process.argv.includes('--apply');
  const {Client}=createRequire(import.meta.url)('pg');
  const client=new Client({connectionString:process.env.DATABASE_URL,application_name:'relaywa-analytics-d1-sync'});
  const readD1=createD1Reader({account:process.env.CLOUDFLARE_ACCOUNT_ID,database:process.env.CLOUDFLARE_D1_DATABASE_ID,token:process.env.CLOUDFLARE_D1_READ_TOKEN});
  await client.connect();
  try{
    // One importer per database; no lock on production auth/WhatsApp tables.
    const lock=(await client.query("SELECT pg_try_advisory_lock(hashtext('relaywa-analytics-d1-sync')) AS acquired")).rows[0];
    if(!lock?.acquired)throw Error('Another analytics import is already running');
    console.log(JSON.stringify(await sync({readD1,client,apply})));
  }finally{await client.end();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error('Analytics sync failed:',error.message);process.exitCode=1;});
