// Offline escrow protocol. The recovery private key stays on the operator's
// independent device. Only the encrypted backup key and public challenge may
// leave the VPS; never publish raw backup keys or a private recovery key.
import {createPublicKey,createPrivateKey,publicEncrypt,privateDecrypt,constants,createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
const check=(v,m)=>{if(!v)throw Error(m)};
const ref=v=>typeof v==='string'&&/^[A-Za-z0-9._-]{1,100}$/.test(v)&&v!=='.'&&v!=='..';
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function publicIdentity(key){
 const k=key?.type==='public'?key:createPublicKey(key);
 check(k.asymmetricKeyType==='rsa'&&k.asymmetricKeyDetails.modulusLength>=3072,'Recovery key must be RSA 3072-bit or stronger');
 return {key:k,fingerprint:createHash('sha256').update(k.export({type:'spki',format:'der'})).digest('hex')};
}
function label(record){return Buffer.from(JSON.stringify(['relaywa-backup-key-escrow-v1',record.keyReference,record.recipientFingerprint,record.challenge]))}
function proof(key,record){return createHmac('sha256',key).update(label(record)).update(Buffer.from(record.ciphertext,'base64')).digest('hex')}
function validate(record){
 check(record?.version===1&&ref(record.keyReference)&&hex(record.recipientFingerprint)&&hex(record.challenge)&&typeof record.ciphertext==='string'&&record.ciphertext.length<=2048&&/^[A-Za-z0-9+/]+={0,2}$/.test(record.ciphertext),'Invalid escrow envelope');
}
export function wrapBackupKey({key,keyReference,recipientPublicKey,expectedFingerprint}){
 check(Buffer.isBuffer(key)&&key.length===32&&ref(keyReference)&&hex(expectedFingerprint),'Invalid key escrow input');
 const identity=publicIdentity(recipientPublicKey);
 check(identity.fingerprint===expectedFingerprint,'Recovery public key fingerprint mismatch');
 const record={version:1,keyReference,recipientFingerprint:identity.fingerprint,challenge:randomBytes(32).toString('hex')};
 const ciphertext=publicEncrypt({key:identity.key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256',oaepLabel:label(record)},key);
 return Object.freeze({...record,ciphertext:ciphertext.toString('base64')});
}
// Execute only on the independently controlled recovery device. The caller
// must store the envelope and private key securely and separately, and
// return only the receipt. This function does not print decrypted material.
export function recoverEscrowReceipt({record,recipientPrivateKey}){
 validate(record);
 const privateKey=recipientPrivateKey?.type==='private'?recipientPrivateKey:createPrivateKey(recipientPrivateKey),identity=publicIdentity(privateKey);
 check(identity.fingerprint===record.recipientFingerprint,'Recovery identity mismatch');
 const key=privateDecrypt({key:privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256',oaepLabel:label(record)},Buffer.from(record.ciphertext,'base64'));
 try{
  check(key.length===32,'Invalid recovered backup key');
  return Object.freeze({version:1,keyReference:record.keyReference,recipientFingerprint:record.recipientFingerprint,challenge:record.challenge,proof:proof(key,record)});
 }finally{key.fill(0)}
}
// Verify a receipt against the exact wrapped key. This proves decryption,
// not independent physical storage; the operator must separately confirm
// the external device/vault and retention. Never synthesize that approval.
export function verifyEscrowReceipt({key,record,receipt}){
 try{
  validate(record);
  if(!Buffer.isBuffer(key)||key.length!==32||receipt?.version!==1||receipt.keyReference!==record.keyReference||receipt.recipientFingerprint!==record.recipientFingerprint||receipt.challenge!==record.challenge||!hex(receipt.proof))return false;
  return timingSafeEqual(Buffer.from(receipt.proof,'hex'),Buffer.from(proof(key,record),'hex'));
 }catch{return false}
}
