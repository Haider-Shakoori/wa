import {readFile,writeFile,mkdir,cp,realpath,readdir} from 'node:fs/promises';
import {resolve,dirname,relative,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {patchLegacyBridge,patchLegacySession,patchLegacyDirectory,patchLegacyMessages} from './patch-legacy-ownership-guards.mjs';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const [liveInput,outInput]=process.argv.slice(2);
if(!liveInput||!outInput)throw Error('Usage: stage-fenced-callback-bridge.mjs <production API src snapshot> <new staging src directory>');
const live=await realpath(liveInput),out=resolve(outInput);
const rel=relative(live,out);
if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw Error('Output must be outside the production source directory');
await mkdir(out,{recursive:false});
for(const entry of await readdir(live))await cp(resolve(live,entry),resolve(out,entry),{recursive:true,errorOnExist:true,force:false});
await cp(resolve(repo,'apps/api/src/worker-ownership'),resolve(out,'worker-ownership'),{recursive:true,errorOnExist:true,force:false});
await cp(resolve(repo,'ops/relaywa-edge-worker/fenced-worker-callback.controller.ts'),resolve(out,'worker-bridge/fenced-worker-callback.controller.ts'),{errorOnExist:true,force:false});
await cp(resolve(repo,'ops/relaywa-edge-worker/background-worker.controller.ts'),resolve(out,'worker-bridge/background-worker.controller.ts'),{errorOnExist:true,force:false});
for(const [file,patch] of [['worker-bridge.controller.ts',patchLegacyBridge],['worker-session.controller.ts',patchLegacySession],['worker-directory.controller.ts',patchLegacyDirectory],['worker-messages.controller.ts',patchLegacyMessages]]){
 const path=resolve(out,'worker-bridge',file);
 await writeFile(path,patch(await readFile(path,'utf8')));
}
// Preserve live message service except for explicit instance-bound routing.
const messagesPath=resolve(out,'messages/messages.service.ts');
let messages=await readFile(messagesPath,'utf8');
function exact(source,anchor,replacement){
 if(source.split(anchor).length!==2)throw Error('Unexpected fenced dispatch routing anchor');
 return source.replace(anchor,replacement);
}
messages="import { resolveFencedDispatch } from '../worker-ownership/fenced-dispatch-routing';\n"+messages;
messages=exact(messages,"const owner=await this.db.query<{worker_id:string}>('SELECT worker_id FROM whatsapp_sessions WHERE id=$1 AND organization_id=$2',[sessionId,organizationId]);","const owner=await this.db.query<{worker_id:string;ownership_instance_id:string|null}>('SELECT worker_id,ownership_instance_id FROM whatsapp_sessions WHERE id=$1 AND organization_id=$2',[sessionId,organizationId]);");
messages=exact(messages,"    const secret=process.env.WORKER_DISPATCH_SECRET||process.env.JWT_SECRET;\n    const payload=file?new Uint8Array(file):undefined;","    const instanceId=owner.rows[0]?.ownership_instance_id;\n    const secret=process.env.WORKER_DISPATCH_SECRET||process.env.JWT_SECRET;\n    const payload=file?new Uint8Array(file):undefined;");
messages=exact(messages,"      const routes=JSON.parse(process.env.WORKER_DISPATCH_URLS||'{}') as Record<string,string>;","      if(instanceId){\n        const route=resolveFencedDispatch(instanceId,sessionId,message.id);\n        const response=await fetch(route.url,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+route.secret,...(file?{'content-type':'application/octet-stream'}:{})},...(payload?{body:payload}:{}),signal:AbortSignal.timeout(120000)});\n        if(!response.ok)throw new ServiceUnavailableException({message:'Fenced worker response unavailable. Check message status before retrying.',messageId:message.id});\n        return await this.get(organizationId,sessionId,message.id);\n      }\n      const routes=JSON.parse(process.env.WORKER_DISPATCH_URLS||'{}') as Record<string,string>;");
messages=exact(messages,"      // A transport timeout can have an unknown outcome. Do not retry or mark an in-flight send failed.","      // A fenced dispatch may have an unknown outcome. Never change its queue state from an ambiguous response.\n      if(instanceId)throw new ServiceUnavailableException({message:'Fenced worker response unavailable. Check message status before retrying.',messageId:message.id});\n      // A transport timeout can have an unknown outcome. Do not retry or mark an in-flight send failed.");
// An in-flight legacy dispatch can overlap a committed ownership change.
// Lock the current session before any queued failure write; never update
// a fenced session based on a pre-transfer legacy dispatch result.
messages=exact(messages,`await this.db.query("UPDATE whatsapp_messages SET status='failed',last_error=$2,failed_at=now(),updated_at=now() WHERE id=$1 AND status='queued' AND retry_pending=false",[message.id,String(error instanceof Error?error.message:error).slice(0,2000)]);`,`await this.db.transaction(async client=>{
        const current=await client.query<{ownership_instance_id:string|null}>('SELECT ownership_instance_id FROM whatsapp_sessions WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL FOR UPDATE',[sessionId,organizationId]);
        if(current.rows.length===1&&current.rows[0].ownership_instance_id===null)await client.query("UPDATE whatsapp_messages SET status='failed',last_error=$2,failed_at=now(),updated_at=now() WHERE id=$1 AND session_id=$3 AND organization_id=$4 AND status='queued' AND retry_pending=false",[message.id,String(error instanceof Error?error.message:error).slice(0,2000),sessionId,organizationId]);
      });`);
await writeFile(messagesPath,messages);
// Prevent a quarantined lifecycle request from silently becoming stuck
// queued work. Hold the same session lock as enrollment.
const sessionsPath=resolve(out,'sessions/sessions.service.ts');
let sessions=await readFile(sessionsPath,'utf8');
sessions="import { requestDynamicLifecycle } from '../worker-ownership/dynamic-runtime-admission';\n"+sessions;
sessions=exact(sessions,"    await this.db.query(\n      `INSERT INTO whatsapp_session_commands\n        (id, organization_id, session_id, command, status)\n       VALUES ($1, $2, $3, $4, 'queued')`,\n      [commandId, organizationId, sessionId, action],\n    );","    await this.db.transaction(async client=>{\n      if(process.env.FENCED_DYNAMIC_ADMISSION_ENABLED==='true'){\n        try{await requestDynamicLifecycle(client,organizationId,sessionId,action,commandId)}catch{throw new ConflictException('Session runtime unavailable or lifecycle operation pending');}\n        return;\n      }\n      const locked=await client.query('SELECT id FROM whatsapp_sessions WHERE id=$1 AND organization_id=$2 AND deleted_at IS NULL FOR UPDATE',[sessionId,organizationId]);\n      if(locked.rowCount!==1)throw new NotFoundException('Session not found');\n      const inactive=await client.query('SELECT session_id FROM relaywa_inactive_session_dispositions WHERE session_id=$1 AND organization_id=$2',[sessionId,organizationId]);\n      if(inactive.rowCount)throw new ConflictException('Session requires supervised reconnection after runtime migration');\n      await client.query(`INSERT INTO whatsapp_session_commands (id, organization_id, session_id, command, status) VALUES ($1,$2,$3,$4,'queued')`,[commandId,organizationId,sessionId,action]);\n    });");
await writeFile(sessionsPath,sessions);
const modulePath=resolve(out,'app.module.ts');
let source=await readFile(modulePath,'utf8');
const anchor='controllers: [AppController, WorkerBridgeController,';
if(source.split(anchor).length!==2||source.includes('FencedWorkerCallbackController'))throw Error('Unexpected module registration');
source="import { BackgroundWorkerController } from './worker-bridge/background-worker.controller';\nimport { FencedWorkerCallbackController } from './worker-bridge/fenced-worker-callback.controller';\n"+source.replace(anchor,'controllers: [AppController, FencedWorkerCallbackController, BackgroundWorkerController, WorkerBridgeController,');
await writeFile(modulePath,source);
console.log('STAGED_DISABLED_FENCED_CALLBACK_BRIDGE');
