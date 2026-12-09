-- Store only recovery references and integrity metadata, never backup keys
-- or plaintext authentication material.
CREATE TABLE IF NOT EXISTS relaywa_failover_backup_records (
 incident_id uuid NOT NULL REFERENCES relaywa_failover_incidents(id),
 session_id text NOT NULL,
 organization_id text NOT NULL,
 source_instance uuid NOT NULL,
 source_epoch bigint NOT NULL CHECK(source_epoch>=0),
 engine text NOT NULL CHECK(engine IN ('baileys','chromium')),
 backup_id uuid NOT NULL UNIQUE,
 archive_sha256 text NOT NULL CHECK(archive_sha256 ~ '^[0-9a-f]{64}$'),
 tree_sha256 text NOT NULL CHECK(tree_sha256 ~ '^[0-9a-f]{64}$'),
 file_count integer NOT NULL CHECK(file_count>0),
 entry_count integer NOT NULL CHECK(entry_count>=file_count),
 byte_count bigint NOT NULL CHECK(byte_count>=0),
 key_reference text NOT NULL CHECK(key_reference ~ '^[a-zA-Z0-9._:-]{1,160}$'),
 verified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(incident_id,session_id)
);
