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
