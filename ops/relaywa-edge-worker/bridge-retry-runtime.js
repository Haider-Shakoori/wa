import {safeTextRetryAt} from './outbound-retry-policy.js';
export function assertRetryDeadline(message){
 if(message.retry_expires_at && !(Date.parse(message.retry_expires_at)>Date.now()))throw new Error('Message deadline expired before dispatch');
}
export async function handleSafeFailure(store,message,error){
 const enabled=process.env.SAFE_OUTBOUND_RETRIES_ENABLED==='true';
 const due=enabled?safeTextRetryAt(message,error):null;
 // Transport errors from the retry endpoint leave the outcome uncertain.
 // Do not issue a second transition if the first may have succeeded.
 if(due&&await store.scheduleSafeTextRetry(message,due))return true;
 await store.markMessageFailed(message.id,error,Number(message.attempts));
 return false;
}
