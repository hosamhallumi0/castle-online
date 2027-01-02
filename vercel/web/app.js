// מחבר את דף החנות לשרת
{
const H={'X-Kastil':'1'},J={...H,'Content-Type':'application/json'};
const call=async(u,o)=>{let r;try{r=await fetch(u,o)}catch{throw{code:'unavailable'}}const b=await r.json().catch(()=>({}));if(!r.ok)throw{code:b.code||'unavailable',message:b.message};return b};
const send=(m,u,b)=>call(u,{method:m,headers:J,body:JSON.stringify(b)});
const me=call('/api/me').catch(()=>({role:null}));
let data=null,role=null;const subs=new Set,path=p=>p.split('/');
const snap=(c,i)=>{const d=data?.[c]?.[i];return{id:i,exists:!!d,data:()=>d}};
async function pull(){try{const n=await call('/api/data?rev='+(data?.rev??''));if(!data||n.rev!==data.rev){data=n;subs.forEach(f=>f());
  if(role&&role!=='courier'){const k=Object.values(data.orders||{}).filter(o=>o.status==='חדשה').length;document.title=(k?`(${k}) `:'')+document.title.replace(/^\(\d+\) /,'')}}}catch{}}
const newId=()=>[...crypto.getRandomValues(new Uint8Array(20))].map(x=>'abcdefghjkmnpqrstuvwxyz23456789'[x%31]).join('');
const on=f=>{subs.add(f);if(data)setTimeout(f);return()=>subs.delete(f)};
const ref=(c,i)=>({id:i,path:c+'/'+i,
 set:async b=>{if(c==='orders'){const d=await send('POST','/api/orders',{...b,id:i});await pull();return d}else await send('PUT',`/api/doc/${c}/${i}`,b);await pull()},
 update:async b=>{await send('PATCH',`/api/${c}/${i}`,b);await pull()},
 onSnapshot:f=>on(()=>f(snap(c,i)))});
const col=c=>{let by,dir,max=1e9;const o={orderBy:(a,b)=>(by=a,dir=b,o),limit:n=>(max=n,o),doc:i=>ref(c,i||newId()),
 onSnapshot:f=>on(()=>{let d=Object.keys(data[c]||{}).map(i=>snap(c,i));if(by)d.sort((a,b)=>(a.data()[by]-b.data()[by])*(dir==='desc'?-1:1));f({docs:d.slice(0,max),metadata:{fromCache:false}})})};return o};
window.KASTIL=true;
window.claude={use:async n=>{role=(await me).role;
 if(n==='db')return{collection:col,doc:p=>ref(...path(p))};
 if(n==='user')return{canEdit:async()=>!!role};
 if(n==='assets')return role&&role!=='courier'?{upload:b=>call('/api/upload',{method:'POST',headers:{...H,'Content-Type':'image/jpeg'},body:b})}:null;
 if(n==='member')return{me:async()=>(await call('/api/member')).member,join:b=>send('POST','/api/member/join',b),login:b=>send('POST','/api/member/login',b),logout:()=>send('POST','/api/member/logout',{}),orders:async()=>(await call('/api/member/orders')).orders,track:async ids=>ids.length?(await send('POST','/api/member/track',{ids})).orders:[],save:b=>send('PATCH','/api/member',b),cart:c=>send('POST','/api/member/cart',{cart:c}),cancel:b=>send('POST','/api/member/cancel',b),remove:pass=>send('DELETE','/api/member',{pass})};
 return null}};
me.then(m=>{role=m.role;pull();setInterval(()=>{if(!document.hidden)pull()},role?5000:45000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)pull()});
 const css={courier:'#manage,a[href="#warehouse"]{display:none!important}',warehouse:'#manage{display:none!important}'}[role];if(css){const s=document.createElement('style');s.textContent=css;document.head.append(s)}
 const go=()=>{const a=document.createElement('a');a.href=role?'/team':'/login';a.textContent=role?'חשבון וצוות':'כניסת צוות';a.style.cssText='display:flex;align-items:center;min-height:44px';document.getElementById('links').append(a);
  if(role==='owner'){const c=document.createElement('a');c.href='/team#club';c.textContent='לקוחות ומתנות';document.getElementById('team').append(c)}
  if(role){const b=a.cloneNode(true);b.style.cssText='';document.querySelector('.sbar a[href="#home"]').after(b)}};
 document.readyState==='loading'?document.addEventListener('DOMContentLoaded',go):go()});
}
