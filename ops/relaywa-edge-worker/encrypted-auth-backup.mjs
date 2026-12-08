// Staged cold backup, not a restore or production scheduler.
// AES-256-GCM archive; key supplied from a protected external key store.
// No plaintext archive on disk, no secret in command arguments or logs.
import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {open,lstat,realpath,link,unlink,mkdir,rm,rename} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {Transform,Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {resolve,relative,join,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {authTreeDigest} from './cold-auth-handoff.mjs';
const check=(v,m)=>{if(!v)throw Error(m)};
const magic=Buffer.from('RWAUTH01');
const headerSize=magic.length+12;
const tagSize=16;
const inside=(a,b)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('../'))};
async function privateDir(input){
 check(typeof input==='string'&&isAbsolute(input),'Private absolute directory required');
 const p=resolve(input),s=await lstat(p);
 check(await realpath(p)===p&&s.isDirectory()&&(s.mode&0o077)===0,'Private real directory required');
 check(typeof process.getuid!=='function'||s.uid===process.getuid(),'Directory owner mismatch');
 return p;
}
function digestStream(hash,limit){
 let bytes=0;
 return new Transform({transform(chunk,_enc,cb){bytes+=chunk.length;if(bytes>limit)return cb(Error('Backup size limit exceeded'));hash.update(chunk);cb(null,chunk)}});
}
export async function verifyEncryptedAuthBackup(file,key,{maxBytes=3*1024**3}={}){
 check(Buffer.isBuffer(key)&&key.length===32,'32-byte backup key required');
 check(Number.isSafeInteger(maxBytes)&&maxBytes>0,'Invalid backup size limit');
 const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const s=await fd.stat();
  check(s.isFile()&&s.nlink===1&&(s.mode&0o077)===0&&s.size>headerSize+tagSize&&s.size<=headerSize+tagSize+maxBytes,'Invalid encrypted backup file');
  const header=Buffer.alloc(headerSize),tag=Buffer.alloc(tagSize);
  check((await fd.read(header,0,headerSize,0)).bytesRead===headerSize&&header.subarray(0,magic.length).equals(magic),'Invalid backup header');
  check((await fd.read(tag,0,tagSize,s.size-tagSize)).bytesRead===tagSize,'Invalid backup tag');
  const decipher=createDecipheriv('aes-256-gcm',key,header.subarray(magic.length));decipher.setAAD(header);decipher.setAuthTag(tag);
  const hash=createHash('sha256');
  await pipeline(fd.createReadStream({start:headerSize,end:s.size-tagSize-1,autoClose:false}),decipher,digestStream(hash,maxBytes),new Writable({write(_chunk,_enc,cb){cb()}}));
  const after=await fd.stat();check(after.size===s.size&&after.mtimeMs===s.mtimeMs&&after.ctimeMs===s.ctimeMs,'Backup changed during verification');
  return {archiveSha256:hash.digest('hex')};
 }finally{await fd.close()}
}
export async function createEncryptedAuthBackup({authRoot,backupRoot,backupId,key,verifyFence,maxBytes=3*1024**3}){
 check(typeof backupId==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(backupId),'Invalid backup ID');
 check(Buffer.isBuffer(key)&&key.length===32,'32-byte backup key required');
 check(Number.isSafeInteger(maxBytes)&&maxBytes>0,'Invalid backup size limit');
 check(typeof verifyFence==='function','Physical fence verifier required');
 const secret=Buffer.from(key);
 let tmp,fd,owned=false,child,done;
 try{
  check(await verifyFence()===true,'Physical fence not verified');
  const source=await privateDir(authRoot),target=await privateDir(backupRoot);
  check(!inside(source,target)&&!inside(target,source),'Backup and auth directories must be separate');
  const before=await authTreeDigest(source);
  check(await verifyFence()===true,'Physical fence not verified');
  tmp=join(target,backupId+'.partial');const final=join(target,backupId+'.rwauth');
  fd=await open(tmp,'wx',0o600);owned=true;
  const header=Buffer.concat([magic,randomBytes(12)]);await fd.writeFile(header);
  const cipher=createCipheriv('aes-256-gcm',secret,header.subarray(magic.length));cipher.setAAD(header);
  const hash=createHash('sha256');
  child=spawn('/usr/bin/tar',['--format=pax','-C',source,'-cf','-','.'],{stdio:['ignore','pipe','ignore']});
  done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error('Cold archive process failed')))});done.catch(()=>{});
  // Stream after the header; do not close fd until tag and fsync complete.
  // FileHandle.createWriteStream({autoClose:false}) can retain a reference
  // that blocks close(). Use explicit positional writes and handle short writes.
  let offset=headerSize;
  const sink=new Writable({write(chunk,_encoding,callback){
   (async()=>{
    let written=0;
    while(written<chunk.length){
     const r=await fd.write(chunk,written,chunk.length-written,offset);
     check(r.bytesWritten>0,'Short encrypted archive write');
     written+=r.bytesWritten;offset+=r.bytesWritten;
    }
   })().then(()=>callback(),callback);
  }});
  await pipeline(child.stdout,digestStream(hash,maxBytes),cipher,sink);
  await done;
  const st=await fd.stat();check(st.size===offset,'Encrypted archive size mismatch');
  const tag=cipher.getAuthTag();check((await fd.write(tag,0,tagSize,offset)).bytesWritten===tagSize,'Short authentication tag write');await fd.sync();await fd.close();fd=undefined;
  const expected=hash.digest('hex'),verified=await verifyEncryptedAuthBackup(tmp,secret,{maxBytes});
  check(verified.archiveSha256===expected,'Encrypted archive verification failed');
  check(JSON.stringify(await authTreeDigest(source))===JSON.stringify(before),'Source auth changed during backup');
  check(await verifyFence()===true,'Physical fence not verified');
  // Exclusive publication, no replacement of a prior verified backup.
  await link(tmp,final);await unlink(tmp);owned=false;
  const dir=await open(target,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{await dir.sync()}finally{await dir.close()}
  return {verified:true,reference:'encrypted:'+backupId+':'+expected,manifest:before};
 }finally{
  if(child&&child.exitCode===null){child.kill('SIGKILL');await done?.catch(()=>{})}
  if(fd)await fd.close().catch(()=>{});
  if(owned&&tmp)await unlink(tmp).catch(()=>{});
  secret.fill(0);
 }
}

// Restore only into a fresh isolated reservation, never over current auth.
// The caller supplies the expected digests from a trusted recovery record,
// and explicitly confirms that recovering this older snapshot is authorized.
// The resulting path is not a live runtime mount.
export async function restoreEncryptedAuthBackup({backupRoot,backupId,restoreRoot,restoreId,key,expectedArchiveSha256,expectedManifest,authorizeRecovery,verifyFence,maxBytes=3*1024**3}){
 const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
 check(uuid(backupId)&&uuid(restoreId)&&backupId!==restoreId,'Invalid recovery identifiers');
 check(Buffer.isBuffer(key)&&key.length===32&&Number.isSafeInteger(maxBytes)&&maxBytes>0,'Invalid restore key or size limit');
 check(typeof expectedArchiveSha256==='string'&&/^[a-f0-9]{64}$/.test(expectedArchiveSha256)&&expectedManifest&&/^[a-f0-9]{64}$/.test(expectedManifest.sha256),'Trusted recovery digests required');
 check(typeof authorizeRecovery==='function'&&typeof verifyFence==='function','Supervised recovery and fence verification required');
 const secret=Buffer.from(key);
 let reservation,owned=false,fd,child,done;
 const verify=async()=>{check(await verifyFence()===true,'Physical fence not verified');check(await authorizeRecovery({backupId,restoreId,expectedArchiveSha256})===true,'Backup recovery not authorized')};
 try{
  await verify();
  const backup=await privateDir(backupRoot),target=await privateDir(restoreRoot);
  check(!inside(backup,target)&&!inside(target,backup),'Backup and restore directories must be separate');
  const file=join(backup,backupId+'.rwauth');
  const verified=await verifyEncryptedAuthBackup(file,secret,{maxBytes});
  check(verified.archiveSha256===expectedArchiveSha256,'Archive digest does not match recovery record');
  await verify();
  reservation=join(target,restoreId);
  await mkdir(reservation,{mode:0o700});owned=true;
  const staging=join(reservation,'staged'),published=join(reservation,'verified-profile');
  await mkdir(staging,{mode:0o700});
  fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  const stat=await fd.stat();
  check(stat.isFile()&&stat.nlink===1&&(stat.mode&0o077)===0&&stat.size>headerSize+tagSize&&stat.size<=headerSize+tagSize+maxBytes,'Invalid encrypted backup file');
  const header=Buffer.alloc(headerSize),tag=Buffer.alloc(tagSize);
  check((await fd.read(header,0,headerSize,0)).bytesRead===headerSize&&header.subarray(0,magic.length).equals(magic),'Invalid backup header');
  check((await fd.read(tag,0,tagSize,stat.size-tagSize)).bytesRead===tagSize,'Invalid backup tag');
  const decipher=createDecipheriv('aes-256-gcm',secret,header.subarray(magic.length));decipher.setAAD(header);decipher.setAuthTag(tag);
  const hash=createHash('sha256');
  child=spawn('/usr/bin/python3',['-I',fileURLToPath(new URL('./extract-auth-archive.py',import.meta.url)),staging,String(maxBytes),'100000'],{stdio:['pipe','ignore','ignore']});
  done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error('Safe archive extraction failed')))});done.catch(()=>{});
  await pipeline(fd.createReadStream({start:headerSize,end:stat.size-tagSize-1,autoClose:false}),decipher,digestStream(hash,maxBytes),child.stdin);
  await done;
  check(hash.digest('hex')===expectedArchiveSha256,'Archive changed during restoration');
  const actual=await authTreeDigest(staging);
  check(actual.sha256===expectedManifest.sha256&&actual.files===expectedManifest.files&&actual.entries===expectedManifest.entries&&actual.bytes===expectedManifest.bytes,'Restored auth tree integrity mismatch');
  await verify();
  await rename(staging,published);
  for(const dirPath of [reservation,target]){
   const dir=await open(dirPath,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
   try{await dir.sync()}finally{await dir.close()}
  }
  owned=false;
  return Object.freeze({verified:true,profilePath:published,manifest:actual,reference:'restored:'+restoreId+':'+actual.sha256});
 }finally{
  if(child&&child.exitCode===null){child.kill('SIGKILL');await done?.catch(()=>{})}
  if(fd)await fd.close().catch(()=>{});
  if(owned&&reservation)await rm(reservation,{recursive:true,force:true});
  secret.fill(0);
 }
}
