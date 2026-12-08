-- Staged host-level coordinator journal. This does not activate failover.
-- Single VPS topology: one incident (including manual recovery) at a time.
CREATE TABLE IF NOT EXISTS relaywa_failover_incidents (
 id uuid PRIMARY KEY,
 host_key text NOT NULL CHECK (host_key ~ '^[a-zA-Z0-9._:-]{1,120}$'),
 source_instance uuid NOT NULL,
 target_instance uuid NOT NULL,
 phase text NOT NULL CHECK (phase IN ('planned','fenced','backup_verified','auth_ready','ownership_transferred','target_started','verified')),
 cohort jsonb NOT NULL CHECK (jsonb_typeof(cohort)='array'),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 manual_recovery_required boolean NOT NULL DEFAULT false,
 completed_at timestamptz,
 cooldown_until timestamptz,
 manual_failback boolean NOT NULL DEFAULT true,
 CHECK (source_instance<>target_instance),
 CHECK (completed_at IS NULL OR (phase='verified' AND cooldown_until IS NOT NULL AND NOT manual_recovery_required))
);
CREATE UNIQUE INDEX IF NOT EXISTS relaywa_one_open_failover_per_host
 ON relaywa_failover_incidents(host_key) WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS relaywa_failover_auth_moves (
 incident_id uuid NOT NULL REFERENCES relaywa_failover_incidents(id),
 session_id text NOT NULL,
 auth_reference text NOT NULL CHECK (auth_reference ~ '^[a-zA-Z0-9._:-]{1,160}$'),
 recorded_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (incident_id,session_id)
);
CREATE TABLE IF NOT EXISTS relaywa_failover_phase_events (
 incident_id uuid NOT NULL REFERENCES relaywa_failover_incidents(id),
 phase text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now(),
 evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
 PRIMARY KEY (incident_id,phase)
);
