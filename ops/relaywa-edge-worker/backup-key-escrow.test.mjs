import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash,randomBytes} from 'node:crypto';
import {wrapBackupKey,recoverEscrowReceipt,verifyEscrowReceipt} from './backup-key-escrow.mjs';
test('escrow proves recovery of exact key with pinned independent recovery identity',()=>{
 const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:3072});
 const key=randomBytes(32),fingerprint=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('hex');
 const input={key,keyReference:'backup-v1',recipientPublicKey:publicKey,expectedFingerprint:fingerprint};
 assert.throws(()=>wrapBackupKey({...input,expectedFingerprint:'0'.repeat(64)}),/fingerprint/);
 const record=wrapBackupKey(input);
 const receipt=recoverEscrowReceipt({record,recipientPrivateKey:privateKey});
 assert.equal(verifyEscrowReceipt({key,record,receipt}),true);
 assert.equal(verifyEscrowReceipt({key:randomBytes(32),record,receipt}),false);
 assert.equal(verifyEscrowReceipt({key,record:wrapBackupKey(input),receipt}),false);
 assert.equal(verifyEscrowReceipt({key,record,receipt:{...receipt,proof:'0'.repeat(64)}}),false);
 assert.throws(()=>recoverEscrowReceipt({record:{...record,keyReference:'different'},recipientPrivateKey:privateKey}));
 key.fill(0);
});
