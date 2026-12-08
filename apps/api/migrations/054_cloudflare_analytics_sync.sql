-- Source IDs are independent from PostgreSQL-generated pageview IDs.
-- Apply before starting the D1 import. Works on fresh and D1-restored schemas.
ALTER TABLE website_pageviews ADD COLUMN IF NOT EXISTS cloudflare_d1_id bigint;
CREATE UNIQUE INDEX IF NOT EXISTS website_pageviews_cloudflare_d1_id_unique
  ON website_pageviews(cloudflare_d1_id) WHERE cloudflare_d1_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS website_analytics_sync_state (
  source text PRIMARY KEY,
  last_id bigint NOT NULL DEFAULT 0 CHECK (last_id >= 0),
  last_synced_at timestamptz,
  matched_total bigint NOT NULL DEFAULT 0,
  imported_total bigint NOT NULL DEFAULT 0
);
INSERT INTO website_analytics_sync_state(source) VALUES ('cloudflare-d1-relaywa')
ON CONFLICT(source) DO NOTHING;
