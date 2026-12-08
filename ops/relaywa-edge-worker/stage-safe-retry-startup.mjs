// Guarded production startup flag overlay for existing immutable container environments.
// Stage only; mount-local marker must be root-owned and is never supplied by an HTTP request.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const replace=(s,a,b)=>{if(s.split(a).length!==2)throw Error('Unexpected startup anchor');return s.replace(a,b)};
export function patchApiStartup(s){
 s=replace(s,"import 'reflect-metadata';","import 'reflect-metadata';\nimport { readFileSync } from 'node:fs';\nimport { join } from 'node:path';");
 return replace(s,"  assertProductionConfig();",`  if (process.env.SAFE_OUTBOUND_RETRIES_ENABLED === undefined) {
    try {
      if (readFileSync(join(__dirname, 'safe-outbound-retries.enabled'), 'utf8').trim() === 'enabled') {
        process.env.SAFE_OUTBOUND_RETRIES_ENABLED = 'true';
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  console.log('[startup] safe outbound retries: ' + (process.env.SAFE_OUTBOUND_RETRIES_ENABLED === 'true' ? 'enabled' : 'disabled'));
  assertProductionConfig();`);
}
export function patchWorkerStartup(s){
 s=replace(s,"import { randomUUID } from 'node:crypto';","import { randomUUID } from 'node:crypto';\nimport { readFileSync } from 'node:fs';");
 return replace(s,"export async function startWorker() {",`export async function startWorker() {
  if (process.env.SAFE_OUTBOUND_RETRIES_ENABLED === undefined) {
    try {
      if (readFileSync(new URL('./safe-outbound-retries.enabled', import.meta.url), 'utf8').trim() === 'enabled') {
        process.env.SAFE_OUTBOUND_RETRIES_ENABLED = 'true';
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  console.log('[startup] safe outbound retries: ' + (process.env.SAFE_OUTBOUND_RETRIES_ENABLED === 'true' ? 'enabled' : 'disabled'));`);
}
async function main(){
 const args=process.argv.slice(2);
 if(args.length!==3)throw Error('Usage: node stage-safe-retry-startup.mjs <API main.ts> <worker index.js> <new staging directory>');
 const [api,worker,out]=args.map(x=>resolve(x));
 await mkdir(out,{recursive:false});
 for(const [file,name,patch] of [[api,'main.ts',patchApiStartup],[worker,'index.js',patchWorkerStartup]]){
   const s=(await readFile(file,'utf8')).replace(/\r\n/g,'\n');
   await writeFile(resolve(out,name),patch(s),{flag:'wx'});
 }
 console.log('Startup flag overlay staged; no production files modified');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
