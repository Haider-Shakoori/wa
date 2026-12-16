import Stripe from 'stripe';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';

const key = process.env.STRIPE_SECRET_KEY ?? '';
assert.match(key, /^(sk|rk)_test_/, 'A Stripe sandbox secret is required; live credentials are refused.');
const stripe = new Stripe(key, {timeout: 15000, maxNetworkRetries: 1});
const configs = await stripe.billingPortal.configurations.list({active:true, is_default:true, limit:2});
assert.equal(configs.data.length,1,'Exactly one active default sandbox portal is required');
const [config]=configs.data;
assert.equal(config.livemode,false);
assert.equal(config.features.subscription_cancel.enabled,true);
assert.equal(config.features.subscription_cancel.mode,'at_period_end');
assert.equal(config.features.subscription_cancel.proration_behavior,'none');
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_CI_MODULE).href);
let clock, product, price, browser;
const readClock=async()=>stripe.testHelpers.testClocks.retrieve(clock.id);
async function waitClock(){
  for(let i=0;i<45;i++){
    const c=await readClock();
    if(c.status==='ready')return;
    assert.equal(c.status,'advancing','Test clock stopped unexpectedly');
    await new Promise(resolve=>setTimeout(resolve,2000));
  }
  throw new Error('Test clock timed out');
}
try {
  clock=await stripe.testHelpers.testClocks.create({frozen_time:Math.floor(Date.now()/1000),name:'RelayWA portal cancellation CI'});
  assert.notEqual(clock.livemode,true);
  const customer=await stripe.customers.create({test_clock:clock.id,description:'Disposable RelayWA portal cancellation CI'});
  assert.equal(customer.livemode,false);
  product=await stripe.products.create({name:'RelayWA portal cancellation CI fixture'});
  price=await stripe.prices.create({product:product.id,currency:'usd',unit_amount:100,recurring:{interval:'month'}});
  const pm=await stripe.paymentMethods.attach('pm_card_visa',{customer:customer.id});
  await stripe.customers.update(customer.id,{invoice_settings:{default_payment_method:pm.id}});
  const initial=await stripe.subscriptions.create({customer:customer.id,items:[{price:price.id}],default_payment_method:pm.id});
  assert.equal(initial.livemode,false);
  assert.equal(initial.status,'active');
  assert.equal(initial.cancel_at_period_end,false);
  const end=initial.items.data[0]?.current_period_end ?? initial.current_period_end;
  assert.ok(Number.isInteger(end));
  const invoices=await stripe.invoices.list({customer:customer.id,limit:10});
  assert.equal(invoices.data.length,1);
  assert.equal(invoices.data[0].status,'paid');
  const portal=await stripe.billingPortal.sessions.create({
    customer:customer.id,return_url:'https://relaywa.com/subscription',
    flow_data:{type:'subscription_cancel',subscription_cancel:{subscription:initial.id}},
  });
  assert.equal(portal.livemode,false);
  assert.equal(portal.configuration,config.id);
  assert.equal(new URL(portal.url).origin,'https://billing.stripe.com');
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage();
  try {
    await page.goto(portal.url,{waitUntil:'domcontentloaded',timeout:30000});
    const cancel=page.getByRole('button',{name:/^(cancel subscription|confirm cancellation)$/i});
    await cancel.click({timeout:15000});
    let observed;
    for(let i=0;i<12;i++){
      observed=await stripe.subscriptions.retrieve(initial.id);
      if(observed.cancel_at_period_end || observed.cancel_at===end)break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    assert.equal(observed.livemode,false);
    assert.equal(observed.status,'active','Access must not end immediately');
    assert.ok(observed.cancel_at_period_end || observed.cancel_at===end,'Renewal must be stopped');
    assert.equal(observed.cancel_at ?? end,end,'Access must not extend beyond the paid period');
    assert.equal(observed.items.data[0].current_period_end,end);
  } catch {
    // Do not expose a private portal-session URL or checkout browser trace in CI.
    throw new Error('Hosted sandbox portal did not confirm a scheduled end-of-period cancellation.');
  }
  await stripe.testHelpers.testClocks.advance(clock.id,{frozen_time:end+7200});
  await waitClock();
  const expired=await stripe.subscriptions.retrieve(initial.id);
  assert.equal(expired.status,'canceled');
  const after=await stripe.invoices.list({customer:customer.id,limit:10});
  assert.deepEqual(after.data.map(i=>i.id),invoices.data.map(i=>i.id),'Cancellation must not generate another invoice');
  const charges=await stripe.charges.list({customer:customer.id,limit:10});
  assert.equal(charges.data.length,1);
  assert.equal(charges.data[0].amount_refunded,0);
  console.log('PASS paid sandbox customer canceled in Stripe portal: access ended on schedule, no renewal invoice or refund.');
} finally {
  await browser?.close().catch(()=>{});
  if(clock) await stripe.testHelpers.testClocks.del(clock.id).catch(()=>{});
  if(price) await stripe.prices.update(price.id,{active:false}).catch(()=>{});
  if(product) await stripe.products.update(product.id,{active:false}).catch(()=>{});
}
