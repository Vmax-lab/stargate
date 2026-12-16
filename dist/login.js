// Sign-in page of a portal that keeps its own accounts.
// A site with a display name (a team's, or ours from site.json) says so before anyone signs in.
const site=typeof globalThis.GPUQ_SITE?.name==='string'?globalThis.GPUQ_SITE.name:null;
if(site){const label=document.querySelector('#site');label.textContent=site;label.hidden=false;document.title=`登录 · ${site} · STARGATE`;}
const form=document.querySelector('#login'),toggle=document.querySelector('#switch'),submit=form.querySelector('button'),problem=form.querySelector('[role=alert]');
const extra=[...form.querySelectorAll('[data-register]')];let registering=false;
toggle.addEventListener('click',()=>{
  registering=!registering;problem.hidden=true;
  for(const label of extra){label.hidden=!registering;label.querySelector('input').required=registering;}
  form.password.autocomplete=registering?'new-password':'current-password';
  submit.textContent=registering?'注册并登录':'登录';toggle.textContent=registering?'已有账号，去登录':'用邀请码注册';
});
async function post(path,data){
  const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const reply=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(reply.error||'服务暂时不可用，请稍后重试。');
}
form.addEventListener('submit',async event=>{
  event.preventDefault();submit.disabled=true;problem.hidden=true;
  const {username,password,name,invite}=Object.fromEntries(new FormData(form));
  try{
    if(registering){await post('register',{username,password,name,invite});toggle.click();}
    await post('login',{username,password,client:'browser'});
    // Back to the page that sent us here; only an in-app hash is kept, so it never leaves this site.
    const next=new URLSearchParams(location.search).get('next');
    location.replace('/'+(/^#[a-z][a-z0-9/_-]{0,127}$/i.test(next||'')?next:''));
  }catch(error){problem.textContent=error.message;problem.hidden=false;submit.disabled=false;}
});
