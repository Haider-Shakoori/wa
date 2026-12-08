#!/usr/bin/env bash
# Install only from a reviewed, pinned checkout. First run manually, then timer.
set -euo pipefail
umask 077
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
state=/var/lib/relaywa-analytics-bridge
container=relaywa-api-candidate-20261109
test -d "$state" && test -r "$state/signing-key.pem"
exec 9>"$state/sync.lock"
flock -n 9 || { echo "Analytics sync already running"; exit 0; }
tmp=$(mktemp -d "$state/run.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
cursor=$(docker exec "$container" node --input-type=module -e '
import {createRequire} from "node:module";
const {Client}=createRequire(import.meta.url)("pg");
const c=new Client({connectionString:process.env.DATABASE_URL});
await c.connect();
try{
 const t=(await c.query("SELECT current_database() AS db,current_schema() AS schema")).rows[0];
 if(t.db!=="relaywa_nov9_live_candidate"||t.schema!=="d1_snapshot_20261108")throw Error("Unexpected production target");
 const state=(await c.query("SELECT to_regclass($1) AS name",["website_analytics_sync_state"])).rows[0].name;
 console.log(state?(await c.query("SELECT last_id FROM website_analytics_sync_state WHERE source=$1",["cloudflare-d1-relaywa"])).rows[0].last_id:0);
}finally{await c.end()}')
[[ "$cursor" =~ ^[0-9]+$ ]] || { echo 'Invalid VPS cursor'; exit 1; }
node "$root/ops/relaywa-analytics-bridge/pull-snapshot.mjs" "$cursor" "$tmp/snapshot.json"
node --input-type=module -e 'import {readFileSync} from "node:fs"; console.log("process.env.RELAYWA_ANALYTICS_MIGRATION="+JSON.stringify(readFileSync(process.argv[1],"utf8"))+";");' "$root/apps/api/migrations/054_cloudflare_analytics_sync.sql" > "$tmp/import.mjs"
cat "$root/apps/api/scripts/sync-cloudflare-pageviews.mjs" "$root/apps/api/scripts/import-cloudflare-pageviews-stdin.mjs" >> "$tmp/import.mjs"
node --check "$tmp/import.mjs"
docker exec -i "$container" node --input-type=module -e "$(cat "$tmp/import.mjs")" < "$tmp/snapshot.json"
