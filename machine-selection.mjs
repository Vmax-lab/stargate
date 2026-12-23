import {availableMachines,assertMachineAccess} from './machine-access.mjs';
import {borrowedServer,teamHost} from './teams.mjs';
import {machineChoice,compareChoices,preview} from './dist/server-cap.js';

const fail=(message,status=409)=>{throw Object.assign(Error(message),{status});};

// Recommendations are a view for this caller. Never persist another
// server's availability in a task visible to collaborators.
export function withServerPreview(service,viewer,job,view){
  if(service.team||job.borrow||!job.cards||job.gpuRelease||job.historyExpired||borrowedServer(service,job.machine))return view;
  const user=job.userId===viewer.id?viewer:service.store.users.some(u=>u.id===job.userId)?service.store.get(job.userId):null;
  if(!user?.enabled)return view;
  const machines=availableMachines(viewer,service.machines).filter(m=>!borrowedServer(service,m.id));
  const info=preview({jobs:service.store.jobs,machines,gpuq:service.gpuq,maintained:id=>service.maintenanceFor?.(id)},
    user,{...job,minVramGiB:job.spec?.minVramGiB});
  return info?{...view,serverCapPreview:info}:view;
}

// Admission only. Queuing never reselects a persisted destination.
export async function selectMachine(service,user,request){
  const machines=availableMachines(user,service.machines),allowed=request.machineSelection.candidates;
  if(!machines.length)assertMachineAccess(user,undefined,service.machines);
  if(allowed?.length&&!machines.some(machine=>allowed.includes(machine.id)))assertMachineAccess(user,allowed[0],service.machines);
  await service.refreshGPUQ();
  if(service.closing||!service.store.get(user.id).enabled)fail('请重新登录。',403);
  if(service.gpuq?.stale!==false)fail('服务器状态暂未读到，请保留原提交编号稍后重试。',503);
  const choices=[];
  for(const m of machines){
    if(borrowedServer(service,m.id)!==(request.borrow===true)||allowed&&!allowed.includes(m.id)||service.maintenanceFor?.(m.id))continue;
    const host=service.gpuq.hosts.find(h=>h.id===m.id);
    if(!host?.reachable||host.samplingStale)continue;
    const choice=machineChoice(m,service.team?teamHost(host):host,user,service.store.jobs,request,!service.team);
    if(choice)choices.push(choice);
  }
  if(!choices.length)fail('没有已授权、健康且满足卡数、显存和调度能力的候选服务器。');
  const chosen=choices.sort(compareChoices)[0];
  if(service.maintenanceFor?.(chosen.machine))fail('选中的服务器维护中，请保留原提交编号稍后重试。');
  return {machine:chosen.machine,selectionSummary:{protocol:1,selectedMachine:chosen.machine,
    reason:'resource-rank',gpuPoolAvailable:chosen.freeEnough,queuedJobs:chosen.waiting}};
}
