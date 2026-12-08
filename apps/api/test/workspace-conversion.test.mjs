import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const read=p=>readFile(new URL(p,import.meta.url),'utf8');
test('cohort uses new workspaces, historical connection evidence and no current status requirement',async()=>{
 const sql=await read('../src/website-analytics/workspace-conversion.sql.ts');
 assert.match(sql,/SELECT id,created_at FROM organizations/);
 assert.match(sql,/s.last_connected_at>=c.created_at/);
 assert.match(sql,/e.event_type='session.connected'/);
 assert.doesNotMatch(sql,/s.status='connected'/);
 assert.match(sql,/count\(\*\) FILTER\(WHERE connected AND paid\)/);
});
test('conversion counts only positive paid manual or live Stripe transactions',async()=>{
 const sql=await read('../src/website-analytics/workspace-conversion.sql.ts');
 assert.match(sql,/p.status='paid'/);
 assert.match(sql,/p.plan_code<>'trial'/);
 assert.match(sql,/p.amount_cents::text::numeric>0/);
 assert.match(sql,/p.provider='manual' OR \(p.provider='stripe' AND lower\(p.stripe_livemode::text\) IN \('1','true','t'\)\)/);
 assert.match(sql,/p.paid_at>=c.created_at/);
});
test('dashboard uses workspace denominator, not anonymous visits',async()=>{
 const s=await read('../../web/components/platform-website-traffic.tsx');
 assert.match(s,/n\/c.workspaces/);
 assert.match(s,/Connected and paid/);
 assert.match(s,/conversionNote/);
});
