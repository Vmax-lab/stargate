// The account ("pass") menu: who is signed in, on which site, the way back to
// the portal and what signing out of this site leaves signed in. The portal
// and mission use the same order, so one person finds the same menu everywhere.
import {escapeUI as esc,usableMachines} from './workbench-ui.js';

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

// What this account is here: a team site names the team; ours says how many servers are open.
export function siteRole(store,{site=null,team=false}={}){
  const admin=store.principal?.role==='admin',label=site||'STARGATE';
  if(team&&site)return `${site} · ${admin?'管理员':'成员'}`;
  if(admin)return label+' · 管理员';
  const opened=usableMachines(store).length;
  return label+' · 成员 · '+(opened?`已开通 ${opened} 台`:'未开通服务器');
}

// Signing out here ends this site's session only; the line under the button says so.
export function signOutScope({portal=null,team=false,site=null,operator=false}={}){
  if(operator)return '退出后回到主站。';
  if(team)return site?`只退出${site}。`:'只退出这个团队站。';
  return portal?'只退出 STARGATE，J4RV1S 门户和 mission 的登录不受影响。':'只退出这个网站。';
}

export function renderPass(store,{portal=null,team=false,site=null}={}){
  const q=selector=>document.querySelector(selector),logged=!!store.principal;
  const user=store.users.find(row=>row.id===store.principal?.userId),name=logged?user?.name||store.principal.username:'未登录';
  const role=logged?siteRole(store,{site,team}):'',operator=logged&&typeof store.data?.platformHome==='string',home=logged&&!!portal&&!team;
  paintIdent(q('#account-avatar'),logged?store.principal.username:'');paintIdent(q('#pass-avatar'),logged?store.principal.username:'');
  q('#current-account').innerHTML=logged?`<span class="current-account-name">${esc(name)}</span><span class="current-account-user">@${esc(store.principal.username)}</span><span class="current-account-role">${esc(role)}</span>`:'尚未登录';
  q('#profile-name').textContent=name;q('#profile-name').title=name;q('#profile-role').textContent=role;
  q('#account-menu-toggle').setAttribute('aria-label',logged?'账号菜单：'+name:'账号菜单');
  const back=q('#pass-portal'),account=q('#edit-profile'),all=q('#pass-logout-all'),scope=q('#pass-scope');
  back.hidden=account.hidden=all.hidden=!home;
  if(home){back.href=new URL('/',portal).href;all.href=new URL('/account',portal).href;}
  q('#switch-account').textContent=logged?team?'退出':'退出 STARGATE':'登录';
  scope.textContent=logged?signOutScope({portal,team,site,operator}):'';scope.hidden=!logged;
}
