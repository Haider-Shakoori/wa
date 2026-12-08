import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';
import { HttpException } from '@nestjs/common';

export type RegistrationProvider = 'email'|'google'|'github';
export type RegistrationOutcome = 'created'|'existing_account'|'failed'|'cancelled';
export type RegistrationReason = 'conflict'|'invalid_request'|'unauthorized'|'unavailable'|'rate_limited'|'internal'|'provider_cancelled'|'missing_code';

export function registrationReason(error:unknown):RegistrationReason {
 const status=error instanceof HttpException?error.getStatus():500;
 return status===409?'conflict':status===400?'invalid_request':status===401||status===403?'unauthorized':status===503?'unavailable':status===429?'rate_limited':'internal';
}
export function registrationPath(value:unknown):boolean {
 if(typeof value!=='string')return false;
 try{const u=new URL(value,'https://relaywa.com');return ['https://relaywa.com','https://platform.relaywa.com','https://www.relaywa.com'].includes(u.origin)&&['/register','/register/'].includes(u.pathname);}catch{return false;}
}
// Explicit request intent only; returning social logins must not be counted.
export async function startRegistration(db:DatabaseService,provider:RegistrationProvider,enabled=true):Promise<string|undefined>{
 if(!enabled)return undefined;
 const id=randomUUID();
 await bestEffort(()=>db.query("INSERT INTO registration_analytics_attempts(id,provider,outcome) VALUES ($1,$2,'started') ON CONFLICT(id) DO NOTHING",[id,provider]));
 return id;
}
export async function finishRegistration(db:DatabaseService,id:string|undefined,provider:RegistrationProvider,outcome:RegistrationOutcome,reason?:RegistrationReason){
 if(!id)return;
 // A terminal event can be persisted even if start logging failed, and repeats
 // cannot overwrite a terminal outcome. Never include an exception message.
 await bestEffort(()=>db.query(`INSERT INTO registration_analytics_attempts(id,provider,outcome,reason,finished_at)
 VALUES ($1,$2,$3,$4,now()) ON CONFLICT(id) DO UPDATE SET outcome=EXCLUDED.outcome,reason=EXCLUDED.reason,finished_at=EXCLUDED.finished_at
 WHERE registration_analytics_attempts.outcome='started' AND registration_analytics_attempts.provider=EXCLUDED.provider`,[id,provider,outcome,reason??null]));
}
async function bestEffort(work:()=>Promise<unknown>){
 let timeout:ReturnType<typeof setTimeout>|undefined;
 try{await Promise.race([Promise.resolve().then(work),new Promise<void>(resolve=>{timeout=setTimeout(resolve,250);})]);}
 catch{/* Telemetry failure must never change authentication results. */}
 finally{if(timeout)clearTimeout(timeout);}
}
