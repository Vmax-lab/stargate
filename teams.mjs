import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// Every team has its own portal: accounts, members, quotas, chat and task
// records live in that team's databases. The home portal and the team portals
// run in one process and may share GPU nodes, so only node facts cross here.
export async function loadTeams(path){
  try{return JSON.parse(await readFile(path,'utf8'));}
  catch(error){if(error.code==='ENOENT')return [];throw error;}
}
// A team either has its own host (https://vision.example.com) or one path
// segment on our host (https://gpu.example.com/vision). Returns '' or '/vision'.
export function sitePrefix(origin){
  const match=/^\/(?:([a-z0-9][a-z0-9-]{0,31})\/?)?$/.exec(new URL(origin).pathname);
  if(!match)throw Error('origin 只能带一段路径，由小写字母、数字和 - 组成，例如 https://gpu.example.com/vision');
  return match[1]?'/'+match[1]:'';
}
// The bare host is the entrance to every site on it. A browser that last signed
// in to one site goes straight back there: 'home' for ours, a path for a team's.
const hintName=secure=>(secure?'__Host-':'')+'stargate_site';
export const siteHintCookie=(site,secure)=>`${hintName(secure)}=${site}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365*86400}${secure?'; Secure':''}`;
export const siteHint=(req,secure)=>new RegExp(`(?:^|;\\s*)${hintName(secure)}=([a-z0-9][a-z0-9-]{0,31})(?:;|$)`).exec(req.headers.cookie||'')?.[1]||null;
// The platform operator signs in with this first account, then creates the
// team's own administrators. Its random ID keeps node folders distinct.
export async function teamBootstrap(directory){
  await mkdir(directory,{recursive:true,mode:0o700});
  const path=join(directory,'bootstrap.json');
  try{await writeFile(path,JSON.stringify({id:randomUUID(),username:'admin',password:randomBytes(18).toString('base64url')}),{mode:0o600,flag:'wx'});}
  catch(error){if(error.code!=='EEXIST')throw error;}
  return path;
}
const member=(service,id)=>service.store.users.some(user=>user.id===id);
// Our administrators see which member of which team runs a task.
export function teamOwnerName(service,owner){
  const id=/^(?:portal|guest):(.+)$/.exec(owner)?.[1],user=id&&(service.portals||[]).flatMap(portal=>portal.store.users).find(user=>user.id===id);
  return user?user.name||user.username:null;
}
// Teams share the scheduler of a server, nothing else. A team sees only its own
// members' tasks; home members see everything except other teams' tasks.
export function otherTeamJob(service,user,job){
  const id=/^(?:portal|guest):(.+)$/.exec(job?.owner)?.[1];
  if(!id||member(service,id))return false;
  return service.team||user?.role!=='admin'&&(service.portals||[]).some(portal=>portal!==service&&member(portal,id));
}
// A team's own portal leaves out work that borrows its idle cards: those cards
// are free to the team. Free cards carry no readings, borrowed or not.
export function withoutBorrowed(snapshot){
  return {...snapshot,hosts:snapshot.hosts.map(host=>{
    const jobs=host.gpuq?.jobs||[],guests=jobs.filter(job=>job.owner?.startsWith('guest:')),ids=new Set(guests.map(job=>job.id));
    const borrowed=new Set(guests.flatMap(job=>job.assigned_gpu_indices||[]));
    const gpus=host.gpus.map(gpu=>{
      const processes=gpu.processes.filter(process=>!ids.has(process.scheduling?.jobId));
      // A card in MIG mode is never a free whole card, borrowed or not.
      const available=gpu.mig?.enabled!==true&&gpu.processesAvailable===true&&!processes.length&&(borrowed.has(gpu.index)||gpu.memoryUsedMiB!==null&&gpu.memoryUsedMiB<=128);
      return {...gpu,processes,...(available?{available,memoryUsedMiB:null,utilization:null,temperatureC:null,powerDrawW:null}:{})};
    });
    const free=gpus.filter(gpu=>gpu.available&&borrowed.has(gpu.index)).map(gpu=>gpu.index);
    // A half card a borrowed job holds is free to the team, like a borrowed whole card.
    const slices=Array.isArray(host.gpuq?.migSlices)?{migSlices:host.gpuq.migSlices.map(slice=>ids.has(slice.jobId)?{...slice,state:'free',jobId:null,memoryUsedMiB:null}:slice)}:{};
    return {...host,gpus,gpuq:{...host.gpuq,...slices,jobs:jobs.filter(job=>!ids.has(job.id)),
      ...(free.length?{schedulableIndices:[...new Set([...(host.gpuq.schedulableIndices||[]),...free])].sort((a,b)=>a-b)}:{})}};
  })};
}
// Servers that belong to another team; our work there makes way at any moment.
export const borrowedServer=(service,machine)=>!service.team&&(service.portals||[]).some(portal=>portal.team&&portal.machines.some(row=>row.id===machine));
// Only our administrators borrow, and only by saying so: new work on another
// team's server needs borrow:true, and borrow:true needs another team's server.
export function checkBorrowing(service,user,machine,borrow,fail){
  if(borrow!==undefined&&borrow!==true)fail('借用参数无效。',400);
  const borrowed=borrowedServer(service,machine);
  if(!borrowed&&borrow)fail('借用只用于其他团队的服务器。',400);
  if(borrowed&&user?.role!=='admin')fail('只有平台管理员可以借用其他团队的服务器。',403);
  if(borrowed&&!borrow)fail(`${machine} 是其他团队的服务器，请用 gpuctl borrow，或在网页的“其他团队”里选择它。`,400);
  return borrowed;
}
