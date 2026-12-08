// Only locally proven pre-send failures can be retried. Provider or
// transport failures can have an unknown delivery outcome, even if no ID returned.
export class PreSendUnavailableError extends Error {
 constructor(){super('Session runtime is not active before send');this.name='PreSendUnavailableError';}
}
export const RETRY_DELAYS_MS=Object.freeze([15000,30000,60000]);
export function safeTextRetryAt(message,error,now=Date.now()){
 if(!(error instanceof PreSendUnavailableError)||message.message_type!=='text'||message.status!=='claimed'||message.provider_message_id||message.sent_at)return null;
 const attempt=Number(message.attempts),max=Number(message.max_attempts);
 if(!Number.isInteger(attempt)||attempt<1||attempt>RETRY_DELAYS_MS.length||!Number.isInteger(max)||max>4||attempt>=max)return null;
 if(!message.retry_expires_at)return null;
 const expiry=new Date(message.retry_expires_at).getTime();
 const due=now+RETRY_DELAYS_MS[attempt-1];
 return Number.isFinite(expiry)&&due<expiry?new Date(due):null;
}
