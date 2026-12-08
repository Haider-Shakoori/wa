-- Retry is opt-in for new text messages with a caller-defined validity deadline.
-- Existing messages are deliberately ineligible, including historical failures.
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS retry_expires_at timestamptz;
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS retry_pending boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_due_safe_retry
 ON whatsapp_messages(next_attempt_at) WHERE retry_pending=true AND status='queued';

-- D1-imported deployments may have lost the original idempotency constraint.
-- Fail closed on existing duplicates; never delete or merge message history.
CREATE UNIQUE INDEX IF NOT EXISTS relaywa_outbound_client_message_uq
 ON whatsapp_messages(organization_id,session_id,client_message_id)
 WHERE direction='outbound' AND client_message_id IS NOT NULL;
