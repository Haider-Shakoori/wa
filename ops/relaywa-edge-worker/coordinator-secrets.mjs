// Coordinator-only credentials. Never read from shared API environment or
// print credential contents. Provision once, under separately verified approval.
// Backup keys must be independently escrowed before being used for live backups.
import {constants} from 'node:fs';
import {open,lstat,realpath} from 'node:fs/promises';
import {isAbsolute,resolve,dirname,join} from 'node:path';
import {randomBytes} from 'node:crypto';
const check=(v,m)=>{if(!v)throw Error(m)};
const ref=v=>typeof v==='string'&&/^[a-zA-Z0-9._-]{1,100}$/.test(v)&&v!=='.'&&v!=='..';
async function privateDirectory(path){
 check(typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&await realpath(path)===path,'Invalid coordinator secret directory');
 const s=await lstat(path);
 check(s.isDirectory()&&(s.mode&0o777)===0o700&&(typeof process.getuid!=='function'||s.uid===process.getuid()),'Coordinator secret directory is not private');
}
async function syncDirectory(path){
 const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{await fd.sync()}finally{await fd.close()}
}
async function readPrivate(path,max){
 await privateDirectory(dirname(path));
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const s=await fd.stat();
  check(s.isFile()&&s.nlink===1&&(s.mode&0o777)===0o600&&s.size>0&&s.size<=max&&(typeof process.getuid!=='function'||s.uid===process.getuid()),'Invalid coordinator credential file');
  return await fd.readFile();
 }finally{await fd.close()}
}
export async function generateBackupKey({directory,keyReference,authorize,verifyHostLock}){
 check(ref(keyReference)&&typeof authorize==='function'&&typeof verifyHostLock==='function','Explicit key provisioning approval required');
 await privateDirectory(directory);
 const approved=async()=>check(await verifyHostLock()===true&&await authorize({keyReference})===true,'Key provisioning approval or lock lost');
 await approved();
 const key=randomBytes(32),path=join(directory,keyReference+'.key');
 try{
  const fd=await open(path,'wx',0o600);
  try{await fd.writeFile(key);await fd.sync()}finally{await fd.close()}
  await syncDirectory(directory);await approved();
  return {keyReference,created:true,escrowVerified:false};
 }finally{key.fill(0)}
}
export async function loadBackupKey({directory,keyReference,verifyEscrow}){
 check(ref(keyReference)&&typeof verifyEscrow==='function'&&await verifyEscrow(keyReference)===true,'Independent backup key escrow not verified');
 const key=await readPrivate(join(directory,keyReference+'.key'),32);
 if(key.length!==32){key.fill(0);throw Error('Invalid backup key length')}
 return key;
}
// The credential is provisioned externally by a DBA/secret manager. Restrict
// the destination and user explicitly; never fall back to DATABASE_URL.
export async function loadCoordinatorDatabaseCredential({credentialPath,expected}){
 const buf=await readPrivate(credentialPath,8192);
 try{
  const value=JSON.parse(buf.toString('utf8'));
  check(value&&value.user===expected.user&&value.host===expected.host&&value.port===expected.port&&value.database===expected.database,'Coordinator database identity mismatch');
  check(value.user==='relaywa_failover_coordinator'&&typeof value.password==='string'&&value.password.length>=32&&Number.isInteger(value.port)&&value.port>0&&value.port<=65535,'Invalid coordinator credential');
  return Object.freeze({user:value.user,host:value.host,port:value.port,database:value.database,password:value.password,connectionTimeoutMillis:5000,application_name:'relaywa-failover-coordinator'});
 }finally{buf.fill(0)}
}
