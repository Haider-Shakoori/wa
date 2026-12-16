import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('renewal card portal belongs to authenticated billing-managed organization', async () => {
  const c = await readFile(new URL('../src/payments/payments.controller.ts', import.meta.url), 'utf8');
  const s = await readFile(new URL('../src/payments/payments.service.ts', import.meta.url), 'utf8');
  const p = await readFile(new URL('../src/payments/stripe.provider.ts', import.meta.url), 'utf8');
  assert.match(c, /@Post\('stripe\/billing-portal'\)/);
  assert.match(c, /@Post\('stripe\/billing-portal'\)\s+@UseGuards\(JwtAuthGuard, PermissionGuard\)\s+@RequirePermissions\(PERMISSIONS\.BILLING_MANAGE\)\s+billingPortal/);
  assert.match(c, /createStripeBillingPortal\(request\.auth\.org\)/);
  assert.match(s, /WHERE organization_id=\$1 AND provider='stripe'/);
  assert.match(p, /billingPortal\.sessions\.create/);
  assert.match(p, /customer: customerId/);
});

test('card entry stays on Stripe and is offered in subscription settings', async () => {
  const view = await readFile(new URL('../../web/components/relay-workspace.tsx', import.meta.url), 'utf8');
  assert.match(view, /Open Stripe billing portal/);
  assert.match(view, /\/billing\/stripe\/billing-portal/);
  assert.match(view, /billing\.stripe\.com/);
});

test('cancellation status uses the Stripe subscription and environment and cannot grant more paid time', async () => {
  const service = await readFile(new URL('../src/payments/payments.service.ts', import.meta.url), 'utf8');
  const subscription = await readFile(new URL('../src/subscriptions/subscriptions.service.ts', import.meta.url), 'utf8');
  const scheduled = service.split('private async handleStripeStatus(')[1]?.split('private async handleStripeCancellation(')[0];
  assert.ok(scheduled);
  assert.match(scheduled, /SET cancel_at_period_end=\$2/);
  assert.match(scheduled, /provider='stripe' AND provider_subscription_id=\$1 AND stripe_livemode=\$3/);
  assert.doesNotMatch(scheduled, /current_period_end\s*=|refunds\.create|status='active'/);
  const ended = service.split('private async handleStripeCancellation(')[1]?.split('async approveManual(')[0];
  assert.ok(ended);
  assert.match(ended, /SET status='canceled'/);
  assert.match(ended, /provider='stripe' AND provider_subscription_id=\$1 AND stripe_livemode=\$5/);
  assert.doesNotMatch(ended, /refunds\.create|current_period_end\s*=/);
  assert.match(subscription, /canSendMessages: environmentMatches && \['trialing','active'\].*\n\s+new Date\(subscription\.current_period_end\).getTime\(\)>Date.now\(\)/);
});
