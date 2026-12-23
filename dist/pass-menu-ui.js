// The top bar's site unit (the way home, and across to the other sites) and the account ("pass") menu.
// The portal and Mission draw both from the same rules: one order of sites, one order of rows, the same
// little openings; each site keeps its own look. A team's site has its own accounts, so it shows neither.
import {escapeUI as esc,usableMachines} from './workbench-ui.js';
import {identityPortalLink,preparePortalReturn} from './team-accounts-ui.js';

// The portal draws the same 7×7 mark from the username (FNV-1a), so a person
// looks alike on every site and two people with the same surname do not.
export function identCells(seed){
  let h=2166136261;for(let i=0;i<seed.length;i++){h^=seed.charCodeAt(i);h=Math.imul(h,16777619)>>>0;}
  const cells=[];for(let r=0;r<7;r++)for(let c=0;c<7;c++)cells.push((h>>>((r*4+(c<4?c:6-c))%31))&1);
  return cells;
}
function paintIdent(node,seed){
  if(!node||node.dataset.seed===seed)return;node.dataset.seed=seed;
  node.replaceChildren(...(seed?identCells(seed):[]).map(on=>Object.assign(document.createElement('span'),{className:on?'id-cell on':'id-cell'})));
}

// What this account is on this site; ours also says how many servers are open.
export function siteRole(store,{team=false}={}){
  if(store.principal?.role==='admin')return '管理员';
  if(team)return '成员';
  const opened=usableMachines(store).length;
  return '成员 · '+(opened?`已开通 ${opened} 台`:'未开通服务器');
}

// Only an associated browser login can sign out on all three sites.
export function signOutText({team=false,portal=null,operator=false,together=false}={}){
  if(operator)return {label:'结束代管并返回',scope:'只结束代管，STARGATE 仍然登录着。'};
  if(team)return {label:'退出团队站',scope:'只退出当前团队站。'};
  if(portal&&together===true)return {label:'退出登录',scope:'主站、STARGATE 和 Mission 会一起退出。其他设备、命令行和正在跑的任务不受影响。'};
  return {label:'退出 STARGATE',scope:portal?'只退出 STARGATE，其他网站已有的登录不受影响。':'只退出这个网站。'};
}

// The five sites in one order everywhere. STARGATE does not know what a member may open elsewhere, so the
// other rows lead to that service's line on the portal, which says.
const SITES=[['portal','J4RV1S 主站','账号与入口','/'],['amax','STARGATE','算力与任务',null],['mission','Mission','团队协作','/account#mission'],['media','Emby','影音','/account#media'],['network','Tail','设备接入','/account#network']];
// Links to the main site. All but its front page say where they come from and, when followed, keep this tab's place,
// so the page there can offer 「返回 STARGATE」.
function leave(node,path){const front=path==='/';node.href=identityPortalLink(path,{from:!front});node.onclick=front?null:()=>{preparePortalReturn(path);};}
const chevron='<svg class="chev" viewBox="0 0 10 6" aria-hidden="true"><path d="m1 1 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
// Whose accounts these are, or whose site our administrator is looking after. On a phone the two parts take a line each.
function teamLabel(node,site,operator){
  const text=operator?['正在代管','',site||'团队站']:[(site||'')+'团队站',' · ','独立账号'];
  if(node.dataset.text===text.join(''))return;node.dataset.text=node.title=text.join('');
  node.innerHTML=`<b>${esc(text[0])}</b><span class="brand-dot">${text[1]}</span><i${operator?' class="who"':''}>${esc(text[2])}</i>`;
}
export function installSites({portal=null,team=false,site=null}={}){
  const nav=document.querySelector('#sites'),brand=nav.querySelector('.brand'),name=nav.querySelector('.brand-name'),label=nav.querySelector('#brand-site');
  if(site||team){if(team)teamLabel(label,site,false);else label.textContent=site;label.hidden=false;if(site)brand.setAttribute('aria-label',`STARGATE · ${site} 算力`);}
  if(!portal&&!team)return;
  const back=Object.assign(document.createElement('a'),{className:'sites-home',id:'sites-home',href:'/',textContent:team?'回团队首页':'回主站'});
  nav.prepend(back);nav.classList.add('joined');if(team)return;
  leave(back,'/');
  const menu=document.createElement('details');menu.className='site-menu';menu.id='site-menu';
  menu.innerHTML=`<summary aria-label="站点切换，当前为 STARGATE${site?' · '+esc(site):''}">${chevron}</summary><div class="site-panel">${SITES.map(([id,title,use,path])=>
    `<a href="#resources" data-site="${id}"${path?'':' aria-current="page"'}><span class="ap ap-${id}" aria-hidden="true"></span><span>${title}<small>${use}</small></span><em>${path?path==='/'?'':'在主站查看':'当前'}</em></a>`).join('')}</div>`;
  menu.querySelector('summary').prepend(name);nav.append(menu);
  for(const [id,,,path] of SITES){
    const row=menu.querySelector(`[data-site=${id}]`);
    if(path)leave(row,path);
    else row.addEventListener('click',event=>{event.preventDefault();menu.open=false;menu.querySelector('summary').focus();});
  }
}

export function renderPass(store,{portal=null,team=false,site=null}={}){
  const q=selector=>document.querySelector(selector),logged=!!store.principal;
  const user=store.users.find(row=>row.id===store.principal?.userId),name=logged?user?.name||store.principal.username:'未登录';
  const platform=logged&&typeof store.data?.platformHome==='string'?store.data.platformHome:null,home=logged&&!!portal&&!team;
  const role=logged?siteRole(store,{team}):'';
  paintIdent(q('#account-avatar'),logged?store.principal.username:'');paintIdent(q('#pass-avatar'),logged?store.principal.username:'');
  q('#current-account').innerHTML=logged?`<span class="current-account-name"><b>${esc(name)}</b><i>${esc(site||'STARGATE')}</i></span><span class="current-account-role">${esc(role)}</span><span class="current-account-user">@${esc(store.principal.username)}</span>`:'尚未登录';
  q('#profile-name').textContent=q('#acct-name').textContent=name;q('#profile-name').title=name;q('#profile-role').textContent=role;
  q('#account-menu-toggle').setAttribute('aria-label',logged?'账号菜单：'+name:'账号菜单');
  const account=q('#edit-profile'),devices=q('#pass-devices'),scope=q('#pass-scope'),leaving=signOutText({team,portal,operator:!!platform,together:store.logoutTogether});
  account.hidden=devices.hidden=q('#pass-local').hidden=!home;
  if(home){leave(account,'/account');leave(devices,'/account#network');}
  // Our administrator inside a team's site: the way back and who is being looked after take the team's own place.
  if(team){
    const back=q('#sites-home'),label=q('#brand-site');
    back.textContent=platform?'返回 STARGATE':'回团队首页';back.href=platform||'/';
    teamLabel(label,site,!!platform);
  }
  q('#switch-label').textContent=logged?leaving.label:'登录';
  scope.textContent=logged?leaving.scope:'';scope.hidden=!logged;
}

export function installDingTalkSettings(store){
  const open=document.createElement('button');
  open.type='button';open.id='ding-settings';open.className='button quiet pass-row';
  open.textContent='钉钉群通知设置';open.hidden=true;
  document.querySelector('#pass-guide').after(open);
  const dialog=document.createElement('dialog');
  dialog.className='modal ding-contact';dialog.setAttribute('aria-labelledby','ding-contact-title');
  dialog.innerHTML=`<form autocomplete="off">
    <div class="modal-head"><h2 id="ding-contact-title">钉钉群通知</h2><button class="button quiet" type="button" data-close>关闭</button></div>
    <p class="muted">仅在你勾选群通知的任务结束时，用手机号在群里 @ 你。</p>
    <label class="field">钉钉绑定的手机号<input type="tel" name="mobile" inputmode="tel" autocomplete="off" required></label>
    <p role="status"></p>
    <div class="modal-actions">
      <button type="button" class="button quiet" data-export>导出我的号码</button>
      <button type="button" class="button quiet" data-delete>关闭并删除</button>
      <button type="submit" class="button primary">保存并开启 @</button>
    </div></form>`;
  document.body.append(dialog);
  const q=selector=>dialog.querySelector(selector),phone=q('input'),note=q('[role=status]');
  let version=0,settings;
  function clear(){version++;settings=null;phone.value='';note.textContent='';}
  function show(result){
    settings=result;
    phone.disabled=q('[type=submit]').disabled=!result.available;
    q('[data-delete]').disabled=q('[data-export]').disabled=!result.masked;
    note.textContent=(result.masked?'已保存 '+result.masked:'未开启 @。')+(result.available?'':' 本站尚未开启任务群通知。');
  }
  dialog.addEventListener('close',()=>{clear();document.querySelector('#account-menu-toggle').focus();});
  store.onAuthChange?.(()=>{clear();dialog.close();});
  async function request(action){
    const current=++version,owner=store.principal?.userId;
    const args=action==='set'?{mobile:phone.value.trim()}:{};
    function currentUser(){return current===version&&dialog.open&&store.principal?.userId===owner;}
    phone.value='';note.textContent='正在处理…';
    for(const field of dialog.querySelectorAll('input,button:not([data-close])'))field.disabled=true;
    try{
      const result=await store.call('notifications.dingtalk.'+action,args);
      if(!currentUser())return;
      if(action==='export'){
        show(result.mobile?settings:{...settings,masked:null});
        if(!result.mobile)return;
        const a=document.createElement('a');
        a.href=URL.createObjectURL(new Blob([result.mobile+'\n'],{type:'text/plain'}));
        a.download='dingtalk-mobile.txt';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
        note.textContent='已请求下载，请妥善保管导出文件。';
        return;
      }
      show(result);
    }catch(error){
      if(currentUser()){
        if(action==='set'&&error.status===400){
          show(settings);note.textContent='请填写 6 至 15 位数字，开头可以加 +。';phone.focus();return;
        }
        note.textContent='设置结果未知，请关闭后重新查看。';
        q('[data-delete]').disabled=false;
      }
    }
  }
  open.addEventListener('click',()=>{
    document.querySelector('#account-menu').open=false;
    dialog.showModal();void request('get');
  });
  q('[data-close]').onclick=()=>dialog.close();
  q('[data-delete]').onclick=()=>request('delete');
  q('[data-export]').onclick=()=>request('export');
  q('form').onsubmit=event=>{event.preventDefault();void request('set');};
  return ()=>{open.hidden=!store.principal||!!store.data?.platformHome||store.data?.demo===true;};
}
