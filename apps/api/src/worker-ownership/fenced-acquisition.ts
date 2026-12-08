// Called only by the instance-authenticated callback router with the session
// row already locked. No shared-secret acquisition and no cross-tenant poll.
import type {PoolClient} from 'pg';
import type {OwnershipGrant} from './runtime-fence';
export async function claimFencedOutbound(c:PoolClient,g:OwnershipGrant,id:string|null,retries:boolean,live:boolean){
 // Expire opted-in queued work, never an in-flight or historical claim.
 await c.query(`UPDATE whatsapp_messages SET status='failed',retry_pending=false,failed_at=now(),updated_at=now(),
 last_error='Safe retry deadline expired before dispatch' WHERE session_id::text=$1 AND organization_id::text=$2
 AND direction='outbound' AND status='queued' AND retry_expires_at<=now()
 AND provider_message_id IS NULL AND sent_at IS NULL`,[g.sessionId,g.organizationId]);
 const q=await c.query(`WITH candidate AS (
 SELECT m.id FROM whatsapp_messages m
 JOIN whatsapp_sessions s ON s.id=m.session_id AND s.organization_id=m.organization_id
 JOIN organizations o ON o.id=m.organization_id AND o.suspended_at IS NULL
 JOIN organization_subscriptions sub ON sub.organization_id=m.organization_id
 WHERE m.session_id::text=$1 AND m.organization_id::text=$2
 AND s.worker_id=$3 AND s.ownership_epoch=$4::bigint AND s.deleted_at IS NULL
 AND s.status='connected' AND s.worker_lease_expires_at>now()
 AND m.direction='outbound' AND m.status='queued' AND m.attempts<m.max_attempts
 AND m.provider_message_id IS NULL AND m.sent_at IS NULL
 AND (m.scheduled_at IS NULL OR m.scheduled_at<=now())
 AND (m.next_attempt_at IS NULL OR m.next_attempt_at<=now())
 AND (m.retry_expires_at IS NULL OR m.retry_expires_at>now())
 AND (m.retry_pending=false OR ($5::boolean AND $6::text IS NULL AND m.message_type='text'))
 AND ($6::text IS NULL OR m.id::text=$6)
 AND ($6::text IS NOT NULL OR m.message_type NOT IN ('image','video','audio','document') OR NULLIF(m.media_url,'') IS NOT NULL)
 AND sub.status IN ('trialing','active') AND sub.current_period_end>now()
 AND (sub.provider IS DISTINCT FROM 'stripe' OR sub.stripe_livemode=$7)
 AND (sub.status<>'trialing' OR sub.trial_ends_at IS NULL OR sub.trial_ends_at>now())
 ORDER BY m.queued_at ASC,m.id FOR UPDATE OF m SKIP LOCKED LIMIT 1
 ) UPDATE whatsapp_messages m SET status='claimed',worker_id=$3,claim_ownership_epoch=$4::bigint,
 claimed_at=now(),attempts=attempts+1,retry_pending=false,updated_at=now()
 FROM candidate WHERE m.id=candidate.id AND m.status='queued' RETURNING m.*`,
 [g.sessionId,g.organizationId,g.workerId,g.epoch,retries,id,live]);
 return q.rows[0]??null;
}
export async function claimFencedCommand(c:PoolClient,g:OwnershipGrant){
 const q=await c.query(`WITH candidate AS (
 SELECT cmd.id FROM whatsapp_session_commands cmd
 JOIN whatsapp_sessions s ON s.id=cmd.session_id AND s.organization_id=cmd.organization_id
 JOIN organizations o ON o.id=cmd.organization_id AND o.suspended_at IS NULL
 WHERE cmd.session_id::text=$1 AND cmd.organization_id::text=$2 AND cmd.status='queued'
 AND s.worker_id=$3 AND s.ownership_epoch=$4::bigint AND s.deleted_at IS NULL AND s.worker_lease_expires_at>now()
 AND cmd.command IN ('connect','restart','logout')
 ORDER BY cmd.created_at ASC,cmd.id FOR UPDATE OF cmd SKIP LOCKED LIMIT 1
 ) UPDATE whatsapp_session_commands cmd SET status='claimed',worker_id=$3,claim_ownership_epoch=$4::bigint,
 claimed_at=now(),attempts=attempts+1 FROM candidate WHERE cmd.id=candidate.id AND cmd.status='queued' RETURNING cmd.*`,
 [g.sessionId,g.organizationId,g.workerId,g.epoch]);
 return q.rows[0]??null;
}
