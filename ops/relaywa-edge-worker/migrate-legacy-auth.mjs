// One-time initial cutover from legacy auth permissions. Never run with
// the old engine active. Original files are retained and never chmod/chowned.
// A fresh copy is created under a private reservation; modes are normalized
// to 0700 directories and 0600 files. This does NOT grant runtime ownership.
import {constants} from 'node:fs';
import {open,lstat,readdir,realpath,mkdir,rename,rm} from 'node:fs/promises';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {authTreeDigest} from './cold-auth-handoff.mjs';
import {createEncryptedAuthBackup} from './encrypted-auth-backup.mjs';
const check=(v,m)=>{if(!v)throw Error(m)};
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const inside=(a,b)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('../'))};
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
async function root(path,privateOwner){
 check(typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&await realpath(path)===path,'Untrusted migration directory');
 const s=await lstat(path,{bigint:true});
 check(s.isDirectory()&&(s.mode&0o077n)===0n,'Migration root must be private');
 if(privateOwner)check(typeof process.getuid!=='function'||s.uid===BigInt(process.getuid()),'Destination owner mismatch');
 return s;
}
async function syncDir(path){
 const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{await fd.sync()}finally{await fd.close()}
}
// Stable, mode-independent digest binds the copy to original bytes and names.
// Reject symlinks, hardlinks, mounts, special files and concurrent mutation.
// Reads in bounded chunks; copies are not published before all checks pass.
async function tree(source,dest,{maxEntries,maxBytes}){
 const base=await lstat(source,{bigint:true});
 check(base.isDirectory()&&await realpath(source)===source,'Unsafe legacy profile');
 let entries=0,bytes=0,files=0;
 const digest=createHash('sha256');
 async function walk(from,to,prefix){
  const before=await lstat(from,{bigint:true});
  check(before.isDirectory()&&before.dev===base.dev,'Unsafe legacy directory');
  for(const name of (await readdir(from)).sort()){
   check(++entries<=maxEntries,'Profile entry limit exceeded');
   const path=join(from,name),out=to?join(to,name):null,key=prefix?prefix+'/'+name:name;
   const s=await lstat(path,{bigint:true});
   check(s.dev===base.dev&&(s.mode&0o7000n)===0n,'Unsafe profile entry');
   if(s.isDirectory()){
    digest.update(JSON.stringify(['dir',key])+'\n');
    if(out)await mkdir(out,{mode:0o700});
    await walk(path,out,key);
    if(out)await syncDir(out);
    continue;
   }
   check(s.isFile()&&s.nlink===1n&&s.size<=BigInt(maxBytes-bytes),'Unsafe or oversized legacy file');
   const input=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
   let output;
   const hash=createHash('sha256');
   try{
    check(same(s,await input.stat({bigint:true})),'Legacy file changed');
    if(out)output=await open(out,'wx',0o600);
    const buffer=Buffer.allocUnsafe(128*1024);
    try{
     let pos=0;
     while(true){
      const r=await input.read(buffer,0,buffer.length,pos);
      if(!r.bytesRead)break;
      const chunk=buffer.subarray(0,r.bytesRead);
      bytes+=chunk.length;check(bytes<=maxBytes,'Profile size limit exceeded');
      hash.update(chunk);
      if(output){
       let offset=0;
       while(offset<chunk.length){
        const w=await output.write(chunk,offset,chunk.length-offset,pos+offset);
        check(w.bytesWritten>0,'Short profile write');offset+=w.bytesWritten;
       }
      }
      pos+=r.bytesRead;
     }
     check(BigInt(pos)===s.size&&same(s,await input.stat({bigint:true})),'Legacy file changed during copy');
     if(output)await output.sync();
    }finally{buffer.fill(0)}
   }finally{await output?.close();await input.close()}
   files++;digest.update(JSON.stringify(['file',key,String(s.size),hash.digest('hex')])+'\n');
  }
  check(same(before,await lstat(from,{bigint:true})),'Legacy directory changed during copy');
 }
 await walk(source,dest,'');check(files>0,'Empty legacy profile');
 return {sha256:digest.digest('hex'),entries,bytes,files};
}
export async function migrateLegacyAuthProfile({migrationId,sessionId,engine,sourceRoot,targetRoot,backupRoot,backupId,key,verifyFence,authorizeMigration,maxEntries=100000,maxBytes=2*1024**3}){
 check(uuid(migrationId)&&uuid(sessionId)&&uuid(backupId)&&['baileys','chromium'].includes(engine),'Invalid migration binding');
 check(typeof verifyFence==='function'&&typeof authorizeMigration==='function'&&Buffer.isBuffer(key)&&key.length===32,'Verified fence, approval and backup key required');
 check(Number.isSafeInteger(maxEntries)&&maxEntries>0&&Number.isSafeInteger(maxBytes)&&maxBytes>0&&maxBytes<=2*1024**3,'Invalid profile limits');
 const binding=Object.freeze({migrationId,sessionId,engine,backupId});
 const verify=async()=>{check(await verifyFence(binding)===true&&await authorizeMigration(binding)===true,'Initial migration fence or approval not verified')};
 await verify();
 const a=await root(sourceRoot,false),b=await root(targetRoot,true);await root(backupRoot,true);
 check(a.dev===b.dev&&!inside(sourceRoot,targetRoot)&&!inside(targetRoot,sourceRoot)&&!inside(backupRoot,targetRoot)&&!inside(targetRoot,backupRoot)&&!inside(sourceRoot,backupRoot)&&!inside(backupRoot,sourceRoot),'Migration roots must be separate and auth roots on one filesystem');
 const name=engine==='baileys'?sessionId:'session-'+sessionId;
 const source=join(sourceRoot,name),reservation=join(targetRoot,migrationId),stage=join(reservation,'staged'),published=join(reservation,name);
 const s=await lstat(source,{bigint:true});
 check(s.isDirectory()&&s.dev===a.dev&&await realpath(source)===source,'Unsafe source profile');
 await mkdir(reservation,{mode:0o700});await syncDir(targetRoot);
 let publishedCopy=false;
 try{
  await mkdir(stage,{mode:0o700});
  const limits={maxEntries,maxBytes};
  const copied=await tree(source,stage,limits);
  await syncDir(stage);await verify();
  check(JSON.stringify(await tree(source,null,limits))===JSON.stringify(copied)&&JSON.stringify(await tree(stage,null,limits))===JSON.stringify(copied),'Legacy profile content mismatch');
  const normalized=await authTreeDigest(stage,limits);
  const backup=await createEncryptedAuthBackup({authRoot:stage,backupRoot,backupId,key,verifyFence:async()=>{await verify();return true}});
  check(backup.verified===true&&JSON.stringify(backup.manifest)===JSON.stringify(normalized),'Normalized backup not verified');
  await verify();
  const journal={version:1,...binding,sourceContent:copied,normalizedManifest:normalized,backupReference:backup.reference};
  const fd=await open(join(reservation,'migration-integrity.json'),'wx',0o600);
  try{await fd.writeFile(JSON.stringify(journal));await fd.sync()}finally{await fd.close()}
  await syncDir(reservation);await verify();
  await rename(stage,published);publishedCopy=true;
  await syncDir(reservation);await syncDir(targetRoot);
  await verify();
  check(JSON.stringify(await authTreeDigest(published,limits))===JSON.stringify(normalized),'Published profile integrity mismatch');
  return Object.freeze({verified:true,authRoot:reservation,profilePath:published,backupReference:backup.reference,manifest:normalized,sourceContent:copied});
 }catch(error){
  // Do not remove a published reservation after an ambiguous failure.
  // A verified encrypted archive may already exist; never overwrite it.
  if(!publishedCopy)await rm(reservation,{recursive:true,force:true});
  throw error;
 }
}
