// Dedicated signed read-only export. No public routes on relaywa.com are changed.
const publicKey='MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtzT9odnCYvldecL7Z8HkkJfuhqXGUA/yR6e1h4n5hfyXU9zSRaHXgE65CL03UaBVVWHX+svdIbKf5ebh616c0g==';
const audience='relaywa-analytics-export-v1';
const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'private, no-store','x-content-type-options':'nosniff'}});
async function authorized(request,url,now=Date.now()){
  const stamp=request.headers.get('x-relaywa-timestamp')??'';
  const signature=request.headers.get('x-relaywa-signature')??'';
  if(!/^\d{13}$/.test(stamp)||Math.abs(now-Number(stamp))>60000||!/^[A-Za-z0-9+/]{86}==$/.test(signature))return false;
  try{
    const key=await crypto.subtle.importKey('spki',bytes(publicKey),{name:'ECDSA',namedCurve:'P-256'},false,['verify']);
    const payload=new TextEncoder().encode([audience,request.method,url.pathname+url.search,stamp].join('\n'));
    return await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,bytes(signature),payload);
  }catch{return false;}
}
export default {
  async fetch(request,env){
    const url=new URL(request.url);
    if(request.method!=='GET'||!['/v1/high','/v1/page'].includes(url.pathname))return json({error:'not found'},404);
    if(!await authorized(request,url))return json({error:'unauthorized'},401);
    try{
      if(url.pathname==='/v1/high'){
        if(url.search)return json({error:'bad query'},400);
        const row=await env.DB.prepare('SELECT coalesce(max(id),0) AS max_id FROM website_pageviews').first();
        return json({max_id:row.max_id});
      }
      const keys=[...url.searchParams.keys()];
      if(keys.length!==2||!keys.includes('after')||!keys.includes('high'))return json({error:'bad query'},400);
      const a=url.searchParams.get('after'),h=url.searchParams.get('high');
      if(!/^\d{1,15}$/.test(a)||!/^\d{1,15}$/.test(h)||Number(a)>Number(h))return json({error:'bad boundary'},400);
      const result=await env.DB.prepare('SELECT id,occurred_at,visit_day,visitor_key,path,country_code,traffic_type,bot_family,device_type,referrer_host,is_excluded,bot_verification FROM website_pageviews WHERE id>? AND id<=? ORDER BY id LIMIT 250').bind(Number(a),Number(h)).all();
      if(!result.success)return json({error:'read failed'},503);
      return json({rows:result.results});
    }catch{return json({error:'read failed'},503);}
  }
};
