// Production bridge staging overlay: not part of the default API build.
// Copy into apps/api/src/worker-bridge only in an isolated staging checkout.
import { Body, Controller, ForbiddenException, Headers, HttpCode, Post } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { WorkerSessionController } from './worker-session.controller';
import { WorkerDirectoryController } from './worker-directory.controller';
import { WorkerMessagesController } from './worker-messages.controller';
import { handleInstanceCallback } from '../worker-ownership/runtime-instance-callback';

type Input=Record<string,unknown>;
@Controller('internal/worker/fenced')
export class FencedWorkerCallbackController {
 constructor(private readonly db:DatabaseService){}
 @Post('callback') @HttpCode(200)
 async callback(@Headers('authorization') authorization:string|undefined,@Body() request:Input){
  // Do NOT enable merely because the schema exists. Enrollment, all legacy
  // path guards, acquisition and process fencing are separate rollout gates.
  if(process.env.FENCED_WORKER_CALLBACKS_ENABLED!=='true')throw new ForbiddenException();
  const result=await handleInstanceCallback(fn=>this.db.transaction(fn),authorization,request?.path,request?.body,(client,path,body)=>this.delegate(client,path,body));
  if(result.ownershipAccepted!==true)throw new ForbiddenException('Runtime ownership rejected');
  return result;
 }
 private async delegate(client:PoolClient,path:string,body:Input):Promise<Record<string,unknown>>{
  // Existing business logic remains unchanged. Every query and nested
  // transaction uses the same connection with the ownership row locked.
  // The legacy controller's authentication is invoked only AFTER the new
  // instance token and session binding have been independently verified.
  const scoped={
   query:(sql:string,params:unknown[]=[])=>client.query(sql,params),
   transaction:<T>(fn:(c:PoolClient)=>Promise<T>)=>fn(client)
  } as unknown as DatabaseService;
  const legacySecret=process.env.WORKER_DISPATCH_SECRET;
  if(!legacySecret)throw new ForbiddenException();
  const internal='Bearer '+legacySecret;
  const sessions=new WorkerSessionController(scoped);
  const directory=new WorkerDirectoryController(scoped);
  const messages=new WorkerMessagesController(scoped);
  switch(path){
   case '/engine':return sessions.engine(internal,body);
   case '/sessions/status':return sessions.status(internal,body);
   case '/sessions/qr':return sessions.qr(internal,body);
   case '/sessions/event':return sessions.event(internal,body);
   case '/sessions/profile':return sessions.profile(internal,body);
   case '/sessions/profile-from-contact':return sessions.profileFromContact(internal,body);
   case '/sessions/contact':return directory.contact(internal,body);
   case '/sessions/chat':return directory.chat(internal,body);
   case '/sessions/group':return directory.group(internal,body);
   case '/sessions/inbound':return messages.inbound(internal,body);
   case '/sessions/reconnect':return sessions.reconnect(internal,body);
   case '/sessions/reconnect-attempts':return sessions.attempts(internal,body);
   case '/sessions/recovered':return sessions.recovered(internal,body);
   case '/sessions/recovery-failed':return sessions.recoveryFailed(internal,body);
   default:throw new ForbiddenException();
  }
 }
}
