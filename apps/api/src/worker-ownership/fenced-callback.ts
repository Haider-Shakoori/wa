import type { PoolClient } from 'pg';
import { lockRuntimeOwnership, lockOwnedClaim, renewOwnedSession, completeOwnedMessage, completeOwnedCommand, retryOwnedMessage } from './runtime-fence';
import { claimFencedOutbound, claimFencedCommand } from './fenced-acquisition';
import type { OwnershipGrant } from './runtime-fence';

type Body=Record<string,unknown>;
// This principal must come from future verified runtime-instance authentication,
// never from request JSON or a shared worker secret alone.
type Principal={workerId:string};
type RunTransaction=<T>(fn:(client:PoolClient)=>Promise<T>)=>Promise<T>;
const sessionPaths=new Set(['/engine','/sessions/status','/sessions/qr','/sessions/event','/sessions/profile','/sessions/profile-from-contact','/sessions/contact','/sessions/chat','/sessions/group','/sessions/inbound','/sessions/reconnect','/sessions/reconnect-attempts','/sessions/recovered','/sessions/recovery-failed']);
const string=(v:unknown):string=>typeof v==='string'?v:'';
const denied=()=>({ownershipAccepted:false} as const);

// Staging adapter: not registered as an HTTP controller. All delegated
// mutations must use the passed transaction client, not a second DB connection.
export async function handleFencedCallback(
 transaction:RunTransaction,principal:Principal,path:string,body:Body,
 delegate:(client:PoolClient,path:string,body:Body)=>Promise<Record<string,unknown>>
):Promise<Record<string,unknown>>{
 if(!principal?.workerId||body.workerId!==principal.workerId)return denied();
 const grant:OwnershipGrant={workerId:principal.workerId,sessionId:string(body.sessionId),organizationId:string(body.organizationId),epoch:string(body.ownershipEpoch)};
 if(!sessionPaths.has(path)&&!['/sessions/assert-ownership','/sessions/heartbeat','/messages/poll','/messages/claim','/commands/claim','/messages/assert-claim','/messages/retry-before-send','/messages/sent','/messages/failed','/commands/complete','/commands/fail'].includes(path))return denied();
 return transaction(async client=>{
   if(path==='/sessions/heartbeat'){
     return {ownershipAccepted:await renewOwnedSession(client,grant,Number(body.leaseMs))};
   }
   if(path==='/sessions/assert-ownership')return {ownershipAccepted:await lockRuntimeOwnership(client,grant)};
   if(path==='/messages/poll'||path==='/messages/claim'||path==='/commands/claim'){
     if(!await lockRuntimeOwnership(client,grant))return denied();
     if(path==='/commands/claim')return {ownershipAccepted:true,command:await claimFencedCommand(client,grant)};
     const id=path==='/messages/claim'?string(body.messageId):null;
     if(path==='/messages/claim'&&!id)return denied();
     return {ownershipAccepted:true,message:await claimFencedOutbound(client,grant,id,process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true',process.env.STRIPE_MODE==='live')};
   }
   if(path.startsWith('/messages/')){
     const work={...grant,id:string(body.messageId),attempt:string(body.attempt)};
     if(!work.id)return denied();
     if(path==='/messages/assert-claim')return {ownershipAccepted:await lockOwnedClaim(client,'message',work)};
     if(path==='/messages/retry-before-send')return process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true'?retryOwnedMessage(client,work):{ownershipAccepted:true,scheduled:false};
     const accepted=path==='/messages/sent'
       ?await completeOwnedMessage(client,work,{kind:'sent',providerId:string(body.providerMessageId)})
       :await completeOwnedMessage(client,work,{kind:'failed',error:string(body.error).slice(0,2000)});
     return {ownershipAccepted:accepted,updated:accepted};
   }
   if(path.startsWith('/commands/')){
     const work={...grant,id:string(body.commandId),attempt:string(body.attempt)};
     if(!work.id)return denied();
     const accepted=await completeOwnedCommand(client,work,path==='/commands/fail'?string(body.error).slice(0,2000):undefined);
     return {ownershipAccepted:accepted,updated:accepted};
   }
   if(!await lockRuntimeOwnership(client,grant))return denied();
   const result=await delegate(client,path,{...body,workerId:grant.workerId,sessionId:grant.sessionId,organizationId:grant.organizationId,ownershipEpoch:grant.epoch});
   return {...result,ownershipAccepted:true};
 });
}
