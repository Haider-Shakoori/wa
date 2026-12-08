// Cohort denominator is new workspaces, not anonymous visitors or login attempts.
// Existing history is evidence, not a guaranteed complete lifetime record.
export const workspaceConversionSql = `
WITH cohort AS (
 SELECT id,created_at FROM organizations
 WHERE created_at >= ((now() AT TIME ZONE 'UTC')::date - ($1::int-1))::timestamp AT TIME ZONE 'UTC'
 AND created_at<=now()
), evidence AS (
 SELECT c.id,
 EXISTS(SELECT 1 FROM whatsapp_sessions s WHERE s.organization_id=c.id
   AND s.last_connected_at>=c.created_at AND s.last_connected_at<=now())
 OR EXISTS(SELECT 1 FROM whatsapp_session_events e WHERE e.organization_id=c.id
   AND e.event_type='session.connected' AND e.created_at>=c.created_at AND e.created_at<=now()) AS connected,
 EXISTS(SELECT 1 FROM payments p WHERE p.organization_id=c.id
   AND p.status='paid' AND p.plan_code<>'trial' AND p.paid_at>=c.created_at AND p.paid_at<=now()
   AND CASE WHEN p.amount_cents::text ~ '^[0-9]+$' THEN p.amount_cents::text::numeric>0 ELSE false END
   AND (p.provider='manual' OR (p.provider='stripe' AND lower(p.stripe_livemode::text) IN ('1','true','t')))) AS paid
 FROM cohort c
)
SELECT count(*)::int AS workspaces,
 count(*) FILTER(WHERE connected)::int AS connected,
 count(*) FILTER(WHERE paid)::int AS paid,
 count(*) FILTER(WHERE connected AND paid)::int AS connected_and_paid
FROM evidence
`;
