// Exact-anchor production overlay. Does not edit the running source tree.
const replace=(s,a,b)=>{if(s.split(a).length!==2)throw Error('Unexpected legacy guard anchor: '+a.slice(0,120));return s.replace(a,b)};
function wrap(s,name,klass,kind,auth,header,body,id,worker){
 const start=s.indexOf(' async '+name+'(');
 if(start<0)throw Error('Missing legacy route '+name);
 const open=s.indexOf('{',s.indexOf('body:Input)',start)>=0&&s.indexOf('body:Input)',start)<s.indexOf('\n',start)?s.indexOf('body:Input)',start):s.indexOf('b:Input)',start));
 if(open<start||open>s.indexOf('\n',start))throw Error('Unexpected signature '+name);
 const line=`\n  if(!isTransactionScoped(this.db)){${auth}return withLegacyOwnership(this.db,'${kind}',${id},${worker},scoped=>new ${klass}(scoped).${name}(${header},${body}));}`;
 return s.slice(0,open).trimEnd()+':Promise<any> {'+line+s.slice(open+1);
}
const imports="import { isTransactionScoped, withLegacyOwnership } from '../worker-ownership/legacy-ownership-gate';\n";
export function patchLegacyBridge(s){
 const k='WorkerBridgeController',a='this.authenticate(auth);';
 s=wrap(s,'sessionHeartbeat',k,'session',a,'auth','body','this.uuid(body.sessionId)','this.id(body)');
 for(const name of ['complete','fail'])s=wrap(s,name,k,'command',a,'auth','body','this.uuid(body.commandId)','this.id(body)');
 // Exclude fenced or foreign sessions BEFORE selecting a command. Lock
 // both rows and recheck the owner before assignment.
 s=replace(s,"JOIN organizations o ON o.id=c.organization_id AND o.suspended_at IS NULL WHERE c.status='queued'","JOIN organizations o ON o.id=c.organization_id AND o.suspended_at IS NULL JOIN whatsapp_sessions eligible ON eligible.id=c.session_id AND eligible.organization_id=c.organization_id WHERE c.status='queued' AND eligible.deleted_at IS NULL AND eligible.ownership_instance_id IS NULL AND (eligible.worker_id IS NULL OR eligible.worker_id=$1)");
 s=replace(s,"FOR UPDATE OF c SKIP LOCKED LIMIT 1","FOR UPDATE OF eligible,c SKIP LOCKED LIMIT 1");
 s=replace(s,"SELECT id,organization_id,status,worker_id,worker_lease_expires_at FROM whatsapp_sessions","SELECT id,organization_id,status,worker_id,worker_lease_expires_at,ownership_instance_id FROM whatsapp_sessions");
 s=replace(s,"if(session.worker_id&&session.worker_id!==workerId&&session.worker_lease_expires_at&&new Date(session.worker_lease_expires_at).getTime()>Date.now())return null;","if(session.ownership_instance_id||(session.worker_id&&session.worker_id!==workerId))return null;");
 return imports+s;
}
export function patchLegacySession(s){
 for(const name of ['qr','profile','status','profileFromContact','engine','attempts','reconnect','recovered','recoveryFailed','event'])s=wrap(s,name,'WorkerSessionController','session','', 'auth','body','this.sid(body)','this.check(auth,body)');
 s=replace(s,"WHERE deleted_at IS NULL AND status IN ('connecting','connected','reconnecting','disconnected')","WHERE deleted_at IS NULL AND ownership_instance_id IS NULL AND (worker_id IS NULL OR worker_id=$3) AND status IN ('connecting','connected','reconnecting','disconnected')");
 return imports+s;
}
export function patchLegacyDirectory(s){
 for(const name of ['contact','chat','group'])s=wrap(s,name,'WorkerDirectoryController','session','const [worker,id]=this.validate(auth,body);','auth','body','id','worker');
 return imports+s;
}
export function patchLegacyMessages(s){
 for(const name of ['claim','retryBeforeSend','sent','failed'])s=wrap(s,name,'WorkerMessagesController','message','','h','b','this.uuid(b.messageId)','this.auth(h,b)');
 s=wrap(s,'inbound','WorkerMessagesController','session','','h','b','this.uuid(b.sessionId)','this.auth(h,b)');
 s=replace(s,"AND s.status='connected' AND s.worker_id=$1 AND s.worker_lease_expires_at>now() AND sub.status","AND s.status='connected' AND s.worker_id=$1 AND s.ownership_instance_id IS NULL AND s.worker_lease_expires_at>now() AND sub.status");
 s=replace(s,"FOR UPDATE OF m SKIP LOCKED LIMIT 1","FOR UPDATE OF s,m SKIP LOCKED LIMIT 1");
 // Global expiry sweep must not alter fenced queue entries.
 s=replace(s,"WHERE direction='outbound' AND status='queued' AND retry_pending=true AND retry_expires_at<=now() AND provider_message_id IS NULL AND sent_at IS NULL","WHERE direction='outbound' AND status='queued' AND retry_pending=true AND retry_expires_at<=now() AND provider_message_id IS NULL AND sent_at IS NULL AND NOT EXISTS (SELECT 1 FROM whatsapp_sessions s WHERE s.id=whatsapp_messages.session_id AND s.organization_id=whatsapp_messages.organization_id AND s.ownership_instance_id IS NOT NULL)");
 return imports+s;
}
