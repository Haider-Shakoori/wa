# Safe text retries (preview; disabled by default)

Supported across subscription plans when both the API and worker feature flags are enabled. Apply migration 056 before deploying the new API or worker code, even if the flag remains disabled.

## API contract

`POST /api/whatsapp-sessions/{sessionId}/messages/text`

Opt in with a unique `clientMessageId` and `retryExpiresAt`, an ISO 8601 timestamp in the future and no more than 120 seconds ahead of the request. Set it to the actual validity deadline (for an OTP, no later than the code expiry). Omit it if the expiry is unknown or if a retry is unwanted. Other message types and the existing scheduling/priority/maxAttempts fields are unchanged. The feature is intentionally not enabled by default for all text.

Example payload (generate the expiry and ID at runtime):

```js
const payload = {
  to: recipient,
  text: message,
  clientMessageId: crypto.randomUUID(),
  retryExpiresAt: new Date(Date.now() + 90_000).toISOString()
};
```

The response may be a queued message rather than a sent message. Check `status`, `retry_pending`, `attempts`, `max_attempts`, `next_attempt_at` and `retry_expires_at` on the original message record. Poll its existing message status endpoint; do not submit another message. A retry does not incur another outbound quota debit. Delays of 15, 30 and 60 seconds are minimum delays after successive pre-send failures, not a guaranteed schedule. The deadline can prevent later attempts. Three retries maximum.

Only explicitly typed pre-send local runtime unavailability is eligible. Connection Closed, transport timeouts, provider errors, and unknown outcomes after calling the messaging engine are never automatically retried. A worker crash after claim leaves an uncertain claimed message for investigation; automatic reclamation would risk duplicates. No absolute provider-level exactly-once guarantee is made. Existing failures and uploads are excluded.

## Rollout gates

- Verify actual deployed API and worker source and preserve local adaptations.
- Run full CI and disposable PostgreSQL integration tests.
- Apply additive migration with bounded lock time; retain rollback files and verify current sessions, leases, API health and both worker heartbeats.
- Deploy compatible API and worker code with flags off; a worker restart/handover can affect sessions, so use a separately authorized controlled rollout.
- Verify real API and customer dashboard rendering; live Cloudflare recovery assets may require a separate patch.
- Enable both flags only when all gates pass. Drain pending retries before disabling the worker poller; do not reclaim uncertain claimed rows.
