// One manager per session generation. No promotion, implicit replacement,
// or shared auth-state handoff. The host must fence the old process first.
import {createScopedRuntimeStore} from './scoped-runtime-store.js';
import {captureOwnership} from './runtime-ownership-grant.js';
export class FencedRuntimePool {
 #entries=new Map();
 #creating=new Set();
 constructor({workerId,transport,createManager,maxSessions=100}){
   if(typeof transport!=='function'||typeof createManager!=='function'||!Number.isSafeInteger(maxSessions)||maxSessions<1)throw Error('Invalid runtime pool configuration');
   this.workerId=workerId;this.transport=transport;this.createManager=createManager;this.maxSessions=maxSessions;
 }
 async attach(row,engine){
   const grant=captureOwnership(row,this.workerId),id=grant.sessionId;
   if(engine!=='baileys'&&engine!=='chromium')throw Error('Unsupported messaging engine');
   if(this.#creating.has(id)||this.#entries.has(id))throw Error('Runtime already exists; supervised retirement required');
   if(this.#entries.size+this.#creating.size>=this.maxSessions)throw Error('Runtime capacity reached');
   this.#creating.add(id);
   const scoped=createScopedRuntimeStore(row,this.workerId,this.transport);
   try{
     await scoped.assertOwnership();
     const manager=await this.createManager({engine,store:scoped.store,grant});
     if(typeof manager?.disconnectRuntime!=='function')throw Error('Manager must support non-logout disconnection');
     this.#entries.set(id,{scoped,manager,engine,busy:false,retiring:false});
     return grant;
   }catch(error){scoped.revoke();throw error;}
   finally{this.#creating.delete(id)}
 }
 #entry(id){
   const entry=this.#entries.get(id);
   if(!entry||entry.retiring||entry.scoped.isRevoked())throw Error('Runtime unavailable or revoked');
   return entry;
 }
 async lifecycle(id,action,options){
   if(!['restore','connect','restart','logout'].includes(action))throw Error('Unsupported lifecycle action');
   const entry=this.#entry(id);
   if(entry.busy)throw Error('Runtime operation in progress');
   entry.busy=true;
   try{
     await entry.scoped.assertOwnership();
     if(entry.retiring)throw Error('Runtime retiring');
     return await entry.manager[action](id,options);
   }finally{entry.busy=false}
 }
 async dispatch(row,uploaded){
   const id=row?.session_id,entry=this.#entry(id);
   if(entry.busy)throw Error('Runtime operation in progress');
   entry.busy=true;
   try{
     return await entry.scoped.runMessage(row,()=>{
       if(entry.retiring)throw Error('Runtime retiring');
       if(row.message_type==='text')return entry.manager.sendText(id,row);
       if(['image','video','audio','document'].includes(row.message_type))return entry.manager.sendMedia(id,row,uploaded);
       return entry.manager.sendAction(id,row);
     });
   }finally{entry.busy=false}
 }
 // This local retirement is NOT physical process fencing. It prevents new
 // calls and closes the local runtime without logging out the WhatsApp identity.
 // If shutdown fails, keep the revoked entry and refuse replacement.
 async retire(id){
   const entry=this.#entries.get(id);
   if(!entry)return;
   if(entry.busy)throw Error('Runtime operation in progress');
   if(entry.retiring)throw Error('Runtime retirement in progress');
   entry.retiring=true;entry.scoped.revoke();
   try{
     await entry.manager.disconnectRuntime(id);
     this.#entries.delete(id);
   }finally{entry.retiring=false}
 }
}
