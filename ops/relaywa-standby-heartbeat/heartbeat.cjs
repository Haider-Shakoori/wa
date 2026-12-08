// Dedicated loopback heartbeat bridge for the already provisioned Worker 02.
// Run from the production API container's working directory. Uses its existing
// DB configuration and audited standby authorization module; no secret export.
const http=require('node:http');
const {Pool}=require('pg');
const {authorizeWorkerHeartbeat}=require('./dist-worker02/worker-bridge/worker-heartbeat-authorization.js');
const workerId='relaywa-worker-02';
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:2,connectionTimeoutMillis:3000,statement_timeout:3000});
pool.on('error',()=>console.error('standby heartbeat database connection failed'));
function reply(res,status){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','connection':'close'});res.end(JSON.stringify({ok:status===200}));}
const server=http.createServer(async(req,res)=>{
 if(req.url!=='/internal/worker/heartbeat'||req.method!=='POST'){reply(res,404);return;}
 if(!req.headers.authorization?.startsWith('Bearer ')||req.headers.authorization.length>519){reply(res,403);return;}
 try{
  let body='',size=0;
  for await(const chunk of req){size+=chunk.length;if(size>1024){reply(res,413);return;}body+=chunk.toString('utf8');}
  let parsed;try{parsed=JSON.parse(body);}catch{reply(res,400);return;}
  if(!parsed||parsed.workerId!==workerId||Object.keys(parsed).length!==1){reply(res,403);return;}
  const authorized=await authorizeWorkerHeartbeat(pool,req.headers.authorization,workerId);
  if(authorized!==workerId){reply(res,403);return;}
  await pool.query('INSERT INTO relaywa_worker_heartbeats(worker_id,first_seen_at,last_seen_at) VALUES ($1,now(),now()) ON CONFLICT(worker_id) DO UPDATE SET last_seen_at=now()',[workerId]);
  reply(res,200);
 }catch(e){reply(res,e?.getStatus?.()===403?403:503);}
});
server.requestTimeout=5000;server.headersTimeout=5000;server.keepAliveTimeout=1000;
server.on('error',()=>{console.error('standby heartbeat listener failed');process.exit(1);});
server.listen(39093,'127.0.0.1',()=>console.log('standby heartbeat listener ready on loopback'));
process.title='relaywa-standby-heartbeat';
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{server.close(()=>void pool.end().finally(()=>process.exit(0)));setTimeout(()=>process.exit(1),5000).unref();});
