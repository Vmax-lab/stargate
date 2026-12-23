// Read-only site account mode detection for interactive CLI login/register guidance.
// Mode is read strictly from the server's /runtime.js — never inferred from the hostname.

function parseRuntimeJson(source,name){
  const match=new RegExp(`globalThis\\.${name}\\s*=\\s*(null|\\{[^;\\n]*\\});`).exec(source);
  if(!match)return undefined;
  try{return JSON.parse(match[1]);}catch{return undefined;}
}

export function parseRuntimeSite(source){
  if(typeof source!=='string'||!source)return {mode:'unknown',siteName:null,portalOrigin:null};
  const ownMatch=/globalThis\.GPUQ_OWN_ACCOUNTS\s*=\s*(true|false);/.exec(source);
  if(!ownMatch)return {mode:'unknown',siteName:null,portalOrigin:null};
  const ownAccounts=ownMatch[1]==='true';
  const central=parseRuntimeJson(source,'GPUQ_CENTRAL_IDENTITY');
  const site=parseRuntimeJson(source,'GPUQ_SITE');
  const siteName=typeof site?.name==='string'&&site.name.trim()?site.name.trim():null;
  if(ownAccounts)return {mode:'team',siteName,portalOrigin:null};
  if(central===undefined)return {mode:'unknown',siteName,portalOrigin:null};
  if(central&&typeof central.portal==='string'&&/^https?:\/\//.test(central.portal)){
    return {mode:'central',siteName,portalOrigin:central.portal};
  }
  if(central===null)return {mode:'local',siteName,portalOrigin:null};
  return {mode:'unknown',siteName,portalOrigin:null};
}

export async function detectSiteMode(base,{fetchImpl=fetch,timeoutMs=3000}={}){
  try{
    const target=new URL('/runtime.js',base);
    const response=await fetchImpl(target,{method:'GET',redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
    if(!response.ok)return {mode:'unknown',siteName:null,portalOrigin:null};
    const text=await response.text();
    if(text.length>16384)return {mode:'unknown',siteName:null,portalOrigin:null};
    return parseRuntimeSite(text);
  }catch{
    return {mode:'unknown',siteName:null,portalOrigin:null};
  }
}

export function loginGuidance(origin,info){
  const mode=info?.mode||'unknown';
  if(mode==='central'){
    const label=info?.siteName?`${info.siteName} · STARGATE（${origin}）`:`STARGATE（${origin}）`;
    return `目标站点：${label}\n登录 STARGATE，请输入统一用户名和密码。`;
  }
  if(mode==='team'){
    const label=info?.siteName?`${info.siteName}团队站（${origin}）`:`团队站（${origin}）`;
    return `目标站点：${label}\n请使用该团队站的独立账号。`;
  }
  if(mode==='local'){
    const label=info?.siteName?`${info.siteName}（${origin}）`:origin;
    return `目标站点：${label}\n请输入本站账号的用户名和密码。`;
  }
  return `目标服务器：${origin}\n暂时无法确认站点账号模式。若登录主站 STARGATE，请输入统一用户名和密码；若登录团队站，请使用该团队站的独立账号。`;
}

export function centralRegisterGuidance(origin,info){
  if(info?.mode!=='central'||!info.portalOrigin)return null;
  const label=info?.siteName?`${info.siteName} · STARGATE（${origin}）`:`STARGATE（${origin}）`;
  const url=new URL('/register',info.portalOrigin).href;
  return `目标站点：${label}\n这个站点使用统一账号，请前往主站注册：${url}`;
}

export function formatAuthHint(error,command){
  const base=String(error?.message??'');
  if(!error||error.status!==401||['login','register'].includes(command))return base;
  if(/gpuctl login/.test(base))return base;
  return `${base} 请运行 gpuctl login 重新登录。`;
}
