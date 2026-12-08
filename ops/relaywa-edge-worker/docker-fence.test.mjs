import test from 'node:test';
import assert from 'node:assert/strict';
import {createDockerFence} from './docker-fence.mjs';
const source={id:'a'.repeat(64),name:'synthetic-primary'},target={id:'b'.repeat(64),name:'synthetic-standby'};
const plan={sourceInstance:'instance-a',targetInstance:'instance-b'};
function fixture(){
 const calls=[],rows=new Map([source,target].map(c=>[c.id,[c.id,'/'+c.name,{Status:'exited',Running:false,Restarting:false,Pid:0},{Name:'unless-stopped'},false,{}]]));
 const gates={lock:true,sourceRestartBlocked:true,targetStartBlocked:true,inventoryVerified:true};
 const fence=createDockerFence({source,target,verifyHostLock:async()=>gates.lock,verifySupervisors:async()=>gates,execute:async args=>{
  calls.push(args);
  const row=rows.get(args.at(-1));assert.ok(row);
  if(args[0]==='inspect')return JSON.stringify(row);
  assert.deepEqual(args.slice(0,2),['update','--restart=no']);row[3].Name='no';return '';
 }});
 return {calls,rows,gates,fence};
}
test('only pinned stopped containers have restart policy disabled',async()=>{
 const {fence,calls}=fixture();
 assert.equal((await fence.establishFence('incident',plan)).sourceRestartBlocked,true);
 assert.deepEqual(calls.filter(c=>c[0]==='update'),[['update','--restart=no',source.id],['update','--restart=no',target.id]]);
 assert.equal((await fence.verifyFence('incident',plan)).targetRuntimeStopped,true);
});
test('running or restarting source or target refuses mutation',async()=>{
 for(const container of [source,target])for(const state of [{Status:'running',Running:true,Restarting:false,Pid:42},{Status:'restarting',Running:false,Restarting:true,Pid:0}]){
  const {fence,calls,rows}=fixture();rows.get(container.id)[2]=state;
  await assert.rejects(()=>fence.establishFence('incident',plan),/already be stopped/);
  assert.equal(calls.some(c=>c[0]==='update'),false);
 }
});
test('missing host lock or supervisor proof blocks all Docker mutations',async()=>{
 for(const k of ['lock','sourceRestartBlocked','targetStartBlocked','inventoryVerified']){
  const {fence,calls,gates}=fixture();gates[k]=false;
  await assert.rejects(()=>fence.establishFence('incident',plan),/not verified/);assert.equal(calls.length,0);
 }
});
test('changed identity and managed containers are rejected',async()=>{
 for(const patch of [row=>row[1]='/different',row=>row[4]=true,row=>row[5]={'com.docker.compose.project':'test'}]){
  const {fence,calls,rows}=fixture();patch(rows.get(source.id));
  await assert.rejects(()=>fence.establishFence('incident',plan));assert.equal(calls.some(c=>c[0]==='update'),false);
 }
});
test('restart policy drift invalidates previously verified fence',async()=>{
 const {fence,rows}=fixture();await fence.establishFence('incident',plan);rows.get(source.id)[3].Name='always';
 await assert.rejects(()=>fence.verifyFence('incident',plan),/not verified/);
});
