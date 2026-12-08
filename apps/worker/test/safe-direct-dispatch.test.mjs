import test from 'node:test';
import assert from 'node:assert/strict';
import {startDirectDispatch} from '../src/direct-dispatch.js';
import {PreSendUnavailableError} from '../src/outbound-retry-policy.js';
test('direct dispatch returns 202 only for a durable proven pre-send retry',async()=>{
 const previous=process.env.SAFE_OUTBOUND_RETRIES_ENABLED;process.env.SAFE_OUTBOUND_RETRIES_ENABLED='true';
 const id='12345678-1234-4234-8234-123456789abc';
 const row={id,session_id:'session',message_type:'text',status:'claimed',attempts:1,max_attempts:4,retry_expires_at:new Date(Date.now()+90000).toISOString()};
 let error=new PreSendUnavailableError(),scheduled=0,failed=0,claims=0;
 const store={claimDirectMessage:async()=>{claims++;return row},scheduleSafeTextRetry:async(m,d)=>{assert.equal(m.id,id);assert.ok(d.getTime()>Date.now());scheduled++;return true},markMessageFailed:async()=>{failed++},expireSafeTextRetries:async()=>{},listDueSafeTextRetries:async()=>[]};
 const dispatch=await startDirectDispatch({store,sessions:{sendText:async()=>{throw error}},secret:'test-only',port:0});
 try{
  const send=()=>fetch('http://127.0.0.1:'+dispatch.server.address().port+'/dispatch/'+id,{method:'POST',headers:{authorization:'Bearer test-only'}});
  let r=await send();assert.equal(r.status,202);assert.equal((await r.json()).status,'retrying');assert.equal(scheduled,1);assert.equal(failed,0);
  error=new Error('Connection Closed');r=await send();assert.equal(r.status,502);assert.equal(scheduled,1);assert.equal(failed,1);assert.equal(claims,2);
 }finally{await dispatch.close();if(previous===undefined)delete process.env.SAFE_OUTBOUND_RETRIES_ENABLED;else process.env.SAFE_OUTBOUND_RETRIES_ENABLED=previous}
});
