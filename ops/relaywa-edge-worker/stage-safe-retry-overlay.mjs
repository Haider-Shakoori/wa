// Produce a production-bridge-compatible release candidate without modifying live files.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const replace=(source,from,to)=>{if(source.split(from).length!==2)throw Error('Unexpected production anchor: '+from.slice(0,120));return source.replace(from,to)};
export function patchBridge(s){
 s=replace(s,"AND m.session_id=s.id AND o.id=m.organization_id","AND m.session_id=s.id AND s.organization_id=m.organization_id AND o.id=m.organization_id");
 s=replace(s,"AND m.direction='outbound' AND m.status='queued' AND s.deleted_at","AND m.direction='outbound' AND m.status='queued' AND m.retry_pending=false AND (m.retry_expires_at IS NULL OR m.retry_expires_at>now()) AND s.deleted_at");
 s=replace(s,"const worker=this.auth(h,b),live=this.mode(b.stripeLivemode);","const worker=this.auth(h,b),live=this.mode(b.stripeLivemode);\n  const retry=process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true' && b.safeTextRetries===true;");
 s=replace(s,"const message=await this.db.transaction(async client=>{","const message=await this.db.transaction(async client=>{\n   if(retry)await client.query(\`UPDATE whatsapp_messages SET status='failed',retry_pending=false,failed_at=now(),updated_at=now(),last_error='Safe retry deadline expired before dispatch' WHERE direction='outbound' AND status='queued' AND retry_pending=true AND retry_expires_at<=now() AND provider_message_id IS NULL AND sent_at IS NULL\`);");
 s=replace(s,"JOIN whatsapp_sessions s ON s.id=m.session_id JOIN organizations","JOIN whatsapp_sessions s ON s.id=m.session_id AND s.organization_id=m.organization_id JOIN organizations");
 s=replace(s,"WHERE m.direction='outbound' AND m.status='queued' AND s.deleted_at","WHERE m.direction='outbound' AND m.status='queued' AND (m.retry_expires_at IS NULL OR m.retry_expires_at>now()) AND (m.retry_pending=false OR ($3::boolean AND m.message_type='text' AND m.next_attempt_at<=now() AND m.attempts<m.max_attempts AND m.provider_message_id IS NULL AND m.sent_at IS NULL)) AND s.deleted_at");
 s=replace(s,"ORDER BY m.queued_at ASC FOR UPDATE OF m SKIP LOCKED LIMIT 1`,[worker,live]","ORDER BY m.queued_at ASC FOR UPDATE OF m SKIP LOCKED LIMIT 1`,[worker,live,retry]");
 s=replace(s,"UPDATE whatsapp_messages SET status='claimed',worker_id=$1,claimed_at=now(),attempts=attempts+1,updated_at=now() WHERE id=$2","UPDATE whatsapp_messages SET status='claimed',worker_id=$1,claimed_at=now(),attempts=attempts+1,retry_pending=false,updated_at=now() WHERE id=$2");
 s=replace(s," @Post('messages/sent')",` @Post('messages/retry-before-send') @HttpCode(200)
 async retryBeforeSend(@Headers('authorization') h:string|undefined,@Body() b:Input){
  const worker=this.auth(h,b),id=this.uuid(b.messageId);
  if(process.env.SAFE_OUTBOUND_RETRIES_ENABLED!=='true')throw new ForbiddenException();
  const attempt=Number(b.attempt);
  if(!Number.isInteger(attempt)||attempt<1||attempt>3)throw new ForbiddenException();
  const delay=[15,30,60][attempt-1];
  const r=await this.db.query(\`UPDATE whatsapp_messages SET status='queued',retry_pending=true,next_attempt_at=now()+($4::int*interval '1 second'),claimed_at=NULL,last_error='Session unavailable before send; retry scheduled',updated_at=now()
    WHERE id=$1 AND worker_id=$2 AND status='claimed' AND direction='outbound' AND message_type='text'
    AND attempts=$3 AND attempts<max_attempts AND max_attempts<=4
    AND provider_message_id IS NULL AND sent_at IS NULL AND retry_expires_at>now()+($4::int*interval '1 second')
    RETURNING id\`,[id,worker,attempt,delay]);
  if(r.rowCount===1)return {scheduled:true};
  const prior=await this.db.query(\`SELECT id FROM whatsapp_messages WHERE id=$1 AND worker_id=$2 AND attempts=$3 AND status='queued' AND retry_pending=true\`,[id,worker,attempt]);
  return {scheduled:prior.rowCount===1};
 }
 @Post('messages/sent')`);
 s=replace(s,"sent_at=now(),last_error=NULL,bull_job_id=NULL,updated_at=now()","sent_at=now(),last_error=NULL,bull_job_id=NULL,retry_pending=false,updated_at=now()");
 s=replace(s,"failed_at=now(),bull_job_id=NULL,updated_at=now() WHERE id=$1 AND worker_id=$2 AND status='claimed'","failed_at=now(),bull_job_id=NULL,retry_pending=false,updated_at=now() WHERE id=$1 AND worker_id=$2 AND status='claimed' AND provider_message_id IS NULL AND sent_at IS NULL");
 s=replace(s,"[id,worker,error]);return {ok:true,updated:r.rowCount===1};","[id,worker,error,b.attempt==null?null:Number(b.attempt)]);return {ok:true,updated:r.rowCount===1};");
 s=replace(s,"AND provider_message_id IS NULL AND sent_at IS NULL RETURNING id`,[id,worker,error,","AND provider_message_id IS NULL AND sent_at IS NULL AND ($4::bigint IS NULL OR attempts=$4::bigint) RETURNING id`,[id,worker,error,");
 return s;
}
export function patchRemoteStore(s){
 s=replace(s,"const result = await this.call('/messages/poll', {\n      stripeLivemode:","const result = await this.call('/messages/poll', {\n      safeTextRetries: process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true',\n      stripeLivemode:");
 s=replace(s,"  async markMessageFailed(messageId, error) {",`  async scheduleSafeTextRetry(message, _due) {
    const result=await this.call('/messages/retry-before-send',{messageId:message.id,attempt:Number(message.attempts)});
    return result.scheduled===true;
  }

  async markMessageFailed(messageId, error, attempt) {`);
 return replace(s,"messageId,\n      error: String(error?.message ?? error).slice(0, 2000),","messageId,\n      ...(Number.isSafeInteger(attempt)&&attempt>0?{attempt}:{}),\n      error: String(error?.message ?? error).slice(0, 2000),");
}
export function patchPoll(s){
 s=replace(s,"import { hasActiveSessions, boundedInterval } from './adaptive-poll.js';","import { hasActiveSessions, boundedInterval } from './adaptive-poll.js';\nimport { handleSafeFailure, assertRetryDeadline } from './bridge-retry-runtime.js';");
 s=replace(s,"      try {\n        if (message.message_type === 'text')","      try {\n        assertRetryDeadline(message);\n        if (message.message_type === 'text')");
 return replace(s,"await store.markMessageFailed(message.id, error).catch(() => {});","await handleSafeFailure(store,message,error).catch(()=>{});");
}
export function patchDirect(s){
 s=replace(s,"import { timingSafeEqual } from 'node:crypto';","import { timingSafeEqual } from 'node:crypto';\nimport { handleSafeFailure, assertRetryDeadline } from './bridge-retry-runtime.js';");
 s=replace(s,"   if(message.message_type==='text')","   assertRetryDeadline(message);\n   if(message.message_type==='text')");
 return replace(s,"if(message)await store.markMessageFailed(message.id,error).catch(()=>{});","if(message){\n    const scheduled=await handleSafeFailure(store,message,error).catch(()=>false);\n    if(scheduled)return respond(202,{sent:false,status:'retrying',messageId:message.id});\n   }");
}
export function patchEngine(s,engine){
 // Patch only the text path; retain all live diagnostics and other runtime changes.
 const from=engine==='baileys'?"async sendText(sessionId, message) {\n    const socket = this.sockets.get(sessionId);\n    if (!socket) throw new Error('Session socket is not active');":"async sendText(sessionId, message) {\n    const result = await this.clientFor(sessionId).sendMessage(";
 const to=engine==='baileys'?"async sendText(sessionId, message) {\n    const socket = this.sockets.get(sessionId);\n    if (!socket) throw new PreSendUnavailableError();":"async sendText(sessionId, message) {\n    if(!this.clients.get(sessionId))throw new PreSendUnavailableError();\n    const result = await this.clientFor(sessionId).sendMessage(";
 return "import {PreSendUnavailableError} from './outbound-retry-policy.js';\n"+replace(s,from,to);
}
async function main(){
 const [apiSource,workerSource,out]=process.argv.slice(2).map(x=>resolve(x));
 if(!apiSource||!workerSource||!out||out===apiSource||out===workerSource)throw Error('Specify source directories and a separate staging output');
 await mkdir(out,{recursive:false});
 const specs=[[apiSource,'worker-messages.controller.ts',patchBridge],[workerSource,'remote-store.js',patchRemoteStore],[workerSource,'outbound-poll.js',patchPoll],[workerSource,'direct-dispatch.js',patchDirect],[workerSource,'baileys-session.js',s=>patchEngine(s,'baileys')],[workerSource,'chromium-session.js',s=>patchEngine(s,'chromium')]];
 for(const [dir,name,fn] of specs){const src=(await readFile(resolve(dir,name),'utf8')).replace(/\r\n/g,'\n');await writeFile(resolve(out,name),fn(src),{flag:'wx'});}
 for(const name of ['outbound-retry-policy.js','bridge-retry-runtime.js'])await writeFile(resolve(out,name),await readFile(new URL(name==='outbound-retry-policy.js'?'../../apps/worker/src/'+name:'./'+name,import.meta.url)),{flag:'wx'});
 console.log('Bridge retry overlay staged (no live files modified)');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
