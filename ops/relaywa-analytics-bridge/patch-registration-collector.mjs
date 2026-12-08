// Minimal patch to the deployed D1 collector. Fail closed on source drift.
export function patchRegistrationCollector(source){
 const anchor="const publicPaths=new Set(['/', '/pricing',";
 if(source.split(anchor).length!==2)throw Error('Unexpected public path allowlist');
 if(!source.includes("publicPaths.has(path)")||!source.includes("response.status===200")||!source.includes("relaywa_analytics_optout")||!source.includes("INSERT INTO website_pageviews"))throw Error('Existing collector safeguards not found');
 return source.replace(anchor,"const publicPaths=new Set(['/', '/register', '/pricing',");
}
