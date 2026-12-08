// Read-only host preflight. Reports blockers, never enables promotion.
// The operator must independently verify exclusive launch authority.
import {lstat,realpath,readdir,statfs} from 'node:fs/promises';
import {resolve,join,isAbsolute} from 'node:path';
const check=(v,m)=>{if(!v)throw Error(m)};
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
export async function inspectLegacyAuthInventory({roots,sessions,coordinatorUid}){
 check(Array.isArray(sessions)&&sessions.every(s=>uuid(s.id)&&['baileys','chromium'].includes(s.engine))&&new Set(sessions.map(s=>s.id)).size===sessions.length,'Invalid session inventory');
 check(Number.isInteger(coordinatorUid)&&coordinatorUid>=0,'Invalid coordinator UID');
 const report={active:0,inactive:0,missing:0,unsafe:0,unmatchedDirectories:0,rootOwnerMismatch:0,rootPermissionMismatch:0,profileOwnerMismatch:0,profilePermissionMismatch:0};
 const devices=new Set();
 for(const engine of ['baileys','chromium']){
  const root=roots[engine];
  check(typeof root==='string'&&isAbsolute(root)&&resolve(root)===root&&await realpath(root)===root,'Invalid auth root');
  const st=await lstat(root);check(st.isDirectory(),'Auth root not a directory');
  if(st.uid!==coordinatorUid)report.rootOwnerMismatch++;
  if(st.mode&0o077)report.rootPermissionMismatch++;
  devices.add(st.dev);
  const names=new Set(sessions.filter(s=>s.engine===engine).map(s=>engine==='baileys'?s.id:'session-'+s.id));
  const entries=await readdir(root,{withFileTypes:true});
  report.unmatchedDirectories+=entries.filter(e=>e.isDirectory()&&!names.has(e.name)).length;
  for(const row of sessions.filter(s=>s.engine===engine)){
   if(row.status==='logged_out'){report.inactive++;continue}
   report.active++;
   const path=join(root,engine==='baileys'?row.id:'session-'+row.id);
   let p;
   try{p=await lstat(path)}catch(e){if(e.code==='ENOENT'){report.missing++;continue}throw e}
   if(!p.isDirectory()||await realpath(path)!==path||p.dev!==st.dev){report.unsafe++;continue}
   if(p.uid!==coordinatorUid)report.profileOwnerMismatch++;
   if(p.mode&0o077)report.profilePermissionMismatch++;
  }
 }
 return {...report,sameFilesystem:devices.size===1};
}
export async function evaluateProductionReadiness({config,inventory,inspection,availableBytes}){
 check(config?.enabled===false,'Preflight requires disabled configuration');
 const blockers=[];
 const add=(condition,code)=>{if(!condition)blockers.push(code)};
 add(inspection?.apiHealthy===true,'API_HEALTH_UNVERIFIED');
 add(inspection?.primaryIdentityVerified===true,'PRIMARY_IDENTITY_UNVERIFIED');
 add(inspection?.primaryStopped===true&&inspection?.primaryRestartPolicy==='no','PRIMARY_PHYSICAL_FENCE_NOT_ESTABLISHED');
 add(inspection?.ownershipSchemaReady===true,'OWNERSHIP_MIGRATIONS_PENDING');
 add(inspection?.primaryEnrolled===true,'PRIMARY_ENROLLMENT_PENDING');
 add(inspection?.targetProvisioned===true,'DEDICATED_TARGET_NOT_PROVISIONED');
 add(inspection?.apiRouteMountVerified===true,'API_ROUTE_MOUNT_NOT_VERIFIED');
 add(inspection?.supervisorAuditVerified===true,'SUPERVISOR_AUDIT_PENDING');
 add(inspection?.exclusiveDockerAuthorityVerified===true,'EXCLUSIVE_DOCKER_AUTHORITY_UNVERIFIED');
 add(inspection?.backupKeyProvisioned===true,'BACKUP_KEY_NOT_PROVISIONED');
 add(inspection?.coordinatorRoleVerified===true,'COORDINATOR_DATABASE_ROLE_NOT_VERIFIED');
 add(inspection?.actualWhatsAppDrillPassed===true,'ACTUAL_WHATSAPP_RECOVERY_UNVERIFIED');
 add(inspection?.dispatchParityVerified===true,'DISPATCH_AND_CALLBACK_PARITY_UNVERIFIED');
 add(inventory?.active>0&&inventory.missing===0&&inventory.unsafe===0,'AUTH_PROFILE_INVENTORY_INCOMPLETE');
 add(inventory?.rootOwnerMismatch===0&&inventory?.profileOwnerMismatch===0&&inventory?.rootPermissionMismatch===0&&inventory?.profilePermissionMismatch===0,'AUTH_PERMISSION_OR_OWNERSHIP_MISMATCH');
 add(inventory?.sameFilesystem===true,'AUTH_FILESYSTEM_UNVERIFIED');
 add(Number.isFinite(availableBytes)&&availableBytes>=2*1024**3,'INSUFFICIENT_FREE_SPACE');
 return Object.freeze({activationEnabled:false,readyForOperatorReview:blockers.length===0,blockers:Object.freeze(blockers)});
}
export async function availableDiskBytes(path){
 const fs=await statfs(path,{bigint:true});
 return Number(fs.bavail*fs.bsize);
}
