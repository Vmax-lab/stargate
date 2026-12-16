// Transfers share the dataset navigation.
export const roomOrder=['resources','work','jobs','datasets','community','workshop'];
const pages=new Set([...roomOrder,'transfers','me','admin']);
// `#jobs/<id>` opens that task's details on the tasks page.
export const jobForRoute=route=>/^#?jobs\/([A-Za-z0-9][A-Za-z0-9-]{0,63})$/.exec(String(route??''))?.[1]||null;
// Where to come back to after signing in: an in-app hash only, so it can never point at another site.
export const returnRoute=value=>typeof value==='string'&&/^#[a-z][a-z0-9/_-]{0,127}$/i.test(value)?value:null;
export function pageForRoute(route){
  const value=String(route??'').replace(/^#/,'');
  if(jobForRoute(value))return 'jobs';
  if(value==='storage')return 'datasets';
  if(value==='storage/transfers')return 'transfers';
  if(/^admin(?:\/[a-z][a-z0-9-]{0,63})?$/.test(value))return 'admin';
  return value==='datasets/transfers'?'transfers':pages.has(value)?value:null;
}
export const roomForPage=page=>page==='transfers'?'datasets':page;
export const hashForPage=page=>page==='transfers'?'#datasets/transfers':'#'+page;
