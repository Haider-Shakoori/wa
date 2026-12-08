import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,chmod,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {inspectLegacyAuthInventory,evaluateProductionReadiness,availableDiskBytes} from './production-readiness.mjs';
test('read-only readiness separates active profiles, inactive sessions and unmatched directories',async()=>{
 const base=await mkdtemp(join(tmpdir(),'relaywa-readiness-'));
 try{
  const roots={baileys:join(base,'baileys'),chromium:join(base,'chromium')};
  for(const p of Object.values(roots))await mkdir(p,{mode:0o700});
  const active=randomUUID(),missing=randomUUID(),inactive=randomUUID(),unsafe=randomUUID();
  await mkdir(join(roots.baileys,active),{mode:0o755});await chmod(join(roots.baileys,active),0o755);
  await mkdir(join(roots.baileys,'orphan'),{mode:0o700});
  await symlink(join(roots.baileys,active),join(roots.chromium,'session-'+unsafe));
  const sessions=[{id:active,engine:'baileys',status:'connected'},{id:missing,engine:'baileys',status:'connected'},{id:inactive,engine:'baileys',status:'logged_out'},{id:unsafe,engine:'chromium',status:'connected'}];
  const r=await inspectLegacyAuthInventory({roots,sessions,coordinatorUid:process.getuid()});
  assert.equal(r.active,3);assert.equal(r.inactive,1);assert.equal(r.missing,1);assert.equal(r.unsafe,1);assert.equal(r.profilePermissionMismatch,1);assert.equal(r.unmatchedDirectories,1);
  assert.ok(await availableDiskBytes(base)>0);
  const result=await evaluateProductionReadiness({config:{enabled:false},inventory:r,inspection:{apiHealthy:true,primaryIdentityVerified:true},availableBytes:3*1024**3});
  assert.equal(result.activationEnabled,false);assert.equal(result.readyForOperatorReview,false);
  assert.ok(result.blockers.includes('AUTH_PROFILE_INVENTORY_INCOMPLETE'));assert.ok(result.blockers.includes('AUTH_PERMISSION_OR_OWNERSHIP_MISMATCH'));assert.ok(result.blockers.includes('PRIMARY_PHYSICAL_FENCE_NOT_ESTABLISHED'));
  await assert.rejects(()=>evaluateProductionReadiness({config:{enabled:true}}),/disabled configuration/);
 }finally{await rm(base,{recursive:true,force:true})}
});
test('even a clean readiness report does not activate promotion',async()=>{
 const inspection=Object.fromEntries(['apiHealthy','primaryIdentityVerified','primaryStopped','ownershipSchemaReady','primaryEnrolled','targetProvisioned','apiRouteMountVerified','supervisorAuditVerified','exclusiveDockerAuthorityVerified','backupKeyProvisioned','coordinatorRoleVerified','actualWhatsAppDrillPassed','dispatchParityVerified'].map(k=>[k,true]));
 inspection.primaryRestartPolicy='no';
 const result=await evaluateProductionReadiness({config:{enabled:false},inspection,inventory:{active:6,missing:0,unsafe:0,rootOwnerMismatch:0,profileOwnerMismatch:0,rootPermissionMismatch:0,profilePermissionMismatch:0,sameFilesystem:true},availableBytes:3*1024**3});
 assert.deepEqual(result,{activationEnabled:false,readyForOperatorReview:true,blockers:[]});
});
