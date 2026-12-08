# RelayWA worker failover: safety gates and staged implementation

## Current observed topology (December 8, 2026)

- Primary `relaywa-edge-worker` (worker ID `relaywa-vps-1`) owns six connected sessions.
- `relaywa-worker-02` is heartbeat-only standby, not a WhatsApp runtime. It does not claim commands, restore sessions, send messages, or mount primary authentication directories.
- Both containers run on the same VPS. This topology can provide process-level recovery after safe fencing, not VPS/host/zone disaster recovery.
- Current 45-second session leases are a coordination mechanism, not proof that an old process has stopped transmitting. A network partition or long event-loop stall can create a split-brain risk.
- Existing historical claimed messages have no matching send evidence. Do not requeue them.

## Required design, before enabling automatic takeover

1. Inventory actual live API, remote-store, runtime, worker lease and dispatch behavior; capture GitHub parity and baseline hashes. Never overwrite production-only changes wholesale.
2. Introduce monotonic per-session ownership epochs and an explicit active/standby runtime mode; transactionally acquire ownership under row lock. Every claim, command, heartbeat renewal and outbound completion must bind to the owning worker and epoch.
3. Fence the previous runtime before moving authentication state or authorizing a new socket. On this single host, use an independently supervised coordinator with verified container stop and process-exit checks. If fencing cannot be proven, fail closed and alert; lease expiry alone must not trigger socket duplication.
4. Preserve a single writable authentication-state owner. Do not copy live writable auth files while the primary is running or mount the same writable state into two live engines. Validate secure, cold handoff and restoration without relinking. Store encrypted, access-restricted backups; never expose key material.
5. Use the original outbound message ID. Do not automatically replay a claimed message if delivery is uncertain. Existing pending pre-send retries can move only after fencing and lease/epoch transfer; enforce expiry and quotas. Late completions from older epochs must be rejected.
6. Route direct dispatch and outbound polling to the new authorized runtime; update independent heartbeat health and session ownership separately. Keep failback manual until verified. Prevent flapping with a bounded cooldown and explicit recovery checks.
7. Test in isolated fixtures and a dedicated consented test WhatsApp identity: process crash, API outage, network partition, slow heartbeat, stale lease, concurrent promotion, old-epoch callbacks, auth corruption, interrupted transfer, session recovery, pending retry expiry, rollback and duplicate prevention.
8. Obtain separate authorization for a controlled live failover exercise. Preserve current connected sessions until the staged drill succeeds. The standby remains heartbeat-only until these gates pass.

## Monitoring

Use the authenticated support/super-admin outbound reliability report for aggregate retry counts and stale claims. Exact matching post-claim send events with a single nonempty provider ID are investigation candidates, not recipient delivery confirmation. Conflicting or absent evidence stays unresolved. No automatic database status mutation or message replay is performed by the report.

A second independently hosted worker, securely replicated auth-state storage, and highly available API/database would be separate requirements for host-level failover.

## Staged release integration checklist (December 8, 2026)

The feature branch implements the journal, per-instance credentials, scoped worker callbacks and acquisition, cold auth moves, encrypted backup/restore, host lock, Docker fencing, atomic ownership transfer, recovery lease, composed coordinator and manual failback. Migration 062 binds individual backup provenance and hashes to the incident before permitting auth movement. Provisioning helpers generate private instance-specific credentials, validate per-instance routes and map transferred host directories into the stopped target manifest.

These are **not production activation approval**. Current production still uses the legacy primary and a heartbeat-only standby; the standby has no auth mounts. Both are on one VPS.

Before a release:

- Integrate the staging overlay with the actual live bridge and worker code, compile against that exact revision, review any production-only behavior (webhooks, QR, status, direct uploads, retry and subscriptions), and verify direct DB worker paths cannot bypass the fence.
- Provision a protected coordinator-only DB role and encrypted backup key outside Git and logs. Apply migrations 057–062 with explicit schema/rollback preflight. Enroll the primary in a supervised maintenance window, preserving all existing auth; handle inactive/logged-out ownership explicitly rather than silently dropping sessions.
- Prepare a **separate stopped** runtime container with immutable pinned image, private credential/control mounts and dedicated auth mounts (not the current heartbeat container). Route only through the explicitly verified instance listener. Independently verify the Docker identity, mounts, restart policy and all external supervisors. Route changes need an API-side provisioning mechanism and verification.
- Wire the actual host observation and launch/provisioning callbacks, independently validate complete session inventory, verify actual recovered status/heartbeats and dispatch routing; implement a verified drain and explicit approval channel for supervised failback.
- Perform end-to-end integration in a disposable topology and controlled WhatsApp test identity. Verify restore with actual Baileys/Chromium profiles; never use customer auth in CI. Do not enable automated promotion until all gates are satisfied.
- Release monitoring/reconciliation independently if the failover gates are not ready. Obtain separate approval for any controlled live failover or worker restart. Never replay uncertain claims.
