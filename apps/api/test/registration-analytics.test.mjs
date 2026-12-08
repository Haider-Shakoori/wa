import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const read=p=>readFile(new URL(p,import.meta.url),'utf8');
test('registration telemetry schema only stores anonymous attempt data',async()=>{
 const sql=await read('../migrations/055_registration_attempt_analytics.sql');
 assert.match(sql,/id uuid PRIMARY KEY/);
 assert.match(sql,/provider IN \('email','google','github'\)/);
 assert.match(sql,/outcome IN \('started','created','existing_account','failed','cancelled'\)/);
 assert.doesNotMatch(sql.replace(/^--.*$/gm,''),/\b(email_address|password|credential|user_id|ip_address|user_agent)\b/i);
});
test('telemetry failures do not propagate, terminal outcomes cannot be overwritten',async()=>{
 const s=await read('../src/auth/registration-analytics.ts');
 assert.match(s,/Promise\.race/);
 assert.match(s,/setTimeout\(resolve,250\)/);
 assert.match(s,/catch\{/);
 assert.match(s,/ON CONFLICT\(id\) DO UPDATE/);
 assert.match(s,/WHERE registration_analytics_attempts\.outcome='started'/);
 assert.doesNotMatch(s,/error\.message/);
});
test('social registration only starts with explicit registration intent; github state binds attempt',async()=>{
 const s=await read('../src/auth/auth.service.ts');
 assert.match(s,/startRegistration\(this\.db,'google',input\.registrationIntent===true\|\|context\?\.registrationIntent===true\)/);
 assert.match(s,/startRegistration\(this\.db,'github',registrationPath\(safeReturnTo\)\)/);
 assert.match(s,/this\.jwt\.verify<[^>]*registrationAttempt\?:string/);
 assert.match(s,/account\.created\?'created':'existing_account'/);
 assert.match(s,/created:!existing\.rows\[0\]/);
 assert.match(s,/finishRegistration\(this\.db,attempt,'email','failed',registrationReason\(error\)\)/);
});
test('attempt report separates pending from presumed abandonment and counts no identities',async()=>{
 const s=await read('../src/website-analytics/website-analytics.service.ts');
 assert.match(s,/outcome='started' AND started_at < now\(\)-interval '15 minutes'/);
 assert.match(s,/outcome='started' AND started_at >= now\(\)-interval '15 minutes'/);
 assert.match(s,/attemptsByProvider:attempts\.rows/);
 assert.match(s,/DELETE FROM registration_analytics_attempts WHERE started_at < now\(\)-interval '90 days'/);
});
