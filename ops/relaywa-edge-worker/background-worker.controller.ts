// Background jobs intentionally separated from the fenced WhatsApp runtime.
// A new dedicated credential authorizes only these global service operations.
// Never accept arbitrary callback paths or worker IDs from the caller.
import {Body,Controller,ForbiddenException,Headers,HttpCode,Post} from '@nestjs/common';
import {timingSafeEqual} from 'node:crypto';
import {DatabaseService} from '../database/database.service';
import {WorkerAlertsController} from './worker-alerts.controller';
import {WorkerWebhooksController} from './worker-webhooks.controller';
type Input=Record<string,unknown>;
@Controller('internal/worker/background')
export class BackgroundWorkerController{
 constructor(private readonly db:DatabaseService){}
 @Post('callback') @HttpCode(200)
 async callback(@Headers('authorization') header:string|undefined,@Body() input:Input){
  const secret=process.env.RELAYWA_BACKGROUND_TOKEN,legacy=process.env.WORKER_DISPATCH_SECRET;
  if(process.env.RELAYWA_BACKGROUND_ENABLED!=='true'||!secret||!legacy||secret===legacy||!/^[A-Za-z0-9_-]{43}$/.test(secret))throw new ForbiddenException();
  const actual=Buffer.from(header??''),expected=Buffer.from('Bearer '+secret);
  if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new ForbiddenException();
  if(!input||typeof input.path!=='string'||!input.body||typeof input.body!=='object'||Array.isArray(input.body))throw new ForbiddenException();
  const body={...input.body as Input,workerId:'relaywa-background-services'};
  const auth='Bearer '+legacy,alerts=new WorkerAlertsController(this.db),webhooks=new WorkerWebhooksController(this.db);
  switch(input.path){
   case '/health-scan':return alerts.healthScan(auth,body);
   case '/alerts/admins':return alerts.admins(auth,body);
   case '/alerts/claim':return alerts.claim(auth,body);
   case '/alerts/sent':return alerts.sent(auth,body);
   case '/alerts/reschedule':return alerts.reschedule(auth,body);
   case '/billing/claim':return alerts.billingClaim(auth,body);
   case '/billing/sent':return alerts.billingSent(auth,body);
   case '/billing/failed':return alerts.billingFailed(auth,body);
   case '/webhooks/enqueue':return webhooks.enqueue(auth,body);
   case '/webhooks/claim':return webhooks.claim(auth,body);
   case '/webhooks/claim-enqueued':return webhooks.claimEnqueued(auth,body);
   case '/webhooks/delivered':return webhooks.delivered(auth,body);
   case '/webhooks/reschedule':return webhooks.reschedule(auth,body);
   default:throw new ForbiddenException();
  }
 }
}
