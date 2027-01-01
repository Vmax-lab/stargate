// Sign-in page of a portal that keeps its own accounts.
import {returnLocation} from './navigation.js';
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
  const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}).catch(()=>{throw Error('连不上服务器，请检查网络后重试。');});
  const reply=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(reply.error||'服务暂时不可用，请稍后重试。');
}
form.addEventListener('submit',async event=>{
  event.preventDefault();submit.disabled=true;problem.hidden=true;
  const {username,password,name,invite}=Object.fromEntries(new FormData(form));
  try{
    if(registering){await post('register',{username,password,name,invite});toggle.click();}
    await post('login',{username,password,client:'browser'});
    // Back to the page that sent us here; only an in-app hash or a known guide chapter is kept.
    try{sessionStorage.setItem('gpuq-signed-in','1');}catch{}
    const next=new URLSearchParams(location.search).get('next');
    const anchor=typeof next==='string'&&next.startsWith('/guide')&&!next.includes('#')&&/^#[a-z][a-z0-9-]{0,63}$/.test(location.hash)?location.hash:'';
    location.replace(returnLocation((next||'')+anchor));
  }catch(error){problem.textContent=error.message;problem.hidden=false;submit.disabled=false;}
});
