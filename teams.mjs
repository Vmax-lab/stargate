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
// Our own site may show a display name: site.json next to the database, {"name":"示例课题组"}.
// No file means no name. A file that cannot be read or has no usable name is logged and
// treated as no name, so the portal always starts.
export async function loadSiteName(path){
  let text;
  try{text=await readFile(path,'utf8');}
  catch(error){if(error.code!=='ENOENT')console.error(`读不了 ${path}，本站不显示名字：${error.message}`);return null;}
  try{
    const name=JSON.parse(text)?.name;
    if(typeof name==='string'&&name.trim()&&name.trim().length<=40)return name.trim();
    throw Error('name 要写 1 到 40 个字');
  }catch(error){console.error(`${path} 格式不对，本站不显示名字：${error.message}`);return null;}
}
// Every team has a host of its own (https://vision.amax.example.com); our host
// is ours alone. A row that does not say so stops the portal rather than put a
// team where another site lives. Browsers keep cookies per host name, not per
// port, so a name is taken whatever port a row adds.
export function checkTeams(rows,home,secure=true){
  if(!Array.isArray(rows))throw Error('teams.json 应是一个列表。');
  const hosts=new Set([new URL(home).hostname]),ids=new Set();
  return rows.map(row=>{
    const label=JSON.stringify(row?.id??row?.origin??null);
    if(row?.home)throw Error(`teams.json 里的 ${label} 带 home：不再支持这种行，我们的成员直接用主站网址，请删掉这一行。`);
    if(typeof row?.id!=='string'||!/^[\w-]{1,64}$/.test(row.id)||ids.has(row.id))throw Error(`teams.json 里的 ${label}：id 要写，只用字母、数字、_ 和 -，且不能重复。`);
    let origin;try{origin=new URL(row.origin);}catch{origin=null;}
    if(!origin||!(secure?['https:']:['https:','http:']).includes(origin.protocol)||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)
      throw Error(`teams.json 里的 ${label}：origin 只写团队自己的 https 域名，不带路径，例如 https://vision.amax.example.com。`);
    if(hosts.has(origin.hostname))throw Error(`teams.json 里的 ${label}：${origin.hostname} 已是主站或另一个团队的域名。`);
    hosts.add(origin.hostname);ids.add(row.id);
    return {...row,origin:origin.origin};
  });
}
// Our platform administrators enter a team as this first account, then create
// the team's own administrators. Its random ID keeps node folders distinct.
export async function teamBootstrap(directory){
  await mkdir(directory,{recursive:true,mode:0o700});
  const path=join(directory,'bootstrap.json');
  try{await writeFile(path,JSON.stringify({id:randomUUID(),username:'admin',password:randomBytes(18).toString('base64url')}),{mode:0o600,flag:'wx'});}
  catch(error){if(error.code!=='EEXIST')throw error;}
  return path;
}
const member=(service,id)=>service.store.users.some(user=>user.id===id);
// Site isolation, not a per-owner permission. Teammates still share projects,
// including those left behind by an account which no longer exists.
export const foreignAccount=(service,id)=>!member(service,id)&&service.portals?.some(site=>site!==service&&member(site,id));
// Our administrators see which member of which team runs a task.
export function teamOwnerName(service,owner){
  const id=/^(?:portal|guest):(.+)$/.exec(owner)?.[1],user=id&&(service.portals||[]).flatMap(portal=>portal.store.users).find(user=>user.id===id);
  return user?user.name||user.username:null;
}
// The ordinary catalog stays site-local. Loans never enter this lookup.
export function otherTeamJob(service,user,job){
  const id=/^(?:portal|guest):(.+)$/.exec(job?.owner)?.[1];
  if(!id||member(service,id))return false;
  return service.team||user?.role!=='admin'&&(service.portals||[]).some(portal=>portal!==service&&member(portal,id));
}
// A loan is visible on the lending server, never a job in the team's database.
// Resolve only the home account's display name. Accounts can default to the login.
function borrowedTask(team,machine,job,number){
  // The node reports indices from the active attempt, even during final cleanup.
  const indices=Array.isArray(job.assigned_gpu_indices)?job.assigned_gpu_indices.filter(i=>Number.isSafeInteger(i)&&i>=0):[];
  if(!indices.length||job.gpu_release||['PENDING','QUEUED','SUBMITTING'].includes(job.state))return;
  const id=job.owner.slice(6),home=team.portals?.find(portal=>!portal.team);
  const user=home?.store.users.find(user=>user.id===id);
  if(!user&&team.portals?.some(portal=>portal.team&&member(portal,id)))return;
  const local=home?.store.jobs.find(row=>row.machine===machine&&row.nodeJobId===job.id&&row.userId===id);
  // The shell keeps running while its cards are back with the team.
  if(local?.latestAttempt?.gpusReturned&&local.latestAttempt.id===job.active_attempt_id)return;
  const display=user?.name?.trim();
  const submitter=display&&display!==user.username&&display!==id?display:'平台管理员';
  const label=job.display_metadata?.name||local?.name||job.name;
  const name=typeof label==='string'?label.replace(/[\p{Cc}\p{Cf}]/gu,'').trim():'';
  // The ordinal only joins this sample's processes and slices. No real IDs,
  // description, account, scheduler record or command crosses the boundary.
  return {id:'borrowed-'+number,source:'borrowed',name:name||'借用任务',
    submitter:{name:submitter},state:job.state,assignedGpuIndices:indices,...(job.slice?{slice:true}:{})};
}

// One observation, two uses. Admission and ungranted metrics keep their old
// view. Only a reader with a server grant gets the read-only loan labels.
export function teamHost(host,team){
  const guest=job=>job.owner?.startsWith('guest:');
  const jobs=host.gpuq?.jobs||[],guests=jobs.filter(guest);
  // A missing job ID cannot identify an unassociated process.
  const ids=new Set(guests.map(job=>job.id).filter(Boolean));
  const borrowed=new Set(guests.flatMap(job=>job.assigned_gpu_indices||[]));
  const others=jobs.filter(job=>!guest(job)),held=new Set(others.flatMap(job=>job.assigned_gpu_indices||[]));
  const loans=new Map(),shown=new Set(),free=[];
  if(team)for(const job of guests){
    const task=job.id&&borrowedTask(team,host.id,job,loans.size+1);
    if(!task)continue;
    loans.set(job.id,task);
    for(const index of task.assignedGpuIndices)shown.add(index);
  }
  const gpus=(host.gpus||[]).map(gpu=>{
    const observed=Array.isArray(gpu.processes),list=observed?gpu.processes:[];
    const processes=list.filter(process=>!ids.has(process.scheduling?.jobId));
    // MIG cards, other leases and unrelated processes still block the whole card.
    const available=gpu.mig?.enabled!==true&&observed&&gpu.processesAvailable===true&&!processes.length&&!held.has(gpu.index)
      &&(borrowed.has(gpu.index)||host.gpuq?.schedulableIndices?.includes(gpu.index));
    if(available&&borrowed.has(gpu.index))free.push(gpu.index);
    if(shown.has(gpu.index)){
      for(const process of list){
        const task=loans.get(process.scheduling?.jobId);
        if(task?.assignedGpuIndices.includes(gpu.index))processes.push({task,memoryUsedMiB:process.memoryUsedMiB});
      }
      return {...gpu,processes,lent:true,...(available?{reclaimable:true}:{})};
    }
    if(!available)return {...gpu,processes};
    if(team)return {...gpu,processes,available};
    // Only the original admission / metrics-only view masks idle readings.
    return {...gpu,processes,available,...(borrowed.has(gpu.index)?{lent:true}:{}),
      memoryUsedMiB:null,utilization:null,temperatureC:null,powerDrawW:null};
  });
  const slices=host.gpuq?.migSlices?.map(slice=>{
    if(!ids.has(slice.jobId))return slice;
    const task=loans.get(slice.jobId);
    return task?{...slice,jobId:task.id}:{...slice,state:'free',jobId:null,memoryUsedMiB:null};
  });
  return {...host,gpus,tasks:[...loans.values()],gpuq:{...host.gpuq,jobs:others,...(slices?{migSlices:slices}:{}),
    ...(free.length?{schedulableIndices:[...new Set([...(host.gpuq.schedulableIndices||[]),...free])].sort((a,b)=>a-b)}:{})}};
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
