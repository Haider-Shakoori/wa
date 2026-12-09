-- Runtime fencing metadata. Legacy rows stay NULL; never reinterpret an
-- old claim as belonging to the current ownership generation.
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS claim_ownership_epoch bigint;
ALTER TABLE whatsapp_session_commands ADD COLUMN IF NOT EXISTS claim_ownership_epoch bigint;
