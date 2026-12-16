import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {Script} from 'node:vm';

const startPattern=/^    async createStripeBillingPortal\(organizationId\) \{$/gm;
const endPattern=/^    async createManual\(organizationId, input\) \{$/gm;
export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

export function parts(code) {
  const starts=[...code.matchAll(startPattern)], ends=[...code.matchAll(endPattern)];
  if(starts.length!==1||ends.length!==1||ends[0].index<=starts[0].index)throw Error('Unexpected or ambiguous compiled billing method boundaries');
  const start=starts[0].index,end=ends[0].index;
  return {prefix:code.slice(0,start),method:code.slice(start,end),suffix:code.slice(end)};
}

export function verifyCandidate(candidate){
  const {method}=parts(candidate);
  const mode=method.indexOf('subscription.stripe_livemode !== stripeLivemode');
  const rejectsUnlinked=method.indexOf('!subscription?.provider_customer_id || !subscription.provider_subscription_id');
  const opens=method.indexOf('this.stripe.createBillingPortal(subscription.provider_customer_id)');
  if(!method.includes("WHERE organization_id=$1 AND provider='stripe' LIMIT 1")||
     !method.includes('new common_1.ServiceUnavailableException(')||
     !method.includes('new common_1.ConflictException(')||
     rejectsUnlinked<0||mode<rejectsUnlinked||opens<mode)throw Error('Candidate lacks required workspace or Stripe-mode guards');
  return method;
}

export function reconcile(baseline,candidate,expected){
  if(!/^[a-f0-9]{64}$/.test(expected)||sha256(Buffer.from(baseline))!==expected)
    throw Error('Unverified production baseline; no output written');
  const live=parts(baseline);
  if(!live.prefix.includes('require("@nestjs/common")')||
     !live.method.includes("AND stripe_livemode=$2 LIMIT 1")||
     !live.method.includes('this.stripe.isLiveMode()')||
     !live.suffix.includes('async syncPendingStripeCheckout(')||
     !live.suffix.includes('async handleForwardedStripeEvent('))
    throw Error('Production baseline does not have the expected billing bridge and legacy portal method');
  const updated=live.prefix+verifyCandidate(candidate)+live.suffix;
  const result=parts(updated);
  if(result.prefix!==live.prefix||result.suffix!==live.suffix)throw Error('Unrelated production bytes changed');
  new Script(updated);
  return updated;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const [baselinePath,candidatePath,expected,outputPath]=process.argv.slice(2);
  if(!baselinePath||!candidatePath||!expected||!outputPath)throw Error('Pass baseline file, validated candidate, expected baseline SHA-256, and a new output file');
  const [baseline,candidate]=await Promise.all([readFile(baselinePath,'utf8'),readFile(candidatePath,'utf8')]);
  const output=reconcile(baseline,candidate,expected);
  await writeFile(outputPath,output,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({baseline_sha256:expected,output_sha256:sha256(output),scope:'createStripeBillingPortal only; no deploy performed'}));
}
