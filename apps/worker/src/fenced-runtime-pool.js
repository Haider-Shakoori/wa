// One manager per session generation. No promotion, implicit replacement,
// or shared auth-state handoff. The host must fence the old process first.
import {createScopedRuntimeStore} from './scoped-runtime-store.js';
import {PreSendUnavailableError,safeTextRetryAt} from './outbound-retry-policy.js';
import {captureOwnership} from './runtime-ownership-grant.js';
export class FencedRuntimePool {
 #entries=new Map();
 #creating=new Set();
 constructor({workerId,transport,createManager,maxSessions=100}){
   if(typeof transport!=='function'||typeof createManager!=='function'||!Number.isSafeInteger(maxSessions)||maxSessions<1)throw Error('Invalid runtime pool configuration');
   this.workerId=workerId;this.transport=transport;this.createManager=createManager;this.maxSessions=maxSessions;
 }
 async attach(row,engine){
   const grant=captureOwnership(row,this.workerId),id=grant.sessionId;
   if(engine!=='baileys'&&engine!=='chromium')throw Error('Unsupported messaging engine');
   if(this.#creating.has(id)||this.#entries.has(id))throw Error('Runtime already exists; supervised retirement required');
   if(this.#entries.size+this.#creating.size>=this.maxSessions)throw Error('Runtime capacity reached');
   this.#creating.add(id);
   const scoped=createScopedRuntimeStore(row,this.workerId,this.transport);
   try{
     await scoped.assertOwnership();
     const manager=await this.createManager({engine,store:scoped.store,grant});
     if(typeof manager?.disconnectRuntime!=='function')throw Error('Manager must support non-logout disconnection');
     this.#entries.set(id,{scoped,manager,engine,busy:false,retiring:false});
     return grant;
   }catch(error){scoped.revoke();throw error;}
   finally{this.#creating.delete(id)}
 }
 #entry(id){
   const entry=this.#entries.get(id);
   if(!entry||entry.retiring||entry.scoped.isRevoked())throw Error('Runtime unavailable or revoked');
   return entry;
 }
 async lifecycle(id,action,options){
   if(!['restore','connect','restart','logout'].includes(action))throw Error('Unsupported lifecycle action');
   const entry=this.#entry(id);
   if(entry.busy)throw Error('Runtime operation in progress');
   entry.busy=true;
   try{
     await entry.scoped.assertOwnership();
     if(entry.retiring)throw Error('Runtime retiring');
     return await entry.manager[action](id,options);
   }finally{entry.busy=false}
 }
 async #send(entry,id,row,uploaded){
   return entry.scoped.runMessage(row,async store=>{
     if(entry.retiring)throw Error('Runtime retiring');
     // Only a typed pre-provider failure can be retried. Network errors
     // after provider invocation leave delivery uncertain, never replay.
     try{
       if(row.retry_expires_at&&!(Date.parse(row.retry_expires_at)>Date.now())){
         await store.markMessageFailed(row.id,new Error('Message deadline expired before dispatch'));
         return {status:'expired'};
       }
       if(uploaded!==undefined){
         const limit=({image:16,video:64,audio:16,document:100})[row.message_type];
         if(!Buffer.isBuffer(uploaded)||!limit||!uploaded.length||uploaded.length>limit*1024*1024||uploaded.length!==Number(row.media_size_bytes)){
           await store.markMessageFailed(row.id,new Error('Invalid direct upload before send'));return {status:'failed'};
         }
       }else if(['image','video','audio','document'].includes(row.message_type)&&!row.media_url){
         await store.markMessageFailed(row.id,new Error('Upload bytes unavailable before send'));return {status:'failed'};
       }
       const result=row.message_type==='text'?await entry.manager.sendText(id,row):
         ['image','video','audio','document'].includes(row.message_type)?await entry.manager.sendMedia(id,row,uploaded):
         await entry.manager.sendAction(id,row);
       return {status:'sent',result};
     }catch(error){
       const due=process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true'?safeTextRetryAt(row,error):null;
       if(due&&await store.scheduleSafeTextRetry(row,due))return {status:'retrying'};
       if(error instanceof PreSendUnavailableError){await store.markMessageFailed(row.id,error);return {status:'failed'};}
       // No blind failure update for ambiguous provider outcomes. Leave the
       // existing claim for operator reconciliation.
       throw error;
     }
   });
 }
 async dispatch(row,uploaded){
   const id=row?.session_id,entry=this.#entry(id);
   if(entry.busy)throw Error('Runtime operation in progress');
   entry.busy=true;
   try{return await this.#send(entry,id,row,uploaded)}
   finally{entry.busy=false}
 }
 async heartbeat(id){const entry=this.#entry(id);return entry.scoped.store.heartbeat(id)}
 async pollOnce(id){
   const entry=this.#entry(id);
   if(entry.busy)return {status:'busy'};
   entry.busy=true;
   try{
     const command=await entry.scoped.claimCommand();
     if(command){
       try{if(!['connect','restart','logout'].includes(command.command))throw Error('Unsupported lifecycle command');await entry.scoped.assertOwnership();await entry.manager[command.command](id)}
       catch(error){await entry.scoped.completeCommand(command,error);return {status:'command-failed'}}
       await entry.scoped.completeCommand(command);
       return {status:'command-completed'};
     }
     const row=await entry.scoped.claimMessage();
     if(!row)return {status:'idle'};
     return await this.#send(entry,id,row);
   }finally{entry.busy=false}
 }
 async dispatchById(id,messageId,uploaded){
   const entry=this.#entry(id);
   if(entry.busy)return {status:'busy'};
   entry.busy=true;
   try{
     const row=await entry.scoped.claimMessage(messageId);
     if(!row)return {status:'unavailable'};
     return await this.#send(entry,id,row,uploaded);
   }finally{entry.busy=false}
 }
 // This local retirement is NOT physical process fencing. It prevents new
 // calls and closes the local runtime without logging out the WhatsApp identity.
 // If shutdown fails, keep the revoked entry and refuse replacement.
 async retire(id){
   const entry=this.#entries.get(id);
   if(!entry)return;
   if(entry.busy)throw Error('Runtime operation in progress');
   if(entry.retiring)throw Error('Runtime retirement in progress');
   entry.retiring=true;entry.scoped.revoke();
   try{
     await entry.manager.disconnectRuntime(id);
     this.#entries.delete(id);
   }finally{entry.retiring=false}
 }
}
