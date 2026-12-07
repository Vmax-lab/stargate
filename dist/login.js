// Sign-in page of a portal that keeps its own accounts. It sits at <site>/auth/login,
// and a team site may live under a path, so every address here is relative.
const form=document.querySelector('#login'),toggle=document.querySelector('#switch'),submit=form.querySelector('button'),problem=form.querySelector('[role=alert]');
const extra=[...form.querySelectorAll('[data-register]')];let registering=false;
// A team under a path of the host: the bare host is the entrance to the other teams.
const other=document.querySelector('#other-team');
if(location.pathname!=='/auth/login'){other.href=new URL('/?switch',location.origin).href;other.hidden=false;}
toggle.addEventListener('click',()=>{
  registering=!registering;problem.hidden=true;
  for(const label of extra){label.hidden=!registering;label.querySelector('input').required=registering;}
  form.password.autocomplete=registering?'new-password':'current-password';
  submit.textContent=registering?'注册并登录':'登录';toggle.textContent=registering?'已有账号，去登录':'用邀请码注册';
});
async function post(path,data){
  const response=await fetch('../api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const reply=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(reply.error||'服务暂时不可用，请稍后重试。');
}
form.addEventListener('submit',async event=>{
  event.preventDefault();submit.disabled=true;problem.hidden=true;
  const {username,password,name,invite}=Object.fromEntries(new FormData(form));
  try{
    if(registering){await post('register',{username,password,name,invite});toggle.click();}
    await post('login',{username,password,client:'browser'});
    location.replace('../');
  }catch(error){problem.textContent=error.message;problem.hidden=false;submit.disabled=false;}
});
