import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createFencedCallbackTransport} from '../src/fenced-callback-transport.js';
test('fenced transport uses instance token only and does not follow redirects',async()=>{
 const token=randomBytes(32).toString('base64url');
 let calls=0;
 const transport=createFencedCallbackTransport({apiUrl:'https://example.invalid',token,fetchImpl:async(url,options)=>{
  calls++;assert.equal(url.href,'https://example.invalid/internal/worker/fenced/callback');
  assert.equal(options.redirect,'error');assert.equal(options.headers.authorization,'Bearer '+token);
  assert.deepEqual(JSON.parse(options.body),{path:'/sessions/heartbeat',body:{sessionId:'test',ownershipEpoch:'1'}});
  return {status:200,ok:true,json:async()=>({ownershipAccepted:true})};
 }});
 assert.deepEqual(await transport('/sessions/heartbeat',{sessionId:'test',ownershipEpoch:'1'}),{ownershipAccepted:true});
 assert.equal(calls,1);
 assert.throws(()=>createFencedCallbackTransport({apiUrl:'http://example.invalid',token}),/HTTPS/);
 assert.throws(()=>createFencedCallbackTransport({apiUrl:'https://example.invalid',token:'legacy-secret'}),/token/);
});
test('rejected or ambiguous callback is not retried',async()=>{
 const token=randomBytes(32).toString('base64url');
 let calls=0;
 const transport=createFencedCallbackTransport({apiUrl:'https://example.invalid',token,fetchImpl:async()=>{calls++;return {status:403,ok:false}}});
 assert.deepEqual(await transport('/sessions/status',{}),{ownershipAccepted:false});assert.equal(calls,1);
 const broken=createFencedCallbackTransport({apiUrl:'https://example.invalid',token,fetchImpl:async()=>{calls++;throw Error('timeout')}});
 await assert.rejects(()=>broken('/messages/sent',{}),/timeout/);assert.equal(calls,2);
});
