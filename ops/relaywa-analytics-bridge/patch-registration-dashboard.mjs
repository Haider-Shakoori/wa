const anchor='(0,c.jsxs)(`div`,{className:`panel website-traffic-verification`,children:[';
const mark='RELAYWA_REGISTRATION_REPORT_V1';
export function patchDashboard(source){
 if(source.includes(mark)||source.split(anchor).length!==2||!source.includes('x=l?.summary;return(0,c.jsxs)')||!source.includes('/platform/website-traffic?days='))throw Error('Unexpected live dashboard signature');
 // Reuse the existing React runtime and authenticated report, never fetch
 // additional credentials or insert HTML. Report fields are rendered as text.
 const added=`(0,c.jsxs)(\`section\`,{className:\`panel website-traffic-panel\`,"aria-label":\`Registration analytics\`,children:[
 (0,c.jsx)(\`h3\`,{children:\`Registration analytics\`}),
 l?.registration?(()=>{const r=l.registration,w=r.workspaceConversion;
 const row=(label,value,key)=>(0,c.jsxs)(\`div\`,{className:\`website-traffic-list-row\`,children:[(0,c.jsx)(\`span\`,{children:label}),(0,c.jsx)(\`b\`,{children:value})]},key??label);
 const pct=n=>w?.workspaces?(100*n/w.workspaces).toFixed(1)+'%':'—';
 return (0,c.jsxs)(\`div\`,{children:[
 row('Registration pageviews',p(r.traffic?.pageviews)),
 row('Estimated daily unique visitors',p(r.traffic?.daily_unique_visitors)),
 (0,c.jsx)(\`h4\`,{children:'New accounts by inferred method'}),
 ...(r.accountsByMethod??[]).map(x=>row(x.method,p(x.accounts))),
 (0,c.jsx)(\`h4\`,{children:'Registration attempt outcomes'}),
 ...(r.attemptsByProvider??[]).map(x=>row(x.provider+' · '+p(x.created)+' new · '+p(x.existing_accounts)+' existing · '+p(x.failed)+' failed · '+p(x.cancelled)+' cancelled · '+p(x.presumed_abandoned)+' presumed abandoned · '+p(x.pending)+' pending',p(x.attempts)+' attempts',x.provider)),
 !(r.attemptsByProvider??[]).length&&(0,c.jsx)(\`p\`,{className:'muted',children:'No tracked attempts reported.'}),
 (0,c.jsx)(\`h4\`,{children:'Failure reasons'}),
 ...(r.failureReasons??[]).map(x=>row(x.provider+' · '+String(x.reason).replaceAll('_',' '),p(x.attempts),x.provider+':'+x.reason)),
 (0,c.jsx)(\`h4\`,{children:'New workspace conversion'}),
 w? (0,c.jsxs)(\`div\`,{children:[row('New workspaces',p(w.workspaces)),row('WhatsApp connected',p(w.connected)+' · '+pct(w.connected)),row('Paying customers',p(w.paid)+' · '+pct(w.paid)),row('Connected and paid',p(w.connected_and_paid)+' · '+pct(w.connected_and_paid)),(0,c.jsx)(\`p\`,{className:'muted',children:r.conversionNote})]}):null,
 (0,c.jsx)(\`h4\`,{children:'Registration visitors by country'}),
 ...(r.countries??[]).map(x=>row(x.country_code,p(x.views)+' views · '+p(x.daily_unique_visitors)+' estimated visitors')),
 (0,c.jsx)(\`h4\`,{children:'Registration traffic sources'}),
 ...(r.sources??[]).map(x=>row(x.source,p(x.views)+' views')),
 (0,c.jsx)(\`p\`,{className:'muted',children:r.note})
 ]})})():(0,c.jsx)(\`p\`,{className:'muted',children:'Registration reporting is unavailable on this API version.'})
 ]}),`;
 return '/* '+mark+' */\n'+source.replace(anchor,added+anchor);
}
