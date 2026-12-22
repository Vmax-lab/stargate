// After signing out of this site only: say what ended, what did not, and the ways back.
// Chinese font rules: see startup-ui.js.
for(const sheet of document.querySelectorAll('link[data-chinese-fonts]'))sheet.media='all';
const portal=globalThis.GPUQ_CENTRAL_IDENTITY?.portal||null,team=globalThis.GPUQ_OWN_ACCOUNTS===true;
const site=typeof globalThis.GPUQ_SITE?.name==='string'?globalThis.GPUQ_SITE.name:null,$=selector=>document.querySelector(selector);
// A team's page names the team; our own site keeps 「已退出 STARGATE」 and shows its name above it.
if(site&&team){$('#so-title').textContent='已退出 '+site;document.title=`已退出 · ${site} · STARGATE`;}
else if(site){$('#so-site').textContent=site;$('#so-site').hidden=false;}
$('#so-scope').textContent=portal&&!team?'只退出了 STARGATE。J4RV1S 门户和 mission 在这个浏览器里的登录不受影响。':'只退出了这个网站。';
if(portal&&!team){
  $('#so-switch').hidden=false;
  // ?left=amax lets the portal say once that only STARGATE was signed out (the portal ignores it if it does not know it).
  const home=$('#so-portal');home.href=new URL('/?left=amax',portal).href;home.hidden=false;
  $('#so-account').href=new URL('/account',portal).href;$('#so-all').hidden=false;
}
