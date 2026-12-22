// Member accounts of a portal that keeps its own instead of using the unified one.
import {confirmSheet} from './sheet-ui.js';
import {rememberResumeTarget} from './navigation.js';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const ownAccounts=()=>globalThis.GPUQ_OWN_ACCOUNTS===true;
export function identityPortalLink(path,{from=false}={}){
  const portal=globalThis.GPUQ_CENTRAL_IDENTITY?.portal;
  if(ownAccounts()||!portal)return null;
  const url=new URL(path,portal);
  if(from)url.searchParams.set('from','amax');
  return url.href;
}
// Record this tab's current location before leaving for the main portal, and tag from=amax
// so the portal's "返回 STARGATE" link brings this tab back through /resume.
export function preparePortalReturn(path,{current,storage}={}){
  const href=identityPortalLink(path,{from:true});
  if(!href)return null;
  const here=current??(globalThis.location?globalThis.location.pathname+globalThis.location.hash:'/#resources');
  rememberResumeTarget(here,{storage,team:ownAccounts()});
  return href;
}
export const accountButtons=user=>ownAccounts()?`<button type="button" class="jr-link" data-account="role">${user.role==='admin'?'取消管理员':'设为管理员'}</button>
  <button type="button" class="jr-link" data-account="reset">重置密码</button> <button type="button" class="jr-link" data-account="enabled">${user.enabled?'停用':'启用'}</button>${user.enabled?'':' <button type="button" class="jr-link danger" data-account="delete">删除</button>'}`:'';
export const inviteLine=code=>`<p class="jr-hint adm-lede">邀请码：${code?`<span class="mono">${esc(code)}</span>`:'未启用'} <button type="button" class="jr-link" data-invite>${code?'换一个':'生成'}</button></p>`;
export function accountClick(event,user,{store,ctx,changed}){
  const action=event.target.closest('[data-account]')?.dataset.account;if(!action)return;
  const name=user.name||user.username,password=Array.from(crypto.getRandomValues(new Uint8Array(12)),n=>'abcdefghjkmnpqrstuvwxyz23456789'[n%31]).join('');
  const sheet={
    role:{title:user.role==='admin'?`取消 ${name} 的管理员？`:`把 ${name} 设为管理员？`,body:'管理员可以管理成员、额度和服务器维护。对方需要重新登录。',action:'确认',run:()=>store.call('users.role',{userId:user.id,role:user.role==='admin'?'member':'admin'})},
    reset:{title:`重置 ${name} 的密码？`,body:`新密码：${password}。确认后生效，请先记下再发给对方。`,action:'重置',run:()=>store.call('users.reset',{userId:user.id,password})},
    enabled:{title:user.enabled?`停用 ${name}？`:`启用 ${name}？`,body:user.enabled?'停用后不能登录，项目和任务都保留。':'启用后可以重新登录。',action:user.enabled?'停用':'启用',run:()=>store.call('users.enabled',{userId:user.id,enabled:!user.enabled})},
    // Only offered once the account is stopped; the Portal still refuses while tasks are pending and says why.
    delete:{title:`删除 ${name}？`,body:'删除后不能恢复，这个账号也不能再登录。历史任务和文件会保留。',action:'删除',run:()=>store.call('users.delete',{userId:user.id})},
  }[action];
  confirmSheet({signal:ctx.signal,...sheet,run:async()=>{await sheet.run();await changed(ctx);}});
}
