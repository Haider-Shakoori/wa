-- Foundation only. No change to legacy claim behavior until every runtime
-- path has been converted and the fencing coordinator has been validated.
ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS ownership_epoch bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS relaywa_session_handoffs (
 id uuid PRIMARY KEY,
 session_id text NOT NULL,
 source_worker text NOT NULL,
 target_worker text NOT NULL,
 source_epoch bigint NOT NULL CHECK (source_epoch >= 0),
 state text NOT NULL CHECK (state IN ('planned','fenced','auth_ready','transferred','cancelled')),
 created_at timestamptz NOT NULL DEFAULT now(),
 fenced_at timestamptz,
 auth_ready_at timestamptz,
 transferred_at timestamptz,
 cancelled_at timestamptz,
 fence_reference text,
 auth_reference text,
 CHECK (source_worker <> target_worker),
 CHECK (state NOT IN ('fenced','auth_ready','transferred') OR (fenced_at IS NOT NULL AND fence_reference IS NOT NULL)),
 CHECK (state NOT IN ('auth_ready','transferred') OR (auth_ready_at IS NOT NULL AND auth_reference IS NOT NULL)),
 CHECK ((state='transferred') = (transferred_at IS NOT NULL)),
 CHECK ((state='cancelled') = (cancelled_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS relaywa_one_open_session_handoff
 ON relaywa_session_handoffs(session_id) WHERE state IN ('planned','fenced','auth_ready');
