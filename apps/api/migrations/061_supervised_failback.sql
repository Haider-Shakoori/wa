-- Manual failback is an explicitly approved NEW handover, never a rollback
-- of old auth state or reuse of the revoked primary instance.
ALTER TABLE relaywa_failover_incidents ADD COLUMN IF NOT EXISTS operation_kind text NOT NULL DEFAULT 'failover';
ALTER TABLE relaywa_failover_incidents ADD COLUMN IF NOT EXISTS approval_id uuid;
ALTER TABLE relaywa_failover_incidents ADD COLUMN IF NOT EXISTS prior_incident_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS relaywa_unique_failback_approval ON relaywa_failover_incidents(approval_id) WHERE approval_id IS NOT NULL;
