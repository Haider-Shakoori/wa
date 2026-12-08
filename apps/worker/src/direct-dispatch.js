import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { safeTextRetryAt } from './outbound-retry-policy.js';

export async function startDirectDispatch({store,sessions,secret=process.env.WORKER_DISPATCH_SECRET||process.env.JWT_SECRET,host=process.env.WORKER_DISPATCH_HOST||'127.0.0.1',port=Number(process.env.WORKER_DISPATCH_PORT||3002)}) {
 if(!secret)throw new Error('WORKER_DISPATCH_SECRET or JWT_SECRET is required');
 const retryEnabled=process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true';
 async function send(message,uploaded){
   if(message.retry_expires_at && Date.parse(message.retry_expires_at)<=Date.now())throw new Error('Message deadline expired before dispatch');
   if(message.message_type==='text')await sessions.sendText(message.session_id,message);
   else if(['image','video','audio','document'].includes(message.message_type))await sessions.sendMedia(message.session_id,message,uploaded);
   else await sessions.sendAction(message.session_id,message);
 }
 async function handleFailure(message,error){
   const due=retryEnabled?safeTextRetryAt(message,error):null;
   if(due&&await store.scheduleSafeTextRetry(message,due))return true;
   await store.markMessageFailed(message.id,error);
   return false;
 }
 let closing=false;
 let retryRun=null;
 async function pollRetries(){
   await store.expireSafeTextRetries();
   for(const row of await store.listDueSafeTextRetries()){
     if(closing)break;
     const message=await store.claimDirectMessage(row.id,true);
     if(!message)continue;
     try{await send(message)}catch(error){await handleFailure(message,error)}
   }
 }
 const timer=retryEnabled?setInterval(()=>{
   if(closing||retryRun)return;
   retryRun=pollRetries().catch(()=>console.error('Safe outbound retry poll failed')).finally(()=>{retryRun=null});
 },5000):null;
 timer?.unref();
 const server=createServer(async(req,res)=>{
  const respond=(status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));};
  const actual=Buffer.from(req.headers.authorization||'');const expected=Buffer.from('Bearer '+secret);
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return respond(401,{message:'Unauthorized'});
  const match=req.url?.match(/^\/dispatch\/([0-9a-f-]{36})$/i);
  if(req.method!=='POST'||!match)return respond(404,{message:'Not found'});
  let message;let uploaded;const chunks=[];
  try{
   message=await store.claimDirectMessage(match[1]);
   if(!message)return respond(409,{message:'Message is already dispatched or session is unavailable'});
   if(req.headers['content-type']==='application/octet-stream'){
    if(!['image','video','audio','document'].includes(message.message_type))throw new Error('File is not valid for this message');
    const limit=({image:16,video:64,audio:16,document:100})[message.message_type]*1024*1024;
    let size=0;for await(const chunk of req){chunks.push(chunk);size+=chunk.length;if(size>limit)throw new Error('File exceeds size limit');}
    if(!size||size!==Number(message.media_size_bytes))throw new Error('Upload size mismatch');
    uploaded=Buffer.concat(chunks,size);
   }
   await send(message,uploaded);
   respond(200,{sent:true,messageId:message.id});
  }catch(error){
   if(message){
    const retryScheduled=await handleFailure(message,error).catch(()=>false);
    if(retryScheduled)return respond(202,{sent:false,status:'retrying',messageId:message.id});
   }
   respond(502,{message:String(error?.message||error).slice(0,500),messageId:message?.id});
  }finally{uploaded?.fill(0);for(const chunk of chunks)chunk.fill(0);}
 });
 server.requestTimeout=120000;
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve);});
 return {server,close:async()=>{closing=true;if(timer)clearInterval(timer);await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await retryRun;}};
}
