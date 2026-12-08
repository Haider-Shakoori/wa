-- First-party registration attempt outcomes; no email, credential, IP or UA.
CREATE TABLE IF NOT EXISTS registration_analytics_attempts (
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (provider IN ('email','google','github')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome text NOT NULL CHECK (outcome IN ('started','created','existing_account','failed','cancelled')),
  reason text CHECK (reason IN ('conflict','invalid_request','unauthorized','unavailable','rate_limited','internal','provider_cancelled','missing_code')),
  CHECK ((outcome='started' AND finished_at IS NULL) OR (outcome<>'started' AND finished_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS registration_analytics_attempts_started_idx ON registration_analytics_attempts(started_at DESC,provider);
