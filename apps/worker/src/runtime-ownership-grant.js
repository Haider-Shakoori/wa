// Immutable generation captured at socket/claim creation, never looked up
// from a mutable session map when a delayed callback fires.
const decimal=value=>typeof value==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(value)&&BigInt(value)<=9223372036854775807n;
export function captureOwnership(row,workerId){
 const sessionId=row?.sessionId??row?.session_id??row?.id;
 const organizationId=row?.organizationId??row?.organization_id;
 const epoch=row?.ownershipEpoch??row?.ownership_epoch;
 if(typeof sessionId!=='string'||!sessionId||typeof organizationId!=='string'||!organizationId||typeof workerId!=='string'||!/^[a-zA-Z0-9._:-]{1,120}$/.test(workerId)||!decimal(epoch))throw new Error('Invalid runtime ownership grant');
 if(row.worker_id!==workerId)throw new Error('Ownership assigned to a different worker');
 return Object.freeze({sessionId,organizationId,workerId,epoch});
}
export function captureWork(grant,row){
 const attempt=typeof row?.attempts==='number'&&Number.isSafeInteger(row.attempts)?String(row.attempts):row?.attempts;
 if(typeof row?.id!=='string'||!row.id||row.session_id!==grant.sessionId||row.organization_id!==grant.organizationId||row.worker_id!==grant.workerId||row.claim_ownership_epoch!==grant.epoch||row.status!=='claimed'||!decimal(attempt)||attempt==='0')throw new Error('Work claim is not bound to this runtime generation');
 return Object.freeze({...grant,id:row.id,attempt});
}
// The sender must obtain a grant before constructing callbacks. A rejection
// is terminal for this callback; never fetch a newer grant and retry it.
export function scopedCallback(transport,grant,path,fields={}){
 if(typeof transport!=='function')throw new Error('Missing runtime transport');
 const body=Object.freeze({...fields,sessionId:grant.sessionId,organizationId:grant.organizationId,workerId:grant.workerId,ownershipEpoch:grant.epoch});
 return ()=>transport(path,body);
}
