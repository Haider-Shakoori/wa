# Fenced runtime release preflight and rollback

## Scope

This release is staged only. Do not run a migration, restart a service, enroll a live runtime, or start a replacement from this runbook without a separately authorized maintenance window. A successful CI run is not evidence of successful live WhatsApp recovery.

### Baseline observed on December 8, 2026

- PostgreSQL 17.11; session and tenant identifiers are text, attempts are bigint.
- Ownership migration columns and new ownership tables are not present.
- Six connected Baileys sessions and one logged-out Baileys session belong to the primary.
- Two historical claimed outbound messages; zero queued outbound messages and zero queued/claimed commands at the time of inspection. These counts must be refreshed immediately before any maintenance.
- The existing standby is heartbeat-only. Do not replace or stop it as part of staging.
- About 7 GB available on the VPS. Preserve capacity and verify backup space.

## Release requirements

1. Record exact source revision, immutable Docker image ID, source and dist hashes, production-only bridge differences, runtime dependency versions, and current service health. Package candidate and baseline separately; use private permissions and checksums. Preserve the existing safe retry release and startup flags.
2. Verify migrations 057–062 against a disposable PostgreSQL database with the actual table types and relevant constraints. Acquire short lock and statement timeouts for the authorized production migration. Do not silently apply if any expected precondition differs.
3. A legacy-only stage may be rolled back to the original API/worker binaries **only if** no ownership-instance assignments, enrolled runtime identities, or open/previously committed failover incident exist. Additive schema may remain. Do not automatically drop audit tables or columns.
4. Once primary enrollment or transfer occurs, binary rollback alone is unsafe. Keep both runtimes fenced and inspect current database ownership, auth tree location and integrity, and instance revocation. Do not restore old DB or auth backups automatically; do not restart the original runtime using a revoked identity.
5. Explicitly classify every session, including logged-out/inactive sessions. The current transfer intentionally rejects a mixed or incomplete cohort. Before enrolling the connected cohort, implement and test a separate supervised inactive-session disposition. Do not change customer session data or clear ownership merely to satisfy the count.
6. Historical claimed messages remain untouched. Do not requeue or replay them. Validate stale-work reconciliation and ensure direct uploads, callback side effects, webhooks and subscription rules are preserved.
7. The primary must be converted to an instance-scoped runtime before automatic failover. The target needs separate private auth directories, an immutable worker source and dependency snapshot, a stopped container, verified routes, and a coordinator-only DB credential.
8. Verify primary and standby engine startup, all claim paths, real test-profile restoration, exact target health and physical fencing in a dedicated isolated drill. Obtain separate approval for any live cutover.

## Rollback decision matrix

| State | Safe action |
|---|---|
| Staging only | Discard the candidate; leave services untouched. |
| Additive migrations, no enrolled identities or ownership changes | Restore verified baseline binaries during authorized window; retain additive schema. |
| New bridge deployed, protocol still inactive | Verify zero enrollment/assignments/incidents before binary rollback. |
| Enrolled runtime or handoff in progress | Freeze dispatch and require supervised recovery; verify physical fences and durable journal. |
| Ownership transfer committed | Do not decrement epochs, un-revoke old credentials, restore stale auth or replay old claims. Recover current owner or use new supervised handover. |
| Ambiguous DB commit or auth move | Read-only inspection under lock; no automatic reversal. |

## Remaining blockers

Production host observation and independent supervisor proof; coordinator role and route provisioning; initial primary enrollment; inactive-session disposition; real engine/dispatch and callback parity; isolated end-to-end drill. Do not enable automatic promotion until all blockers are resolved.

## Initial enrollment update

Migration 063 adds the enrollment and inactive-session disposition journal. The staged initial cutover binds the exact approved connected cohort to a fresh runtime instance and increments ownership epochs. Logged-out sessions retain their records and status, but are placed under a revoked quarantine identity with no worker assignment or lease. This is an explicit temporary restriction: ordinary lifecycle requests for these sessions are rejected by the staged bridge until supervised reassignment is implemented. Do not enroll production before this reconnect path and dynamic provisioning for newly created sessions are complete.

Historical claimed outbound rows remain untouched. Initial recovery leases are granted only once after binding. The existing release package predates migration 063 and must be rebuilt; do not use it for activation.

## Dynamic admission update

Migration 064 adds a singleton coordinator-controlled admission gate and per-generation assignment records. With the separate FENCED_DYNAMIC_ADMISSION_ENABLED flag enabled on the API and runtime, the authenticated tenant lifecycle service can assign a new pending session or reconnect an enrollment-quarantined logged-out session. The new assignment and connect command are committed together; the runtime discovers only its own currently leased assignments and reserves a fresh private profile directory. It must not restore old credentials. Existing session capacity is limited to 100 per runtime and six Chromium sessions. An expired lease requires supervised recovery, not an automatic reassignment.

The privileged host must open admission only after runtime and route verification, close admission before draining or handover, and keep its actual auth-root inventory updated as dynamic sessions are added. The transfer transaction independently rejects an open admission gate. New runtime identities must not inherit the revoked owner's admission. Initial enrollment and normal later logout/deletion/mixed inactive cohorts need end-to-end operational verification; ordinary logged-out sessions can remain attached to their current authorized runtime, and a later failover with an unsupported mixed cohort must hold for supervised reconciliation.

The previous release candidate predates migrations 063–064 and is superseded. No automatic promotion or production activation is authorized.

## Operational host preflight (December 9, 2026 Kabul time)

The GitHub-hosted real Docker synthetic-profile rehearsal, full CI and PostgreSQL integration passed at fbdef8d. A disabled host-specific configuration and read-only readiness report have been prepared on the VPS. These are evidence, not activation approval.

Observed current inventory: six active Baileys profiles present, one logged-out session, four additional top-level profile directories not matched to the current undeleted session inventory. Do not delete or modify the unmatched directories. Both legacy auth roots have private modes but are owned by UID 1000; the candidate coordinator/API/worker configuration uses UID 0. The six active profile directories are not private enough for the staged encrypted backup function. Resolve ownership and permissions only after a verified physical fence, with an approved per-session backup/copy plan. Do not recursively chmod/chown active auth trees. Same filesystem was observed; verify target mount device too during cutover.

The existing primary uses restart=unless-stopped. The heartbeat-only standby and analytics service/timer must be preserved. Docker socket access is not exclusive to the coordinator. Do not remove other accounts' Docker access or mask unrelated services; audit and establish a separately authorized operational fence. The proposed dedicated dispatch port was free at observation time; recheck before provisioning. API route mount, coordinator-only role and external backup key are not provisioned. All activation gates remain false.

Next operational sequence: complete dispatch/webhook/callback parity on a test identity; provision private coordinator role/key and dedicated stopped replacement outside live auth paths; review a specific maintenance plan for initial primary cutover and verified backup; apply additive migrations and enable only the necessary guarded paths during that window. Actual WhatsApp pairing/recovery remains a release gate. No production enrollment, container creation, restart, schema change or auth modification was performed.

## Background service compatibility and launch authority

The production worker also runs the operational health scan, alert mailer, webhook enqueue/claim/delivery, and billing-notification worker. The staged replacement now has a separate background-only entrypoint and a dedicated API bridge with an explicit operation allowlist. Neither session ownership nor WhatsApp dispatch is granted to the background token. The new endpoint remains disabled unless RELAYWA_BACKGROUND_ENABLED=true and a distinct 43-character RELAYWA_BACKGROUND_TOKEN is provisioned on the API. The background process receives the token through RELAYWA_BACKGROUND_TOKEN_FILE, and must not receive WORKER_DISPATCH_SECRET or DATABASE_URL. Preserve separately provisioned SMTP and webhook encryption configuration; never expose them in logs or command arguments.

Run only one background consumer topology during the initial cutover. Stop the old global loop before starting the new background process; preserve outstanding claims and inspect ambiguous delivery outcomes. The staged background process reuses the existing webhook and billing implementations, so their existing delivery/retry semantics remain; validate notification delivery with a test endpoint and test mailbox before approval. The new transport does not automatically replay a failed claim. Do not enable the new background service merely because the code builds.

The production message dispatch overlay now locks the session and rechecks its ownership before a late legacy transport failure can mark a queued message failed. Existing fenced-queue failures remain untouched by that legacy fallback.

Current Docker socket is root:docker mode 0660 with a non-coordinator account in the docker group. Exclusive launch authority is not established. Do not change this account's access, restart Docker, or mask unrelated services without a reviewed maintenance plan. The independent supervisor attestation must remain false until the access review and physical fencing procedure are verified. The package staged at 1e7e833 is superseded; rebuild from the final reviewed revision including the background-only bridge, entrypoint and production dependencies.

## Final DBA and maintenance gate

Production uses a non-public application schema. Confirm current_schema() and the database name using a read-only transaction immediately before migration. Use render-coordinator-role.mjs with the explicitly approved schema to render the NOLOGIN role grants, review the generated SQL, and set the migration and coordinator connection search_path explicitly to the same schema (not public). Verify effective privileges before creating a separate login credential. Private PostgreSQL TCP is reachable from the host; no additional public port is needed. A TCP connection does not establish successful restricted-role authentication.

The original worker remains live, and independent backup-key escrow is not yet available. Do not create a production key with a fictitious escrow acknowledgement or place key material inside the release package. Use a user-approved independent vault/off-host encrypted store, and verify recovery with a synthetic archive before authorizing a live profile backup.

Exclusive Docker launch authority remains unverified. Preserve existing administrator access and unrelated workloads. Until an approved enforcement mechanism and independent supervisor review exist, do not claim automatic failover readiness. A supervised cutover still requires the exact physical fence, key escrow, and reviewed migration/rollback plan.

The next release operation would require an explicitly approved maintenance window: refresh queue and cohort inventory; block new admissions/dispatch, drain and verify work, preserve the baseline; apply reviewed additive migrations in the verified schema; create the restricted coordinator identity and test access; stage and verify the dedicated stopped runtime; establish physical fence, migrate approved profiles and verify encrypted backups; bind ownership and authorize recovery only after all prerequisites. Actual live recovery must be verified before reopening admissions; no automatic promotion until the separate launch authority and real failover/failback gates pass.
