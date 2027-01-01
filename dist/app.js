import {discloseInfo,escapeUI as esc,usableMachines,ownServers} from './workbench-ui.js';
import {DemoClient} from './client.js';
import {executionUI} from './execution-ui.js';
import {jobsRoom} from './jobs-room.js';
import {terminalUI} from './terminal-ui.js';
import {resourcesUI,monitorSummary} from './resources-ui.js';
import {datasetsUI} from './datasets-ui.js';
import {createCommunityUI,renderChatMentionBadge} from './community-ui.js';
import {createWorkshopUI} from './workshop-ui.js';
import {WORKSHOP_ENABLED} from './workshop-flag.js';
import {mount as mountAISpace} from './themes/aispace.js';
import {createAnnouncementUI} from './announcement-ui.js';
import {createMentionPopup} from './mention-popup-ui.js';
import {operationalMaintenanceUI} from './maintenance-ui.js';
import {transfersUI} from './transfers-ui.js';
import {shellUI} from './shell-ui.js';
import {reducedMotion} from './motion-ui.js';
import {arm} from './flow-ui.js';
import {copyHelp} from './copy-help-ui.js';
import {pageForRoute,hashForPage,jobForRoute,postForRoute,returnRoute} from './navigation.js';
import {createAdminUI,adminHashForRoute,hasAdminSections,onAdminSectionsChange} from './admin-ui.js';
import {adminRoomUI} from './admin-room.js';
import {identityPortalLink,ownAccounts} from './team-accounts-ui.js';
import {toastPosition} from './toast-ui.js';
import {startupFailed} from './startup-ui.js';
import {renderPass,installSites,installDingTalkSettings} from './pass-menu-ui.js';
// Nothing can be shown without the first reading: the opening says what went wrong and tries again when asked.
async function openStore(){for(;;)try{return await DemoClient.create();}catch(error){await startupFailed(error);}}
const store=await openStore(),$=s=>document.querySelector(s);
const renderDingSettings=installDingTalkSettings(store);
// The workshop's place in the top bar and phone bar goes before the shell measures the bar.
if(!WORKSHOP_ENABLED)$('#room-nav [data-nav=workshop]')?.remove();
// The portal only exists with central identity, and never for a team's own site.
const identityPortal=identityPortalLink('/'),siteName=typeof globalThis.GPUQ_SITE?.name==='string'?globalThis.GPUQ_SITE.name:null;
const aispace=mountAISpace({store});
const MACHINES=[];
async function loadInventory(){
  if(!store.principal)return;
  const visible=store.data?.machines||[];
  MACHINES.splice(0,MACHINES.length,...visible);
}
await loadInventory();
let page=pageForRoute(location.hash)==='admin'?'admin':'resources',pendingRoute=pageForRoute(location.hash)==='admin'?location.hash:pageForRoute(location.hash),toastTimer,refreshing=false,lost='';
const shell=shellUI(store,{navigate:choosePage,getPage:()=>page,toast});
const adminConsole=createAdminUI(store,{navigate:choosePage,getPage:()=>page,toast});
const renderExecution=executionUI(store,()=>render(true),toast);
const renderDatasets=datasetsUI(store,toast);
const renderCommunity=createCommunityUI(store,toast);
// With the workshop switched off nothing installed from it is applied: no theme, widget or full-site interface.
const workshop=WORKSHOP_ENABLED?createWorkshopUI(store,{navigate:choosePage,toast,openProject:detail=>renderExecution.openProject(detail)}):null;
const renderAnnouncements=createAnnouncementUI(store,{toast});
const renderMentionPopup=createMentionPopup(store,{openChat:place=>{choosePage('community');renderCommunity.showChat(place);},chatOpen:()=>page==='community'&&renderCommunity.chatOpen()});
const renderOperationalMaintenance=operationalMaintenanceUI(store);
const renderTransfers=transfersUI(store,toast);
const renderResourceView=resourcesUI(store,{machines:MACHINES,getPage:()=>page,navigate:choosePage});
const renderJobsRoom=jobsRoom(store,{toast,machines:MACHINES,getPage:()=>page});
terminalUI(store,toast);
const isAdmin=()=>store.principal?.role==='admin';
const own=()=>store.users.find(u=>u.id===store.principal?.userId);
store.onAuthChange(()=>{MACHINES.length=0;});
const placeToast=toastPosition($('#toast'));
const ascent='<span class="toast-ascent" aria-hidden="true"><svg viewBox="0 0 34 18" fill="none" stroke="currentColor"><path d="M1 16.5h8C14 16.5 17 3 33 2.5"/></svg><i></i></span>';
function toast(message,{launch=false}={}){clearTimeout(toastTimer);const target=$('#toast'),shown=target.classList.contains('visible');target.innerHTML=(launch?ascent:'')+'<span></span>';target.lastChild.textContent=message;target.classList.toggle('launch',launch);target.classList.add('visible');placeToast();if(!shown&&!reducedMotion())target.animate([{opacity:0,transform:'translateY(20px)'},{opacity:1,transform:'none'}],{duration:320,easing:'cubic-bezier(.16,1,.3,1)'});toastTimer=setTimeout(()=>target.classList.remove('visible'),3500);}
// When the sign-in runs out while someone is typing (a form field or text box, not search or the terminal), the page stays put: a bar offers signing in
// in a new tab, and this tab carries on once the session is back. Nothing typed is thrown away.
const typed=new Set(),expiredBar=$('#session-expired');
document.addEventListener('input',event=>{const el=event.target;if(event.isTrusted&&el.matches?.('textarea:not(.xterm-helper-textarea),form input:not([type=search],[type=hidden],[type=password],[type=checkbox],[type=radio],[type=file],[type=range])'))typed.add(el);},true);
function hasDraft(){for(const el of typed)if(!el.isConnected||!el.value.trim()||!(el.checkVisibility?el.checkVisibility({visibilityProperty:true}):el.getClientRects().length))typed.delete(el);return typed.size>0;}
function sessionExpired(){const next=returnRoute(location.hash);expiredBar.querySelector('a').href='/auth/login'+(next?'?next='+encodeURIComponent(next):'');expiredBar.hidden=false;}
function report(error){if(error.status===401&&hasDraft()){sessionExpired();return;}toast(error.message);if(error.status===401){store.principal=null;store.data=null;MACHINES.length=0;render();openLogin();}}
// A site with a display name shows it under the wordmark, so nobody acts on the wrong site.
const sites={portal:identityPortal,team:ownAccounts(),site:siteName};installSites(sites);
// Signing in again comes back to this page.
function openLogin(){const next=returnRoute(location.hash);location.replace('/auth/login'+(next?'?next='+encodeURIComponent(next):''));}
// Open the linked post or task after the target page is ready.
let pendingJob=jobForRoute(location.hash),pendingPost=postForRoute(location.hash);
function openPendingDetail(){
  if(pendingPost&&page==='community'&&store.principal){
    renderCommunity.openPost(pendingPost);pendingPost=null;
  }
  if(!pendingJob||page!=='jobs'||!store.principal)return;const id=pendingJob;pendingJob=null;document.dispatchEvent(new CustomEvent('sg-open-job',{detail:{id}}));}
function choosePage(route){const next=pageForRoute(route);if(!next)return;pendingPost=postForRoute(route);const job=jobForRoute(route);if(job)pendingJob=job;const hash=next==='admin'?adminHashForRoute(route):hashForPage(next);if(next===page){if(!store.principal)pendingRoute=hash;history.replaceState(null,'',hash);if(next==='admin')adminConsole.update();openPendingDetail();return;}if(!store.principal)pendingRoute=hash;shell.route(next,()=>{page=next;history.replaceState(null,'',hash);render();openPendingDetail();});}
function defaultPage(){const route=pendingRoute||'resources';page=pageForRoute(route)||'resources';pendingRoute=null;history.replaceState(null,'',page==='admin'?adminHashForRoute(route):hashForPage(page));}
function render(preserve=false){
  arm();
  const logged=!!store.principal,admin=isAdmin(),u=own();
  if(logged)for(const node of document.querySelectorAll('[data-public-maintenance]')){node.textContent=store.data?.operationalMaintenance?.global?.reason||'';node.hidden=!node.textContent;}
  document.body.classList.toggle('not-admin',!admin);
  for(const el of document.querySelectorAll('[data-admin-only]'))el.hidden=!admin||el.hasAttribute('data-admin-entry')&&!hasAdminSections();
  for(const el of document.querySelectorAll('[data-page]'))el.hidden=el.dataset.page!==page;
  for(const el of document.querySelectorAll('[data-nav]')){el.classList.toggle('active',el.dataset.nav===page);el.setAttribute('aria-current',el.dataset.nav===page?'page':'false');}
  renderDingSettings();renderPass(store,sites);renderSiteLinks(logged);$('#refresh-state').disabled=!logged;
  const titles={me:['我的额度',''],transfers:['数据',''],work:['项目',''],jobs:['任务',''],resources:['算力',''],datasets:['数据',''],community:['协作',''],workshop:['创意工坊',''],admin:[siteName?siteName+' · 管理台':'管理台','']};
  const concisePage=['community','workshop','admin'].includes(page);
  const eyebrows={resources:ownServers(MACHINES).length+' 台服务器',work:'容器工作区 · /workspace',jobs:$('#jobs-room')?.dataset.eyebrow||'',datasets:'/workspace · /datasets',transfers:'/workspace · /datasets',community:'帖子 · 聊天 · 公告',admin:'仅管理员可见'};
  let eyebrow=$('#page-eyebrow');if(!eyebrow){eyebrow=document.createElement('div');eyebrow.id='page-eyebrow';eyebrow.className='page-eyebrow';$('#page-title').before(eyebrow);}
  eyebrow.textContent=logged?eyebrows[page]||'':'';eyebrow.hidden=!eyebrow.textContent;
  $('#page-title').textContent=titles[page][0];$('#page-description').textContent=concisePage?'':titles[page][1];$('#page-description').hidden=concisePage||!titles[page][1];$('.help-links').hidden=concisePage;$('#breadcrumb').textContent=titles[page][0];
  if(!concisePage&&titles[page][1])discloseInfo($('#page-description'),'页面说明');
  const descriptionInfo=$('#page-description').closest('.ui-info');if(descriptionInfo)descriptionInfo.hidden=concisePage||!titles[page][1];
  const firstUseNote=$('.help-links>span:last-child');
  if(firstUseNote&&!firstUseNote.classList.contains('copy-help')){
    const template=document.createElement('template');template.innerHTML=copyHelp('首次使用说明',firstUseNote.textContent,'/guide/start');firstUseNote.replaceWith(template.content);
  }
  const note=!logged?'请登录。':!store.production?'本地演示：不会连接真实服务器或启动训练。':!u?.total&&page!=='community'?'暂无用卡额度，等待授权。':'';
  const monitorNotice=logged&&store.production&&store.data?.gpuq?.stale&&page!=='resources'?'显卡监控待更新':'';
  if(concisePage){
    const mode=!logged?'请登录':!store.production?'演示':note?'额度 0':'';
    $('#mode-note').innerHTML=[mode?`<span>${mode}</span>${copyHelp('当前状态',!logged?'登录后才能查看服务器和提交训练。':!store.production?'演示不会连接真实服务器或启动训练。':'获得管理员授权后才能提交训练，仍可查看资源和参与协作。','/guide/start')}`:'',monitorNotice?`<span>监控未更新</span>${copyHelp('监控未更新','显卡占用暂时未知。任务停止、额度释放以平台确认的结果为准。','/guide/troubleshooting')}`:''].filter(Boolean).join(' · ');
  }else $('#mode-note').textContent=[note,monitorNotice].filter(Boolean).join(' ');
  $('.demo-note').hidden=!note&&!monitorNotice;
  renderOperationalMaintenance();
  renderTransfers(page==='transfers');renderResources();renderExecution();renderJobsRoom();renderDatasets();renderCommunity(page==='community');renderChatMentionBadge(store);renderAnnouncements();renderMentionPopup();
  workshop?.render(page==='workshop');
  $('#open-submit').hidden=true;
  shell.update();
  adminConsole.update();
}
// Our administrators enter every team's site from here; inside one the top bar leads back.
function renderSiteLinks(logged){
  const link=(href,text)=>Object.assign(document.createElement('a'),{href,textContent:text,className:'button quiet'});
  const box=$('#site-links'),teams=logged?store.data?.teamSites||[]:[];
  // Rebuild only when the links change, so the polling refresh keeps keyboard focus in the menu.
  const key=JSON.stringify(teams);if(box.dataset.key===key)return;box.dataset.key=key;
  box.replaceChildren(...teams.map(site=>link(site.url,'进入团队 · '+site.name)));
  box.hidden=!box.childElementCount;
}
function renderResources(){
  $('#resource-summary').textContent=(store.data?.machines?.length||0)+' 台服务器';
  $('#monitor-status').textContent=monitorSummary(store.data?.gpuq,store.production);
  $('#monitor-status').title=store.data?.gpuq?.checkedAt||'';
  renderResourceView();
}
// The same failure is said once; the mark in the top bar stays until a refresh gets through.
async function refresh({asked=false}={}){if(refreshing||!store.principal)return;refreshing=true;const who=store.principal.userId;shell.syncStatus('syncing');try{await store.refresh();if(!expiredBar.hidden){if(store.principal?.userId!==who){location.reload();return;}expiredBar.hidden=true;lost='';toast('已重新登录，可以继续了');}render(true);shell.syncStatus('ready',Date.now());if(lost){lost='';if(!asked)toast('已重新连上');}return true;}catch(e){shell.syncStatus('failed');const said=lost===e.message&&!asked;lost=e.message;if(!said||e.status===401)report(e);}finally{refreshing=false;}}
document.addEventListener('click',async event=>{
  const b=event.target.closest('button,a[data-nav]');if(!b||b.disabled)return;
  if(b.dataset.nav){event.preventDefault();choosePage(b.dataset.nav);return;}
  if(b.dataset.close){$('#'+b.dataset.close).close();return;}
  if(b.dataset.useMachine){
    const id=b.dataset.useMachine;if(!usableMachines(store).some(machine=>machine.id===id)){toast('未获此服务器授权，请刷新核对。');return;}
    choosePage('work');if(page!=='work')return;
    const target=$('[name=workspace-machine]');if(target){target.value=id;target.dispatchEvent(new Event('change',{bubbles:true}));}return;
  }
  const action=b.dataset.action||b.id;
  try{switch(action){
    case 'refresh-state':if(await refresh({asked:true}))toast('已更新');break;
    case 'switch-account':{
      const was=!!store.principal,home=typeof store.data?.platformHome==='string'?store.data.platformHome:null;
      b.disabled=true;
      try{
        const result=was?await store.logout():null;
        pendingRoute=null;
        location.assign(home||(was&&identityPortal?result?.endSession||'/signed-out.html':'/auth/login'));
      }catch(error){
        b.disabled=false;
        if(!identityPortal||!store.principal||error.code==='STALE_SESSION')throw error;
        await loadInventory();render(true);toast('暂时无法退出，请稍后再试');
      }
      break;
    }
  }}catch(e){report(e);}
});
for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.close();}});
adminRoomUI(store,{machines:MACHINES,refresh:()=>render(true)});
if(store.principal)defaultPage();render();openPendingDetail();if(store.principal)shell.syncStatus('ready',Date.now());else openLogin();
onAdminSectionsChange(()=>render(true));
const poll=setInterval(()=>{if(!document.hidden)refresh();},15000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
addEventListener('online',()=>{if(lost)refresh();});
document.addEventListener('gpuq-open-project',async event=>{const detail=event.detail||{};if(detail.userId!==store.principal?.userId||detail.authGeneration!==store.authGeneration)return;try{const native=workshop?.openNativeProject(detail);if(native){await native;return;}await choosePage('work');await renderExecution.openProject(detail);}catch(error){toast(error.message);}});
addEventListener('hashchange',()=>choosePage(location.hash));
// Back from signing in on another tab: check right away instead of waiting for the next poll.
addEventListener('focus',()=>{if(!expiredBar.hidden)refresh();});
$('[data-expired-here]').addEventListener('click',()=>{typed.clear();report(Object.assign(Error('请重新登录。'),{status:401}));});
addEventListener('pagehide',()=>clearInterval(poll),{once:true});
