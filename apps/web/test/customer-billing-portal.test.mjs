import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('subscription page explains cancellation and keeps the authenticated Stripe handoff',async()=>{
 const route=await readFile(new URL('../app/subscription/page.tsx',import.meta.url),'utf8');
 const page=await readFile(new URL('../components/relay-workspace.tsx',import.meta.url),'utf8');
 assert.match(route,/view="subscription"/);
 assert.match(page,/billing\.subscription\.stripe_livemode===stripeProvider\.stripe_livemode/);
 const portal=page.split('{linkedStripeInCurrentEnvironment&&<section')[1]?.split('</section>')[0];
 assert.ok(portal);
 assert.match(portal,/Manage subscription<\/h2>/);
 assert.match(portal,/stop automatic renewal/);
 assert.match(portal,/before you confirm/);
 assert.match(portal,/does not issue a refund or clear an unpaid balance/);
 assert.match(portal,/cancel_at_period_end===true/);
 assert.match(portal,/Automatic renewal is off/);
 assert.match(portal,/Scheduled period end/);
 assert.match(portal,/stripe\/billing-portal',token,\{method:'POST'\}/);
 assert.match(portal,/startsWith\('https:\/\/billing\.stripe\.com\/'\)/);
 assert.match(portal,/Open Stripe billing portal/);
 assert.doesNotMatch(portal,/Manage renewal card/);
});
