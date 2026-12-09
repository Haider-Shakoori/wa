-- Inactive fenced bridge identity foundation. No automatic enrollment.
-- The host coordinator provisions a new high-entropy token for each instance.
CREATE TABLE IF NOT EXISTS relaywa_runtime_instances (
 id uuid PRIMARY KEY,
 worker_id text NOT NULL CHECK (worker_id ~ '^[a-zA-Z0-9._:-]{1,120}$'),
 token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz
);
ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS ownership_instance_id uuid;
-- Existing sessions remain unassigned to the fenced protocol.
