import {WORKSHOP_ENABLED} from './workshop-flag.js';
// Transfers share the dataset navigation.
export const roomOrder=['resources','work','jobs','datasets','community',...(WORKSHOP_ENABLED?['workshop']:[])];
const pages=new Set([...roomOrder,'transfers','me','admin']);
// `#jobs/<id>` opens that task's details on the tasks page.
export const jobForRoute=route=>/^#?jobs\/([A-Za-z0-9][A-Za-z0-9-]{0,63})$/.exec(String(route??''))?.[1]||null;
export const postForRoute=route=>/^#?community\/([1-9][0-9]{0,14})$/.exec(String(route??''))?.[1]||null;
// `#admin/members/<id>` locates that exact member on the admin members table.
export const memberForRoute=route=>/^#?admin\/members\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(String(route??''))?.[1]||null;
// Where to come back to after signing in: an in-app hash or a known guide chapter on this site.
export function returnRoute(value){
  if(typeof value!=='string'||value.length>128)return null;
  if(/^#[a-z][a-z0-9/_-]{0,127}$/i.test(value))return value;
  return guideReturnRoute(value);
}
export function returnLocation(value){
  const route=returnRoute(value);
  return !route?'/':route.startsWith('/')?route:'/'+route;
}
export function pageForRoute(route){
  const value=String(route??'').replace(/^#/,'');
  if(jobForRoute(value))return 'jobs';
  if(postForRoute(value))return 'community';
  // With the workshop's entries down, an old #workshop link lands on the default page.
  if(value==='workshop'&&!WORKSHOP_ENABLED)return 'resources';
  if(value==='storage')return 'datasets';
  if(value==='storage/transfers')return 'transfers';
  if(memberForRoute(value))return 'admin';
  if(/^admin(?:\/[a-z][a-z0-9-]{0,63})?$/.test(value))return 'admin';
  return value==='datasets/transfers'?'transfers':pages.has(value)?value:null;
}
export const RESUME_STORAGE_KEY='stargate:portal-resume';
const GUIDE_CHAPTERS=new Set(['start','development','training','data','results','queue','troubleshooting']);
export function guideReturnRoute(value){
  if(typeof value!=='string'||value.length>128)return null;
  const match=/^\/guide(?:\/([a-z-]+))?(#[a-z][a-z0-9-]{0,63})?$/.exec(value);
  if(!match)return null;
  if(match[1]&&!GUIDE_CHAPTERS.has(match[1]))return null;
  return value;
}
// Only a read-only view on this site (app hash or known guide chapter) may be saved for /resume.
export function resumeTarget(value){
  if(typeof value!=='string'||!value||value.length>256)return null;
  if(/[\u0000-\u001f\u007f\\\s]/.test(value)||!value.startsWith('/')||value.startsWith('//'))return null;
  let parsed;
  try{parsed=new URL(value,'https://stargate.invalid');}catch{return null;}
  if(parsed.origin!=='https://stargate.invalid'||parsed.username||parsed.password||parsed.search)return null;
  if(parsed.pathname==='/'){
    if(!parsed.hash)return '/#resources';
    const hash=returnRoute(parsed.hash);
    return hash?'/'+hash:null;
  }
  return guideReturnRoute(parsed.pathname+parsed.hash);
}
function defaultSessionStorage(){
  try{return globalThis.sessionStorage;}catch{return null;}
}
export function rememberResumeTarget(target,{storage,team=false}={}){
  if(team)return null;
  const safe=resumeTarget(target);
  if(!safe)return null;
  const store=storage===undefined?defaultSessionStorage():storage;
  if(!store)return null;
  try{store.setItem(RESUME_STORAGE_KEY,safe);}catch{return null;}
  return safe;
}
export function consumeResumeTarget({storage,team=false}={}){
  const store=storage===undefined?defaultSessionStorage():storage;
  if(team){try{store?.removeItem(RESUME_STORAGE_KEY);}catch{}return '/#resources';}
  let raw=null;
  try{raw=store?.getItem(RESUME_STORAGE_KEY);store?.removeItem(RESUME_STORAGE_KEY);}catch{return '/#resources';}
  return resumeTarget(raw)||'/#resources';
}
export const roomForPage=page=>page==='transfers'?'datasets':page;
export const hashForPage=page=>page==='transfers'?'#datasets/transfers':'#'+page;
