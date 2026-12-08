// Staged adapter for the existing Baileys/Chromium manager interfaces.
// Create ONE store per ownership generation, not a mutable global grant map.
// transport must target the future authenticated, transactionally fenced bridge.
import { AsyncLocalStorage } from 'node:async_hooks';
import { captureOwnership, captureWork } from './runtime-ownership-grant.js';

export function createScopedRuntimeStore(row,workerId,transport){
 const grant=captureOwnership(row,workerId);
 if(typeof transport!=='function')throw new Error('Missing scoped transport');
 const workContext=new AsyncLocalStorage();
 let revoked=false;
 function check(sessionId){
   if(revoked)throw new Error('Runtime ownership revoked');
   if(sessionId!==grant.sessionId)throw new Error('Runtime session mismatch');
 }
 async function call(path,fields={}){
   check(grant.sessionId);
   const body={...fields,sessionId:grant.sessionId,organizationId:grant.organizationId,workerId:grant.workerId,ownershipEpoch:grant.epoch};
   const result=await transport(path,body);
   if(result?.ownershipAccepted!==true){revoked=true;throw new Error('Runtime ownership not accepted')}
   check(grant.sessionId);
   return result;
 }
 async function sessionCall(sessionId,path,fields){check(sessionId);return call(path,fields)}
 function workFields(id){
   check(grant.sessionId);
   const context=workContext.getStore();
   const work=context?.claim;
   if(!context?.active||!work||work.id!==id)throw new Error('Missing immutable work claim context');
   return {messageId:work.id,attempt:work.attempt};
 }
 const store={
   getSessionEngine:async id=>(await sessionCall(id,'/engine')).engine,
   heartbeat:async id=>sessionCall(id,'/sessions/heartbeat',{leaseMs:45000}),
   setStatus:(id,status,details={})=>sessionCall(id,'/sessions/status',{status,details}),
   ensureSessionKey:async id=>{check(id)}, // server creates keys on connected status
   setQr:(id,qr,ttlMs=60000)=>sessionCall(id,'/sessions/qr',{qr,ttlMs}),
   event:(id,eventType,payload={})=>sessionCall(id,'/sessions/event',{eventType,payload}),
   incrementReconnect:async(id,error)=>Number((await sessionCall(id,'/sessions/reconnect',{error:String(error?.message??error??'').slice(0,2000)})).attempts),
   getReconnectAttempts:async id=>Number((await sessionCall(id,'/sessions/reconnect-attempts')).attempts),
   syncProfile:(id,profile)=>sessionCall(id,'/sessions/profile',{profile}),
   upsertContact:(id,contact)=>sessionCall(id,'/sessions/contact',{contact}),
   updateProfileFromContact:(id,contact)=>sessionCall(id,'/sessions/profile-from-contact',{contact}),
   upsertChat:(id,chat)=>sessionCall(id,'/sessions/chat',{chat}),
   upsertGroup:(id,group)=>sessionCall(id,'/sessions/group',{group}),
   saveInboundMessage:async(id,message)=>(await sessionCall(id,'/sessions/inbound',{message})).saved,
   markMessageSent:(id,providerMessageId)=>call('/messages/sent',{...workFields(id),providerMessageId}),
   markMessageFailed:(id,error)=>call('/messages/failed',{...workFields(id),error:String(error?.message??error).slice(0,2000)}),
   scheduleSafeTextRetry:async(message)=>(await call('/messages/retry-before-send',workFields(message.id))).scheduled===true,
 };
 return Object.freeze({
   grant,store:Object.freeze(store),
   revoke(){revoked=true},
   isRevoked(){return revoked},
   assertOwnership:async()=>{await call('/sessions/assert-ownership')},
   async claimMessage(messageId){
     const result=await call(messageId?'/messages/claim':'/messages/poll',messageId?{messageId}:{});
     const row=result.message??null;
     if(row){
       captureWork(grant,row);
       for(const field of ['action_payload','raw_payload']){
         if(typeof row[field]==='string')row[field]=JSON.parse(row[field]);
       }
     }
     return row;
   },
   async claimCommand(){
     const row=(await call('/commands/claim')).command??null;
     if(row)captureWork(grant,row);
     return row;
   },
   async completeCommand(row,error){
     const claim=captureWork(grant,row);
     return call(error===undefined?'/commands/complete':'/commands/fail',{commandId:claim.id,attempt:claim.attempt,...(error===undefined?{}:{error:String(error?.message??error).slice(0,2000)})});
   },
   async runMessage(row,send){
     check(grant.sessionId);
     const claim=captureWork(grant,row);
     // Check immediately before entering the provider operation. This is a
     // DB guard only, not a replacement for hard process/socket fencing.
     await call('/messages/assert-claim',{messageId:claim.id,attempt:claim.attempt});
     const context={claim,active:true};
     try{return await workContext.run(context,()=>send(store));}
     finally{context.active=false;}
   }
 });
}
