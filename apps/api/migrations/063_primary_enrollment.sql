-- Staged initial enrollment journal. Logged-out sessions stay logged out,
-- under a revoked quarantine identity rather than a recoverable runtime.
-- No migration-side assignment or credential creation.
CREATE TABLE IF NOT EXISTS relaywa_primary_enrollments (
 id uuid PRIMARY KEY,
 approval_id uuid NOT NULL UNIQUE,
 worker_id text NOT NULL,
 instance_id uuid NOT NULL UNIQUE REFERENCES relaywa_runtime_instances(id),
 quarantine_instance_id uuid UNIQUE REFERENCES relaywa_runtime_instances(id),
 fence_reference text NOT NULL,
 backup_reference text NOT NULL,
 inventory jsonb NOT NULL CHECK (jsonb_typeof(inventory)='array'),
 phase text NOT NULL CHECK (phase IN ('bound','recovery_authorized')),
 created_at timestamptz NOT NULL DEFAULT now(),
 recovery_authorized_at timestamptz
);
CREATE TABLE IF NOT EXISTS relaywa_inactive_session_dispositions (
 session_id text PRIMARY KEY,
 organization_id text NOT NULL,
 enrollment_id uuid NOT NULL REFERENCES relaywa_primary_enrollments(id),
 prior_worker_id text NOT NULL,
 prior_epoch bigint NOT NULL CHECK(prior_epoch>=0),
 quarantine_instance_id uuid NOT NULL REFERENCES relaywa_runtime_instances(id),
 reason text NOT NULL CHECK(reason='logged_out_at_enrollment'),
 created_at timestamptz NOT NULL DEFAULT now()
);
