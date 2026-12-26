// The panel behind the avatar: the sites on top, each a window onto the same morning, and the account below.
// The main site and Mission open the same panel in the same corner, in their own materials. A team's site has its own
// accounts, so its panel only leads to the team's front page.
import {escapeUI as esc,usableMachines} from './workbench-ui.js';
import {identityPortalLink,preparePortalReturn} from './team-accounts-ui.js';
import {reducedMotion} from './motion-ui.js';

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

// The sites, each a window onto the same morning: the main site has the whole of it, STARGATE the edge of the planet
// with a launch on its way up, Mission the lit house. STARGATE does not know what a member may open elsewhere, so Mission leads to its line on the main site.
const PLACES=[['portal','J4RV1S 主站','账号和其他服务','/','home'],['amax','STARGATE','算力与任务',null,'orbit'],['mission','Mission','团队协作 · 经主站','/account#mission','house']];
// Links to the main site say where they come from. All but the one to its front page also keep this tab's place when
// followed, so the page there can offer 「返回 STARGATE」.
function leave(node,path){node.href=identityPortalLink(path,{from:true});node.onclick=path==='/'?null:()=>{preparePortalReturn(path);};}
const place=([id,name,use,path,view])=>`<a class="place" data-site="${id}" data-view="${view}" href="#resources"${path?'':' aria-current="page"'}><img src="./places/${view}.webp" alt="" decoding="async" fetchpriority="low" draggable="false"><span class="place-words"><b>${name}</b><small>${use}</small></span>${path?'<svg class="place-go" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h13M11 4.5 16.5 10 11 15.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>':'<em>当前</em>'}</a>`;
// Leaving walks into the picture: its window grows until it is all there is, and the next page takes over from it. The frame
// and the picture in it each keep their own shape on the way, so it starts out as exactly the window that was pressed.
function growth(from,picture){
  const wide=innerWidth,high=innerHeight,ratio=picture.naturalWidth/picture.naturalHeight,hang=(parseFloat(getComputedStyle(picture).objectPosition.split(' ')[1])||50)/100;
  const width=Math.max(wide,high*ratio),first=Math.max(from.width,from.height*ratio)*(picture.getBoundingClientRect().width/from.width)/width,frame=[],view=[];
  for(let step=0;step<=24;step++){
    const early=(step/24)**.7,done=early*early*(3-2*early),w=from.width+(wide-from.width)*done,h=from.height+(high-from.height)*done,size=first+(1-first)*done;
    frame.push({transform:`translate(${from.left*(1-done)}px,${from.top*(1-done)}px) scale(${w/wide},${h/high})`});view.push({transform:`scale(${size*wide/w},${size*high/h})`});
  }
  return {frame,view,style:{width:width+'px',height:width/ratio+'px',left:(wide-width)/2+'px',top:(high-width/ratio)*hang+'px',transformOrigin:`50% ${hang*100}%`}};
}
function walkInto(event){
  const link=event.currentTarget,picture=link.querySelector('img');
  if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey||reducedMotion()||!picture.naturalWidth)return;
  event.preventDefault();
  const {frame,view,style}=growth(link.getBoundingClientRect(),picture),copy=picture.cloneNode(),walk=document.createElement('div'),time={duration:560,fill:'forwards'};walk.className='walk';walk.innerHTML=`<p role="status">正在打开 ${esc(link.querySelector('b').textContent)}…<small>点一下就留在这里</small></p>`;Object.assign(copy.style,style);walk.prepend(copy);document.body.append(walk);
  walk.animate(frame,time);copy.animate(view,time);walk.animate({opacity:[0,1]},{duration:70});
  // A slow answer says so after a moment, and a press (or Esc) stays here after all, with the panel as it was.
  const go=setTimeout(()=>{location.href=link.href;},380),stay=event=>{if(event.type==='keydown'&&event.key!=='Escape')return;event.preventDefault();event.stopPropagation();clearTimeout(go);window.stop();walk.remove();removeEventListener('keydown',stay,true);link.focus();};
  walk.addEventListener('click',stay);addEventListener('keydown',stay,true);
}
globalThis.addEventListener?.('pageshow',()=>{for(const walk of document.querySelectorAll('.walk'))walk.remove();});
// Whose accounts these are, or whose site our administrator is looking after. On a phone the two parts take a line each.
function teamLabel(node,site,operator){
  const text=operator?['正在代管','',site||'团队站']:[(site||'')+'团队站',' · ','独立账号'];
  if(node.dataset.text===text.join(''))return;node.dataset.text=node.title=text.join('');
  node.innerHTML=`<b>${esc(text[0])}</b><span class="brand-dot">${text[1]}</span><i${operator?' class="who"':''}>${esc(text[2])}</i>`;
}
export function installSites({portal=null,team=false,site=null}={}){
  const brand=document.querySelector('#brand'),label=document.querySelector('#brand-site'),places=document.querySelector('#sites'),menu=document.querySelector('#account-menu');
  if(site||team){if(team)teamLabel(label,site,false);else label.textContent=site;label.hidden=false;if(site)brand.setAttribute('aria-label',`STARGATE · ${site} 算力`);}
  if(!portal&&!team)return;
  places.innerHTML=(team?[['team','团队首页','团队自己的入口','/','home']]:PLACES).map(place).join('');places.hidden=false;menu.classList.add('has-places');
  for(const [id,,,path] of team?[['team',,,'/']]:PLACES){
    const link=places.querySelector(`[data-site=${id}]`);
    if(!path){link.addEventListener('click',event=>{event.preventDefault();menu.open=false;menu.querySelector('summary').focus();});continue;}
    if(team)link.href='/';else leave(link,path);
    link.addEventListener('click',walkInto);
  }
}

export function renderPass(store,{portal=null,team=false,site=null}={}){
  const q=selector=>document.querySelector(selector),logged=!!store.principal;
  const user=store.users.find(row=>row.id===store.principal?.userId),name=logged?user?.name||store.principal.username:'未登录';
  const platform=logged&&typeof store.data?.platformHome==='string'?store.data.platformHome:null,home=logged&&!!portal&&!team;
  const role=logged?siteRole(store,{team}):'';
  paintIdent(q('#account-avatar'),logged?store.principal.username:'');paintIdent(q('#pass-avatar'),logged?store.principal.username:'');
  q('#current-account').innerHTML=logged?`<span class="current-account-name"><b>${esc(name)}</b></span><span class="current-account-role">${esc(role)}</span><span class="current-account-user">@${esc(store.principal.username)}</span>`:'尚未登录';
  q('#profile-name').textContent=q('#acct-name').textContent=name;q('#profile-name').title=name;q('#profile-role').textContent=role;
  q('#account-menu-toggle').setAttribute('aria-label',logged?'站点与账号：'+name:'站点与账号');
  const account=q('#edit-profile'),devices=q('#pass-devices'),scope=q('#pass-scope'),leaving=signOutText({team,portal,operator:!!platform,together:store.logoutTogether});
  account.hidden=devices.hidden=!home;
  if(home){leave(account,'/account');leave(devices,'/account#network');}
  // Our administrator inside a team's site: the way back and who is being looked after take the team's own place.
  if(team){
    const back=q('#sites [data-site=team]'),view=platform?'orbit':'home';back.href=platform||'/';
    back.querySelector('b').textContent=platform?'返回 STARGATE':'团队首页';back.querySelector('small').textContent=platform?`正在代管 ${site||'团队站'}`:'团队自己的入口';
    if(back.dataset.view!==view){back.dataset.view=view;back.querySelector('img').src=`./places/${view}.webp`;}
    teamLabel(q('#brand-site'),site,!!platform);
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
    <p class="muted">填一次，STARGATE 和 Mission 都会 @ 你</p>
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
