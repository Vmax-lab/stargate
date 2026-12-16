// After signing out of this site only: say what ended, what did not, and the ways back.
const portal=globalThis.GPUQ_CENTRAL_IDENTITY?.portal||null,team=globalThis.GPUQ_OWN_ACCOUNTS===true;
const site=typeof globalThis.GPUQ_SITE?.name==='string'?globalThis.GPUQ_SITE.name:null,$=selector=>document.querySelector(selector);
if(site){$('#so-title').textContent='已退出 '+site;document.title=`已退出 · ${site} · STARGATE`;}
$('#so-scope').textContent=portal&&!team?'只退出了 STARGATE。J4RV1S 门户和 mission 在这个浏览器里的登录不受影响。':'只退出了这个网站。';
if(portal&&!team){
  $('#so-switch').hidden=false;
  const home=$('#so-portal');home.href=new URL('/',portal).href;home.hidden=false;
  $('#so-account').href=new URL('/account',portal).href;$('#so-all').hidden=false;
}
