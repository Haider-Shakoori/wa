-- Dynamic admission is explicitly opened by the privileged coordinator.
-- No default owner, no automatic migration-time assignment.
CREATE TABLE IF NOT EXISTS relaywa_runtime_admission (
 id text PRIMARY KEY CHECK(id='global'),
 instance_id uuid NOT NULL REFERENCES relaywa_runtime_instances(id),
 accepting boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS relaywa_dynamic_assignments (
 session_id text NOT NULL,
 organization_id text NOT NULL,
 instance_id uuid NOT NULL REFERENCES relaywa_runtime_instances(id),
 ownership_epoch bigint NOT NULL CHECK(ownership_epoch>0),
 engine text NOT NULL CHECK(engine IN ('baileys','chromium')),
 assignment_kind text NOT NULL CHECK(assignment_kind IN ('new','reconnect')),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(session_id,ownership_epoch)
);
CREATE INDEX IF NOT EXISTS relaywa_dynamic_assignment_instance_idx ON relaywa_dynamic_assignments(instance_id);
