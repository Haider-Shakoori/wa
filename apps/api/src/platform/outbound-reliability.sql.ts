// Read-only, privacy-preserving operational report. "sent" is submission,
// not proof of recipient delivery. No automatic reconciliation or resend.
export const OUTBOUND_RELIABILITY_SQL = `
WITH outbound AS (
 SELECT id,organization_id,session_id,status,attempts,max_attempts,created_at,
 claimed_at,retry_pending,retry_expires_at,last_error,provider_message_id
 FROM whatsapp_messages WHERE direction='outbound'
), cohort AS (
 SELECT * FROM outbound WHERE created_at>=now()-($1::int*interval '1 day')
), stale AS (
 SELECT * FROM outbound WHERE status='claimed'
 AND claimed_at<now()-interval '5 minutes'
), events AS (
 SELECT organization_id,session_id,created_at,
 CASE WHEN pg_input_is_valid(payload::text,'jsonb') THEN payload::jsonb ELSE NULL END AS data
 FROM whatsapp_session_events WHERE event_type='message.sent'
), evidence AS (
 SELECT s.id,
 count(DISTINCT NULLIF(e.data->>'providerMessageId','')) FILTER (
   WHERE e.created_at>=s.claimed_at AND length(e.data->>'providerMessageId')<=500
 )::int AS provider_ids,
 bool_or(e.created_at>=s.claimed_at AND e.data->>'providerMessageId'=s.provider_message_id) AS matches_row_provider,
 s.provider_message_id IS NOT NULL AS row_has_provider
 FROM stale s LEFT JOIN events e
 ON e.session_id=s.session_id AND e.organization_id=s.organization_id
 AND e.data->>'messageId'=s.id::text
 GROUP BY s.id,s.provider_message_id
)
SELECT
 (SELECT count(*)::int FROM cohort) AS outbound,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL) AS opted_in,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL AND attempts>1) AS retried,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL AND attempts>1 AND status IN ('sent','delivered','read')) AS retried_sent,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL AND status='failed') AS opted_in_failed,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL AND status='failed' AND attempts>=max_attempts) AS attempt_limit_failed,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL AND status='failed' AND last_error='Safe retry deadline expired before dispatch') AS expired_in_queue,
 (SELECT count(*)::int FROM cohort WHERE retry_expires_at IS NOT NULL AND status='failed' AND last_error='Message deadline expired before dispatch') AS expired_before_send,
 (SELECT count(*)::int FROM outbound WHERE status='queued' AND retry_pending AND retry_expires_at>now()) AS pending_retries,
 (SELECT count(*)::int FROM outbound WHERE status='queued' AND retry_pending AND retry_expires_at<=now()) AS overdue_retries,
 (SELECT count(*)::int FROM stale) AS stale_claimed,
 (SELECT count(*)::int FROM outbound WHERE status='claimed' AND claimed_at IS NULL) AS claimed_without_timestamp,
 (SELECT count(*)::int FROM evidence WHERE provider_ids=1 AND (NOT row_has_provider OR matches_row_provider IS TRUE)) AS evidence_candidate,
 (SELECT count(*)::int FROM evidence WHERE provider_ids>1 OR (provider_ids=1 AND row_has_provider AND matches_row_provider IS NOT TRUE)) AS conflicting_evidence,
 (SELECT count(*)::int FROM evidence WHERE provider_ids=0) AS no_matching_send_evidence
`;
export function reliabilityDays(value?: string): number | null {
 if(value===undefined)return 7;
 return ['7','30','90'].includes(value)?Number(value):null;
}
