{
const $=i=>document.getElementById(i),R={owner:'מנהל',warehouse:'מחסן ומחירים',courier:'שליח'},GO={owner:['/','לאתר ולניהול'],warehouse:['/#warehouse','לדף המחסן והמחירים'],courier:['/#courier','לדף השליח']};
const call=async(m,u,b)=>{const r=await fetch(u,{method:m,headers:{'X-Kastil':'1','Content-Type':'application/json'},body:b&&JSON.stringify(b)}).catch(()=>null);const d=await r?.json().catch(()=>({}));if(!r?.ok)throw Error(d?.message&&/[א-ת]/.test(d.message)?d.message:'הפעולה לא הצליחה. נסו שוב.');return d};
const act=(f,ok)=>async e=>{e.preventDefault();$('msg').textContent='';try{await f();if(ok)$('msg').textContent=ok}catch(x){$('msg').textContent=x.message}};
async function list(){const{users}=await call('GET','/api/users');$('list').replaceChildren(...users.map(u=>{const l=document.createElement('li'),s=document.createElement('span'),b=document.createElement('button');s.textContent=u.name+', '+R[u.role];b.textContent='הסרה';b.className='soft';let sure=false;b.onclick=act(async()=>{if(!sure){sure=true;b.textContent='ללחוץ שוב להסרה';return}await call('DELETE','/api/users',{name:u.name});await list()});l.append(s,b);return l}))}
async function show(){const m=await call('GET','/api/me');$('login').hidden=!!m.role;$('in').hidden=!m.role;$('codebox').hidden=!m.setup;$('title').textContent=m.setup?'הקמת החנות':m.role?'חשבון וצוות':'כניסת צוות';$('pass').autocomplete=m.setup?'new-password':'current-password';
 if(m.role){$('hello').textContent='שלום '+m.name+', '+R[m.role];[$('work').href,$('work').textContent]=GO[m.role];$('staff').hidden=m.role!=='owner';if(m.role==='owner')await list()}}
$('login').addEventListener('submit',act(async()=>{const{role}=await call('POST','/api/login',{name:$('name').value,pass:$('pass').value,code:$('code').value});$('pass').value='';if(role==='owner')await show();else location.href=GO[role][0]}));
$('add').addEventListener('submit',act(async()=>{await call('POST','/api/users',{name:$('uname').value,role:$('role').value,pass:$('upass').value});$('add').reset();await list()},'העובד נוסף.'));
$('change').addEventListener('submit',act(async()=>{await call('POST','/api/password',{old:$('old').value,pass:$('new').value});$('change').reset()},'הסיסמה הוחלפה.'));
$('logout').addEventListener('click',act(async()=>{await call('POST','/api/logout',{});await show()}));
show().catch(x=>$('msg').textContent=x.message);
}
