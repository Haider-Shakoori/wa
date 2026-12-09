import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
const uuid='[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const route=new RegExp('^/fenced-dispatch/('+uuid+')/('+uuid+')$');
const maxUpload=100*1024*1024;
// Dedicated listener; no route that accepts only a message ID, no legacy
// secret fallback. The callback bridge independently authorizes every claim.
export async function startFencedDispatch({runtime,secret,host='127.0.0.1',port=0}){
 if(typeof secret!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(secret)||host!=='127.0.0.1'||!Number.isInteger(port)||port<0||port>65535)throw Error('Invalid private dispatch configuration');
 const expected=Buffer.from('Bearer '+secret);
 const server=createServer(async(req,res)=>{
  const respond=(code,body)=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body))};
  const actual=Buffer.from(req.headers.authorization??'');
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return respond(401,{message:'Unauthorized'});
  if(req.method==='GET'&&req.url==='/fenced-health'){
   const accepting=runtime.isAccepting();
   return respond(accepting?200:503,{instanceId:runtime.instanceId,accepting,sessionIds:runtime.sessionIds});
  }
  const m=req.url?.match(route);
  if(req.method!=='POST'||!m)return respond(404,{message:'Not found'});
  if(!runtime.isAccepting()||!runtime.sessionIds.includes(m[1]))return respond(503,{message:'Replacement runtime not available'});
  let uploaded;const chunks=[];
  try{
   const type=req.headers['content-type'];
   if(type&&type!=='application/octet-stream')return respond(415,{message:'Unsupported request body'});
   let size=0;
   for await(const chunk of req){
    chunks.push(chunk);size+=chunk.length;
    if(size>maxUpload)throw Error('Upload too large');
   }
   if(size>0&&type!=='application/octet-stream')return respond(415,{message:'Unexpected request body'});
   if(size)uploaded=Buffer.concat(chunks,size);
   const result=await runtime.dispatch(m[1],m[2],uploaded);
   if(result.status==='sent')return respond(200,{sent:true,messageId:m[2]});
   if(result.status==='retrying')return respond(202,{sent:false,status:'retrying',messageId:m[2]});
   if(result.status==='busy'||result.status==='unavailable')return respond(409,{sent:false,status:result.status,messageId:m[2]});
   return respond(502,{sent:false,status:result.status,messageId:m[2]});
  }catch{
   // No automatic replay or failure write on uncertain response.
   return respond(503,{message:'Dispatch outcome unavailable; inspect message status before retrying.',messageId:m[2]});
  }finally{uploaded?.fill(0);for(const c of chunks)c.fill(0)}
 });
 server.requestTimeout=120000;
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,resolve)});
 return {server,async close(){await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}};
}
