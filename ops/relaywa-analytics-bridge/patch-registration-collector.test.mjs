import test from 'node:test';
import assert from 'node:assert/strict';
import {patchRegistrationCollector} from './patch-registration-collector.mjs';
const source="const publicPaths=new Set(['/', '/pricing','/help']);\n// publicPaths.has(path) response.status===200 relaywa_analytics_optout INSERT INTO website_pageviews";
test('adds only exact registration path',()=>assert.equal(patchRegistrationCollector(source),source.replace("'/', '/pricing'","'/', '/register', '/pricing'")));
test('rejects unknown, already patched or incomplete collector',()=>{for(const s of ['',patchRegistrationCollector(source),source.replace('relaywa_analytics_optout','')])assert.throws(()=>patchRegistrationCollector(s));});
