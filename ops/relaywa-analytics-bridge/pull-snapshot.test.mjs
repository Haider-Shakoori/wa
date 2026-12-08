import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,verify} from 'node:crypto';
import {createSignedReader,exportSnapshot} from './pull-snapshot.mjs';
const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const row=id=>({id,occurred_at:'2026-12-08 08:28:17',visit_day:'2026-12-08',visitor_key:'a'.repeat(64),path:'/register',country_code:'AF',traffic_type:'human',bot_family:null,device_type:'mobile',referrer_host:'google.com',is_excluded:0,bot_verification:'not_checked'});
test('reader signs exact path and never sends private key or follows redirects',async()=>{
 const stamp=1796720000000;
 const reader=createSignedReader({endpoint:'https://export.example.invalid',key:privateKey,now:()=>stamp,fetchImpl:async(url,options)=>{
  const path='/v1/page?after=0&high=3';
  assert.equal(url,'https://export.example.invalid'+path);
  assert.equal(options.redirect,'error');
  assert.equal(options.headers['x-relaywa-timestamp'],String(stamp));
  assert.equal(verify('sha256',Buffer.from(['relaywa-analytics-export-v1','GET',path,String(stamp)].join('\n')),{key:publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(options.headers['x-relaywa-signature'],'base64')),true);
  assert.equal(Object.keys(options.headers).length,2);
  return {ok:true,json:async()=>({rows:[row(1)]})};
 }});
 assert.equal((await reader('/v1/page?after=0&high=3')).rows.length,1);
 await assert.rejects(reader('/other'),/Invalid export path/);
 assert.throws(()=>createSignedReader({endpoint:'http://export.example.invalid',key:privateKey}),/HTTPS/);
});
test('bounded snapshot advances cursor, including gaps, and rejects out-of-order rows',async()=>{
 const paths=[];
 const result=await exportSnapshot({start:0,read:async path=>{paths.push(path);return path==='/v1/high'?{max_id:3}:path.includes('after=0')?{rows:[row(1)]}:{rows:[row(3)]};}});
 assert.deepEqual(result.rows.map(r=>r.id),[1,3]);assert.equal(result.high,3);
 assert.deepEqual(paths,['/v1/high','/v1/page?after=0&high=3','/v1/page?after=1&high=3']);
 await assert.rejects(exportSnapshot({start:0,read:async path=>path==='/v1/high'?{max_id:3}:{rows:[row(2),row(1)]}}),/Invalid source order/);
});
test('unchanged cursor makes no page requests',async()=>{
 const result=await exportSnapshot({start:7,read:async path=>{assert.equal(path,'/v1/high');return {max_id:7};}});
 assert.deepEqual(result.rows,[]);
});
