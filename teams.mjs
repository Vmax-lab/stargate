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
    const held=new Set(jobs.filter(job=>!ids.has(job.id)).flatMap(job=>job.assigned_gpu_indices||[]));
    const gpus=host.gpus.map(gpu=>{
      const processes=gpu.processes.filter(process=>!ids.has(process.scheduling?.jobId));
      // A card in MIG mode is never a free whole card, borrowed or not.
      const available=gpu.mig?.enabled!==true&&gpu.processesAvailable===true&&!processes.length&&!held.has(gpu.index)
        &&(borrowed.has(gpu.index)||host.gpuq?.schedulableIndices?.includes(gpu.index));
      return {...gpu,processes,...(available?{available,...(borrowed.has(gpu.index)?{lent:true}:{}),memoryUsedMiB:null,utilization:null,temperatureC:null,powerDrawW:null}:{})};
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
