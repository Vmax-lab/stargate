// Shared estimate only. The node decides when it receives the original request.
import {drainingResources,gpuCardUsage,isCpuOnly,isSlice,offersSlices,usableSlices} from './gpu-allocation.js';
import {maintenanceFor} from './maintenance-state.js';

export const SERVER_CARD_LIMIT=4;

function large(job){
  return (job.elastic?.minCards??job.spec?.elastic?.minCards??job.cards)>SERVER_CARD_LIMIT;
}

function idle(job){
  if(large(job))return false;
  if(job.serverCap)return job.serverCap.idle;
  if(Number.isInteger(job.schedulerPriority))return job.schedulerPriority===0&&(job.schedulerPolicy?.yield_policy??job.yieldPolicy)==='now'&&!job.scheduling;
  return (job.priority??job.spec?.priority)==='idle'&&!job.scheduling&&!job.explicit;
}

export function normalProjection(jobs,userId,job){
  if(!job.cards||job.borrow||job.gpuRelease||isCpuOnly(job)||idle(job))return null;
  const normal=jobs.filter(row=>(['STARTING','RUNNING','PREEMPTING'].includes(row.state)||drainingResources(row)||
    row.state==='CANCELING'&&row.assignedIndices?.length)&&row.userId===userId&&row.machine===job.machine&&
    (!job.id||row.id!==job.id)&&!row.borrow&&!row.serverCap?.limited&&!idle(row));
  const used=gpuCardUsage(normal,userId,job.machine);
  const projected=gpuCardUsage(normal,userId,job.machine,job);
  return {limit:SERVER_CARD_LIMIT,used,projected,limited:!large(job)&&projected>SERVER_CARD_LIMIT};
}

// A ranking hint, never a second allocator. Exclude unsampled requests from
// the free pool, even while their owner waits for hard quota in the portal.
export function machineChoice(machine,host,user,jobs,request,estimate=true){
  const job={...request,machine:machine.id},q=host.gpuq,queue=q?.jobs||[];
  const threshold=(job.minVramGiB||0)*1024-512;
  const whole=(host.gpus||[]).filter(g=>g.mig?.enabled!==true&&g.memoryTotalMiB>=threshold);
  if(!host.reachable||!q?.connected||q.health!=='ok'||q.observeOnly!==false||
     user.limits[machine.id]<job.cards||machine.cards<job.cards)return null;
  if(job.slice?!offersSlices(host,job.minVramGiB):whole.length<job.cards)return null;
  const selected=job.placement?.gpuIndices;
  if(selected?.some(index=>!whole.some(g=>g.index===index&&(!job.placement.shared||g.memoryTotalMiB>=job.placement.vramMiB))))return null;
  const freePool=new Set((Array.isArray(q.schedulableIndices)?q.schedulableIndices:[]).filter(i=>Number.isSafeInteger(i)&&whole.some(g=>g.index===i)));
  const freeCards=job.slice?usableSlices(host,job.minVramGiB).filter(s=>s.state==='free').length:
    selected?selected.filter(i=>freePool.has(i)).length:freePool.size;
  const unseen=jobs.filter(row=>row.machine===machine.id&&(!job.id||row.id!==job.id)&&
    ['SUBMITTING','PENDING','STARTING'].includes(row.state)&&!row.cancelRequested&&!queue.some(native=>native.id===row.nodeJobId));
  const free=Math.max(0,freeCards-unseen.reduce((sum,row)=>sum+(row.cards||0),0));
  const quotaReady=user.role==='admin'&&user.enabled===true||
    gpuCardUsage(jobs,user.id,undefined,job)<=user.total&&gpuCardUsage(jobs,user.id,machine.id,job)<=user.limits[machine.id];
  const waiting=queue.filter(j=>['PENDING','STARTING'].includes(j.state)).length+unseen.length;
  return {machine:machine.id,waiting,quotaReady,free,freeEnough:free>=(job.allowedGpuCounts?.[0]??job.cards),
    projection:estimate?normalProjection(jobs,user.id,job):null};
}

export function compareChoices(a,b){
  const preference=row=>!row.projection?.limited?0:row.projection.used<SERVER_CARD_LIMIT?1:2;
  return Number(b.quotaReady)-Number(a.quotaReady)||preference(a)-preference(b)||
    Number(b.freeEnough)-Number(a.freeEnough)||(a.projection?.used??0)-(b.projection?.used??0)||
    a.waiting-b.waiting||a.machine.localeCompare(b.machine);
}

export function preview({machines,jobs,gpuq,maintained},user,job){
  const projection=normalProjection(jobs,user.id,job);
  if(!projection)return null;
  const alternatives=[];
  const age=Date.now()-Date.parse(gpuq?.checkedAt);
  const stale=Number.isFinite(age)&&(age>180000||age< -30000);
  if((projection.limited||job.serverCap?.limited)&&job.cards<=SERVER_CARD_LIMIT&&
      !job.after?.length&&!stale&&gpuq?.stale===false){
    for(const m of machines){
      if(m.id===job.machine||m.borrowed||!user.limits?.[m.id]||maintained(m.id)||
         job.machineSelection?.candidates&&!job.machineSelection.candidates.includes(m.id))continue;
      const host=gpuq.hosts?.find(h=>h.id===m.id);
      if(!host||host.samplingStale||host.displayMasked||host.metricsOnly)continue;
      const choice=machineChoice(m,host,user,jobs,job);
      if(choice?.freeEnough&&choice.quotaReady&&!choice.projection.limited&&choice.projection.used<projection.used)
        alternatives.push({machine:m.id,used:choice.projection.used,free:choice.free});
    }
    alternatives.sort((a,b)=>a.used-b.used||b.free-a.free||a.machine.localeCompare(b.machine));
  }
  const waitForOwn=jobs.some(row=>row.userId===user.id&&row.machine===job.machine&&(!job.id||job.id!==row.id)&&
    row.serverCap?.limited&&!row.gpuRelease&&['STARTING','RUNNING','PREEMPTING'].includes(row.state));
  return {...projection,alternatives:alternatives.slice(0,2),...(waitForOwn?{waitForOwn}:{})};
}

function largeMessage(){
  return '单项最少申请超过 '+SERVER_CARD_LIMIT+' 张，按原优先级和让位方式运行，计入本人本机用量。';
}

function interruption(job){
  if(job.interactive)return '终端超额，可能随时被关闭';
  if(job.serverCap?.limited&&job.restartPolicy==='never')return '被打断后不会自动重排';
  return '被打断后按原编号自动排队，轮到且有空卡时从头重跑，可能覆盖同名输出';
}

export function capMessage(job,viewerId,{priority=false}={}){
  const cap=job?.serverCap??job?.serverCapPreview;
  if(!cap||job.gpuRelease)return '';
  const who=job.userId&&job.userId!==viewerId?'提交人':'你';
  const wait=job.serverCapPreview?.waitForOwn?who+'在这台服务器还有超额任务在跑，新的正常任务可能要等它结束。':'';
  if(large(job))return largeMessage()+wait;
  if(!cap.limited)return wait;
  const risk=(job.interactive?'':'可能随时被打断。')+interruption(job)+'。';
  const rank=job.serverCap?'':'预计';
  const usage=job.machine==='auto'?'':'这台'+who+'已正常占用 '+cap.used+' 张，';
  const rankNumber=job.serverCap?.requestedPriority??job.schedulerPriority;
  const requested=priority&&Number.isInteger(rankNumber)?'已记下 P'+rankNumber+'，':'';
  const size=job.cards>cap.limit?'弹性任务按最多 '+job.cards+' 张计。':'';
  const suggestions=job.serverCapPreview?.alternatives?.map(m=>m.machine+'（'+who+'用 '+m.used+' 张，空 '+m.free+(isSlice(job)?' 个切片':' 张')+'）');
  const tip=suggestions?.length?(priority?'可另行提交到 ':'可选 ')+suggestions.join('、')+'。':'';
  const recovery=priority&&job.cards<=cap.limit?'开跑时重算，运行中有名额会自动恢复。':'';
  return requested+usage+'整项'+rank+'按最低 P0 运行。'+size+'别人等卡且空卡不足时，'+risk+recovery+wait+tip;
}

export function webHint(job,userId){
  const cap=job.serverCap??job.serverCapPreview,detail=capMessage(job,userId);
  if(!detail)return '';
  if(large(job))return {summary:'单项最少超过 '+SERVER_CARD_LIMIT+' 张，保留原策略',detail};
  if(!cap.limited)return {summary:'本机还有超额任务，正常任务可能要等它结束',detail};
  const usage=job.machine==='auto'?'若超额，':'你已用 '+cap.used+' 张，';
  const rank=job.serverCap?'':'预计';
  const risk=interruption(job);
  const move=job.serverCapPreview?.alternatives?.length?' · 换机建议':'';
  return {summary:usage+rank+'整项最低 P0'+move,risk,detail};
}

export function draftMessage(store,job){
  const data=store.data,user=store.users.find(u=>u.id===store.principal?.userId);
  if(!data?.execution?.serverCardLimit||!user||!job.cards||job.borrow||idle(job))return '';
  if(job.machine==='auto'&&job.cards<=SERVER_CARD_LIMIT)
    return {summary:'若超额，预计整项最低 P0',risk:interruption(job),
      detail:'优先选择正常名额足够的服务器。开跑时按实际占用重算。'};
  const info=preview({...data,jobs:store.jobs,maintained:id=>maintenanceFor(data.operationalMaintenance,id)},user,job);
  return webHint({...job,serverCapPreview:info},user.id);
}

export function capLabel(job){
  if(!job.serverCap?.limited||job.gpuRelease)return '';
  return '本机超额 · P0'+(job.interactive||job.restartPolicy==='never'?' · '+interruption(job):'');
}
