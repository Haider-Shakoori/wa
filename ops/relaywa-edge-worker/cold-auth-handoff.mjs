// Inactive same-host cold authentication-state handover primitive.
// NOT a coordinator: caller must hold an exclusive host lock and maintain
// verified process fencing (including restart prevention) throughout.
// Never invoke this against a running WhatsApp runtime.
import {constants} from 'node:fs';
import {lstat,realpath,readdir,mkdir,open,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve,relative,isAbsolute} from 'node:path';

const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
const worker=s=>typeof s==='string'&&/^[a-zA-Z0-9._:-]{1,120}$/.test(s);
const epoch=s=>typeof s==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(s)&&BigInt(s)<=9223372036854775807n;
const inside=(a,b)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('../'))};
const ensure=(ok,message)=>{if(!ok)throw Error(message)};
const statSame=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
async function trustedRoot(input){
 ensure(typeof input==='string'&&isAbsolute(input),'Auth root must be absolute');
 const path=resolve(input);
 ensure(await realpath(path)===path,'Auth root must not traverse symlinks');
 const st=await lstat(path,{bigint:true});
 ensure(st.isDirectory()&&(st.mode&0o077n)===0n,'Auth root must be private (0700)');
 ensure(process.getuid===undefined||st.uid===BigInt(process.getuid()),'Auth root must belong to coordinator user');
 return {path,dev:st.dev};
}
async function syncDir(path){
 const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{await fd.sync()}finally{await fd.close()}
}
// Digest contains no file contents in logs or journal. Reject links, special
// files, mount boundaries, oversized trees and concurrently changing data.
export async function authTreeDigest(root,{maxEntries=100000,maxBytes=2*1024**3}={}){
 ensure(Number.isSafeInteger(maxEntries)&&maxEntries>0&&Number.isSafeInteger(maxBytes)&&maxBytes>0,'Invalid auth tree limits');
 const base=await lstat(root,{bigint:true});
 ensure(base.isDirectory()&&await realpath(root)===root,'Auth tree must be a real directory');
 let count=0,bytes=0,files=0;
 const manifest=createHash('sha256');
 async function walk(dir,rel=''){
  const before=await lstat(dir,{bigint:true});
  ensure(before.isDirectory()&&before.dev===base.dev,'Auth tree contains unsafe directory');
  for(const name of (await readdir(dir)).sort()){
   ensure(++count<=maxEntries,'Auth tree entry limit exceeded');
   const full=join(dir,name),key=rel?rel+'/'+name:name;
   const st=await lstat(full,{bigint:true});
   ensure(st.dev===base.dev,'Auth tree crosses filesystem boundary');
   if(st.isDirectory()){
    manifest.update(JSON.stringify(['dir',key,String(st.mode&0o777n)])+'\n');
    await walk(full,key);
   }else{
    ensure(st.isFile()&&st.nlink===1n,'Auth tree contains link or special file');
    ensure(st.size<=BigInt(maxBytes-bytes),'Auth tree byte limit exceeded');
    const fd=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);
    const hash=createHash('sha256');
    try{
     ensure(statSame(st,await fd.stat({bigint:true})),'Auth file changed before reading');
     for await(const chunk of fd.createReadStream({autoClose:false})){
      bytes+=chunk.length;ensure(bytes<=maxBytes,'Auth tree byte limit exceeded');hash.update(chunk);
     }
     ensure(statSame(st,await fd.stat({bigint:true})),'Auth file changed during reading');
    }finally{await fd.close()}
    files++;
    manifest.update(JSON.stringify(['file',key,String(st.mode&0o777n),String(st.size),hash.digest('hex')])+'\n');
   }
  }
  ensure(statSame(before,await lstat(dir,{bigint:true})),'Auth directory changed during reading');
 }
 await walk(root);
 ensure(files>0,'Auth tree has no files');
 return {sha256:manifest.digest('hex'),files,entries:count,bytes};
}
async function prepareHandoff({handoffId,sessionId,sourceWorker,targetWorker,sourceEpoch,engine,sourceRoot,targetRoot,verifyFence}){
 ensure(uuid(handoffId)&&uuid(sessionId)&&worker(sourceWorker)&&worker(targetWorker)&&sourceWorker!==targetWorker&&epoch(sourceEpoch),'Invalid handover identity');
 ensure(engine==='baileys'||engine==='chromium','Unsupported auth engine');
 ensure(typeof verifyFence==='function','Trusted host fence verifier required');
 const binding=Object.freeze({handoffId,sessionId,sourceWorker,targetWorker,sourceEpoch,engine});
 async function fence(){
  // Verifier must check actual source and target process state and prevent
  // source restart until completion. A journal reference is not sufficient.
  const proof=await verifyFence(binding);
  ensure(proof?.handoffId===handoffId&&proof.sourceStopped===true&&proof.sourceRestartBlocked===true&&proof.targetStopped===true&&proof.exclusiveLockHeld===true,'Physical fence not verified');
 }
 await fence();
 const source=await trustedRoot(sourceRoot),target=await trustedRoot(targetRoot);
 ensure(!inside(source.path,target.path)&&!inside(target.path,source.path),'Auth roots must be separate');
 ensure(source.dev===target.dev,'Cold move requires one filesystem');
 const name=engine==='baileys'?sessionId:'session-'+sessionId;
 const from=join(source.path,name),reservation=join(target.path,handoffId),to=join(reservation,name);
 return {binding,fence,source,target,reservation,from,to};
}
export async function moveColdAuthState(input){
 const {binding,fence,source,target,reservation,from,to}=await prepareHandoff(input);
 const before=await authTreeDigest(from);
 await fence();
 // A fresh per-handoff auth root guarantees an absent destination. Never
 // merge profiles or replace an existing target directory.
 await mkdir(reservation,{mode:0o700});
 const journal={version:1,binding,sourceRoot:source.path,targetRoot:target.path,manifest:before};
 const fd=await open(join(reservation,'handoff-integrity.json'),'wx',0o600);
 try{await fd.writeFile(JSON.stringify(journal));await fd.sync()}finally{await fd.close()}
 await syncDir(reservation);await syncDir(target.path);
 await fence();
 await rename(from,to); // one atomic rename, no live copy or duplicate tree
 // If anything fails after rename, leave the reservation in place for
 // supervised recovery. Never auto-reverse an uncertain handoff.
 await syncDir(source.path);await syncDir(reservation);
 const after=await authTreeDigest(to);
 ensure(JSON.stringify(before)===JSON.stringify(after),'Moved auth integrity check failed; supervised recovery required');
 await fence();
 return Object.freeze({...binding,authRoot:reservation,authReference:'cold-move:'+binding.handoffId+':'+after.sha256,manifest:after});
}

// Recovery inspection is read-only and also requires physical fencing.
// Never infer that a directory's existence authorizes starting a runtime.
async function exists(path){
 try{return await lstat(path,{bigint:true})}catch(e){if(e.code==='ENOENT')return null;throw e}
}
export async function inspectColdAuthHandoff(input){
 const {binding,fence,source,target,reservation,from,to}=await prepareHandoff(input);
 const reserved=await exists(reservation),src=await exists(from),dst=await exists(to);
 if(!reserved)return {state:src?'not-prepared':'missing'};
 ensure(reserved.isDirectory()&&(reserved.mode&0o077n)===0n&&await realpath(reservation)===reservation,'Unsafe handoff reservation');
 if(src&&dst)return {state:'conflict'};
 if(!src&&!dst)return {state:'missing'};
 let fd;
 try{fd=await open(join(reservation,'handoff-integrity.json'),constants.O_RDONLY|constants.O_NOFOLLOW)}
 catch(e){if(e.code==='ENOENT')return {state:'unverified-reservation'};throw e}
 let journal;
 try{
  const st=await fd.stat({bigint:true});
  ensure(st.isFile()&&st.nlink===1n&&st.size<=4096n&&(st.mode&0o077n)===0n,'Unsafe integrity journal');
  journal=JSON.parse(await fd.readFile('utf8'));
 }finally{await fd.close()}
 ensure(journal.version===1&&JSON.stringify(journal.binding)===JSON.stringify(binding)&&journal.sourceRoot===source.path&&journal.targetRoot===target.path,'Handoff journal binding mismatch');
 const actual=await authTreeDigest(src?from:to);
 await fence();
 if(JSON.stringify(actual)!==JSON.stringify(journal.manifest))return {state:'integrity-mismatch'};
 return {state:src?'prepared-not-moved':'moved-verified',manifest:actual,authReference:'cold-move:'+binding.handoffId+':'+actual.sha256};
}
