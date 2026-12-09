import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createBackgroundTransport,runBackgroundServices} from '../src/background-services.js';
test('background credential cannot invoke any runtime callback and ambiguous claim is not replayed',async()=>{
 let calls=0;const token=randomBytes(32).toString('base64url');
 const call=createBackgroundTransport({apiUrl:'https://example.invalid',token,fetchImpl:async(url,options)=>{
  calls++;assert.equal(url,'https://example.invalid/internal/worker/background/callback');assert.equal(options.redirect,'error');assert.equal(options.headers.authorization,'Bearer '+token);
  assert.equal(JSON.parse(options.body).path,'/webhooks/claim-enqueued');throw Error('ambiguous');
 }});
 for(const path of ['/messages/claim','/sessions/status','/commands/claim','/alerts/queue','/engine','/sessions/heartbeat'])await assert.rejects(()=>call(path),/not allowed/);
 assert.equal(calls,0);await assert.rejects(()=>call('/webhooks/claim-enqueued'),/ambiguous/);assert.equal(calls,1);
});
test('background loop preserves webhook delivery and health scan after ambiguous alert acknowledgement',async()=>{
 const controller=new AbortController(),steps=[];
 const store={scanOperationalHealth:async()=>steps.push('health'),claimNextSystemAlert:async()=>({id:'a'}),markSystemAlertSent:async()=>{steps.push('ack');throw Error('ambiguous')},rescheduleSystemAlert:async()=>steps.push('reschedule')};
 await runBackgroundServices({store,alertMailer:{isConfigured:()=>true,deliver:async()=>steps.push('smtp')},claimWebhookSafely:async()=>({id:'w'}),deliverWebhook:async()=>steps.push('webhook'),signal:controller.signal,now:()=>1000,wait:async()=>controller.abort(),report:code=>steps.push(code)});
 assert.deepEqual(steps,['health','smtp','ack','alert-processing-failed','webhook']);
});
