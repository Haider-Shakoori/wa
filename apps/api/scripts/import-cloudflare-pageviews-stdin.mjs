// Append this module to sync-cloudflare-pageviews.mjs in a trusted release
// runner, then execute as an ES module within the current API container.
// Only the event snapshot travels over pinned-host SSH; never the CF token.
import { readFile as readLocalFile } from 'node:fs/promises';
async function runSnapshotImport(){
  const {Client}=createRequire(import.meta.url)('pg');
  const client=new Client({connectionString:process.env.DATABASE_URL,application_name:'relaywa-analytics-d1-ssh-import'});
  let input='';
  for await(const chunk of process.stdin){input+=chunk.toString();if(input.length>64*1024*1024)throw Error('Snapshot exceeds size limit');}
  const snapshot=JSON.parse(input);
  if(snapshot.source!==SOURCE||!Array.isArray(snapshot.rows)||!Number.isSafeInteger(snapshot.start)||!Number.isSafeInteger(snapshot.high)||snapshot.start<0||snapshot.high<snapshot.start)throw Error('Invalid snapshot envelope');
  let cursor=snapshot.start;
  for(const row of snapshot.rows){const n=normalizeRow(row);if(n[0]<=cursor||n[0]>snapshot.high)throw Error('Invalid snapshot sequence');cursor=n[0];}
  if(cursor!==snapshot.high)throw Error('Incomplete snapshot');
  await client.connect();
  try{
    const target=(await client.query('SELECT current_database() AS db,current_schema() AS schema')).rows[0];
    if(target.db!=='relaywa_nov9_live_candidate'||target.schema!=='d1_snapshot_20261108')throw Error('Unexpected production target');
    const lock=(await client.query("SELECT pg_try_advisory_lock(hashtext('relaywa-analytics-d1-sync')) AS acquired")).rows[0];
    if(!lock?.acquired)throw Error('Another analytics import is active');
    await client.query("SET lock_timeout='3s'");
    await client.query("SET statement_timeout='30s'");
    // Only the known original D1 snapshot is expected to overlap exactly.
    // Verify every original record before making any database change.
    if(snapshot.start===0){
      const original=snapshot.rows.filter(row=>Number(row.id)<=3525);
      if(original.length!==3525)throw Error('Original D1 snapshot missing source rows');
      const data=original.map(row=>normalizeRow(row));
      const overlap=(await client.query(`SELECT count(*)::int AS matched FROM
        jsonb_to_recordset($1::jsonb) AS d(id bigint, occurred_at timestamptz, visit_day date, visitor_key text, path text, country_code text, traffic_type text, bot_family text, device_type text, referrer_host text, is_excluded boolean, bot_verification text)
        JOIN website_pageviews w ON w.id::text=d.id::text AND w.occurred_at=d.occurred_at AND w.visit_day=d.visit_day AND w.visitor_key=d.visitor_key AND w.path=d.path AND w.country_code=d.country_code AND w.traffic_type=d.traffic_type AND w.bot_family IS NOT DISTINCT FROM d.bot_family AND w.device_type=d.device_type AND w.referrer_host IS NOT DISTINCT FROM d.referrer_host AND w.is_excluded=d.is_excluded AND w.bot_verification=d.bot_verification`,[JSON.stringify(data.map(v=>Object.fromEntries(['id','occurred_at','visit_day','visitor_key','path','country_code','traffic_type','bot_family','device_type','referrer_host','is_excluded','bot_verification'].map((k,i)=>[k,v[i]]))))])).rows[0].matched;
      console.log('Original snapshot exact matches:',overlap);
      if(overlap!==3525)throw Error('Original snapshot mismatch; import aborted before any writes');
    }
    const migration=process.env.RELAYWA_ANALYTICS_MIGRATION;
    if(!migration)throw Error('Missing checked-in migration');
    await client.query('BEGIN');
    try{await client.query(migration);await client.query('COMMIT');}catch(e){await client.query('ROLLBACK');throw e;}
    const before=Number((await client.query('SELECT count(*) AS n FROM website_pageviews')).rows[0].n);
    const state=(await client.query('SELECT last_id FROM website_analytics_sync_state WHERE source=$1',[SOURCE])).rows[0];
    if(Number(state.last_id)!==snapshot.start)throw Error('Snapshot cursor no longer matches database; export again');
    const readD1=async(sql,params)=>{
      if(sql.includes('max(id)'))return [{max_id:snapshot.high}];
      const [low,high,limit]=params;
      return snapshot.rows.filter(r=>Number(r.id)>low&&Number(r.id)<=high).slice(0,limit);
    };
    const result=await sync({readD1,client,apply:true});
    const after=Number((await client.query('SELECT count(*) AS n FROM website_pageviews')).rows[0].n);
    const check=(await client.query('SELECT count(*) AS n FROM website_pageviews WHERE cloudflare_d1_id IS NOT NULL')).rows[0].n;
    console.log('SYNC_RESULT '+JSON.stringify({...result,before,after,sourceLinkedRows:Number(check)}));
  }finally{await client.end();}
}
runSnapshotImport().catch(e=>{console.error('Snapshot import failed:',e.message);process.exitCode=1;});
