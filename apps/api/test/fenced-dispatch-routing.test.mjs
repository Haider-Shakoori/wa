import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,chmod,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';
const src=await readFile(new URL('../src/worker-ownership/fenced-dispatch-routing.ts',import.meta.url),'utf8');
const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {resolveFencedDispatch}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
test('private per-instance route files are read dynamically without legacy fallback',async()=>{
 const root=await mkdtemp(join(tmpdir(),'relaywa-route-fixture-'));
 const old=process.env.FENCED_WORKER_DISPATCH_ROUTE_DIR,oldRoutes=process.env.FENCED_WORKER_DISPATCH_ROUTES;
 try{
  const id=randomUUID(),other=randomUUID(),session=randomUUID(),message=randomUUID(),secret=randomBytes(32).toString('base64url');
  const file=join(root,id+'.json');
  process.env.FENCED_WORKER_DISPATCH_ROUTE_DIR=root;
  process.env.FENCED_WORKER_DISPATCH_ROUTES=JSON.stringify({[id]:{url:'http://127.0.0.1:39000',secret}});
  assert.throws(()=>resolveFencedDispatch(id,session,message),{code:'ENOENT'});
  await writeFile(file,JSON.stringify({instanceId:other,url:'http://127.0.0.1:39445',secret}),{mode:0o600});
  assert.throws(()=>resolveFencedDispatch(id,session,message),/instance mismatch/);
  await writeFile(file,JSON.stringify({instanceId:id,url:'http://127.0.0.1:39445',secret}));
  assert.deepEqual(resolveFencedDispatch(id,session,message),{url:'http://127.0.0.1:39445/fenced-dispatch/'+session+'/'+message,secret});
  await chmod(file,0o644);
  assert.throws(()=>resolveFencedDispatch(id,session,message),/Untrusted/);
  await chmod(file,0o600);
  await symlink(file,join(root,other+'.json'));
  assert.throws(()=>resolveFencedDispatch(other,session,message));
  await writeFile(file,JSON.stringify({instanceId:id,url:'https://example.invalid',secret}));
  assert.throws(()=>resolveFencedDispatch(id,session,message),/private same-host/);
 }finally{
  if(old===undefined)delete process.env.FENCED_WORKER_DISPATCH_ROUTE_DIR;else process.env.FENCED_WORKER_DISPATCH_ROUTE_DIR=old;
  if(oldRoutes===undefined)delete process.env.FENCED_WORKER_DISPATCH_ROUTES;else process.env.FENCED_WORKER_DISPATCH_ROUTES=oldRoutes;
  await rm(root,{recursive:true,force:true});
 }
});
