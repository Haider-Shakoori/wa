import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parts,reconcile,sha256,verifyCandidate} from './reconcile-compiled.mjs';

const oldMethod=[
'    async createStripeBillingPortal(organizationId) {',
"        return this.db.query('SELECT * WHERE organization_id=$1 AND stripe_livemode=$2 LIMIT 1', [organizationId, this.stripe.isLiveMode()]);",
'    }',''].join('\n');
const baseline='const common_1 = require("@nestjs/common");\nclass PaymentsService {\n'+oldMethod+
'    async createManual(organizationId, input) {\n    }\n'+
'    async syncPendingStripeCheckout(input) {return input;}\n'+
'    async handleForwardedStripeEvent(event) {return event;}\n}\n';
const compiledPath=process.env.RELAYWA_COMPILED_CANDIDATE;
const candidate=compiledPath&&await readFile(compiledPath,'utf8');

test('guarded reconciliation leaves checkout and verified webhook bridge bytes identical',{skip:!candidate},()=>{
 const out=reconcile(baseline,candidate,sha256(baseline));
 const original=parts(baseline),next=parts(out);
 assert.equal(next.prefix,original.prefix);
 assert.equal(next.suffix,original.suffix);
 assert.notEqual(next.method,original.method);
 assert.equal(next.method,verifyCandidate(candidate));
});

test('refuses a changed baseline, missing bridge, or ambiguous method',{skip:!candidate},()=>{
 assert.throws(()=>reconcile(baseline+'\n',candidate,sha256(baseline)),/Unverified production baseline/);
 const missing=baseline.replace('async handleForwardedStripeEvent','async otherMethod');
 assert.throws(()=>reconcile(missing,candidate,sha256(missing)),/does not have/);
 const ambiguous=baseline.replace(oldMethod,oldMethod+oldMethod);
 assert.throws(()=>reconcile(ambiguous,candidate,sha256(ambiguous)),/ambiguous/);
});

test('refuses a compiled candidate missing tenant and mode checks',()=>{
 assert.throws(()=>verifyCandidate(baseline),/lacks required/);
});
