import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {generateKeyPairSync,sign} from 'node:crypto';
const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const source=(await readFile(new URL('./export-worker.mjs',import.meta.url),'utf8')).replace(/const publicKey='[^']+';/,"const publicKey='"+publicKey.export({type:'spki',format:'der'}).toString('base64')+"';");
const worker=(await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).default;
function req(path,{stamp=String(Date.now()),signedPath=path,method='GET'}={}){
 const sig=sign('sha256',Buffer.from(['relaywa-analytics-export-v1',method,signedPath,stamp].join('\n')),{key:privateKey,dsaEncoding:'ieee-p1363'}).toString('base64');
 return new Request('https://test.invalid'+path,{method,headers:{'x-relaywa-timestamp':stamp,'x-relaywa-signature':sig}});
}
let reads=0;
const env={DB:{prepare(sql){reads++;assert.match(sql,/^SELECT /);return {first:async()=>({max_id:7034}),bind:(...args)=>{assert.deepEqual(args,[0,7034]);return {all:async()=>({success:true,results:[{id:1}]})}}};}}};
test('unsigned, expired and tampered requests never touch D1',async()=>{
 const before=reads;
 for(const r of [new Request('https://test.invalid/v1/high'),req('/v1/high',{stamp:String(Date.now()-120000)}),req('/v1/page?after=0&high=7034',{signedPath:'/v1/high'})])assert.equal((await worker.fetch(r,env)).status,401);
 assert.equal(reads,before);
});
test('valid signed request reads high-water mark without caching',async()=>{const r=await worker.fetch(req('/v1/high'),env);assert.equal(r.status,200);assert.deepEqual(await r.json(),{max_id:7034});assert.match(r.headers.get('cache-control'),/no-store/);});
test('valid signed page is bounded and read-only',async()=>{const r=await worker.fetch(req('/v1/page?after=0&high=7034'),env);assert.equal(r.status,200);assert.deepEqual(await r.json(),{rows:[{id:1}]});});
test('unexpected paths, methods and query parameters are rejected',async()=>{assert.equal((await worker.fetch(req('/v1/high',{method:'POST'}),env)).status,404);assert.equal((await worker.fetch(req('/v1/page?after=0&high=7034&extra=1'),env)).status,400);assert.equal((await worker.fetch(req('/v1/high?x=1'),env)).status,400);});
