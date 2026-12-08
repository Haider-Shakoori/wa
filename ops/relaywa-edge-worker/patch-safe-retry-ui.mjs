const marker='RELAYWA_SAFE_RETRY_UI_V1';
const replace=(s,a,b)=>{if(s.split(a).length!==2)throw Error('Unexpected live UI anchor: '+a.slice(0,100));return s.replace(a,b)};
export function patchRetryUi(source){
 if(source.includes(marker)||!source.includes('Recent message traffic')||!source.includes('Send a live test message'))throw Error('Unexpected customer dashboard signature');
 let s=replace(source,'y(`Sent successfully - `+t.id)','y(t.retry_pending===!0&&t.status===`queued`?`Retry scheduled - `+t.id:t.status===`sent`?`Sent successfully - `+t.id:`Message `+(t.status||`accepted`)+` - `+t.id)');
 s=replace(s,'children:[(0,f.jsx)(`span`,{className:`state-dot`}),e.status]}),(0,f.jsx)(`small`,{children:new Date(e.created_at).toLocaleString()})]})]},e.id))','children:[(0,f.jsx)(`span`,{className:`state-dot`}),e.retry_pending===!0&&e.status===`queued`?`Retrying`:e.status]}),(0,f.jsx)(`small`,{children:new Date(e.created_at).toLocaleString()}),e.retry_pending===!0&&e.status===`queued`&&(0,f.jsx)(`small`,{children:`Attempt `+(Number(e.attempts)+1)+` of `+e.max_attempts+` · Next `+new Date(e.next_attempt_at).toLocaleTimeString()})]})]},e.id))');
 // Only refresh while a retry is displayed; avoid additional traffic for all users.
 s=replace(s,'(0,m.useEffect)(()=>{e&&n&&c()},[e,n]);async function c(){','(0,m.useEffect)(()=>{e&&n&&c()},[e,n]),(0,m.useEffect)(()=>{if(!e||!n||!i.some(e=>e.retry_pending===!0&&e.status===`queued`))return;let t=setTimeout(()=>void c(),5000);return()=>clearTimeout(t)},[e,n,i]);async function c(){');
 return '/* '+marker+' */\n'+s;
}
