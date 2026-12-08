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
for(const [file,patch] of [['worker-bridge.controller.ts',patchLegacyBridge],['worker-session.controller.ts',patchLegacySession],['worker-directory.controller.ts',patchLegacyDirectory],['worker-messages.controller.ts',patchLegacyMessages]]){
 const path=resolve(out,'worker-bridge',file);
 await writeFile(path,patch(await readFile(path,'utf8')));
}
const modulePath=resolve(out,'app.module.ts');
let source=await readFile(modulePath,'utf8');
const anchor='controllers: [AppController, WorkerBridgeController,';
if(source.split(anchor).length!==2||source.includes('FencedWorkerCallbackController'))throw Error('Unexpected module registration');
source="import { FencedWorkerCallbackController } from './worker-bridge/fenced-worker-callback.controller';\n"+source.replace(anchor,'controllers: [AppController, FencedWorkerCallbackController, WorkerBridgeController,');
await writeFile(modulePath,source);
console.log('STAGED_DISABLED_FENCED_CALLBACK_BRIDGE');
