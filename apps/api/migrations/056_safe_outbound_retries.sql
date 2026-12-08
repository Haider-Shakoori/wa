-- Retry is opt-in for new text messages with a caller-defined validity deadline.
-- Existing messages are deliberately ineligible, including historical failures.
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS retry_expires_at timestamptz;
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS retry_pending boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_due_safe_retry
 ON whatsapp_messages(next_attempt_at) WHERE retry_pending=true AND status='queued';
