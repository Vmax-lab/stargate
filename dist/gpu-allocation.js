// One allocation contract shared by browser, CLI and submission service.
import {schedulingPolicy} from './scheduling-policy.js';
export const drainingResources=job=>job.latestAttempt?.state==='DRAINING'&&job.latestAttempt.finishedAt==null&&job.resourcesReleased!==true;
export function occupiesGpu(job){
  if(job.gpuRelease||isCpuOnly(job)||job.state==='SUBMITTING'&&job.dispatchPending===true)return false;
  return ['STARTING','RUNNING','PREEMPTING','CANCELING','UNKNOWN'].includes(job.state)||
    ['PENDING','QUEUED'].includes(job.state)&&!!job.nodeJobId&&job.dispatchPending!==true||
    job.state==='SUBMITTING'&&job.dispatchPending!==true||drainingResources(job);
}
// Half a card (one MIG slice) counts 0.5; one person's slices on one card count at most 1.
export const SLICE_WEIGHT=0.5;
// A CPU-only job has zero cards, uses no GPU quota and is shown as "仅 CPU", never "0 张".
export const isCpuOnly=job=>job?.cpuOnly===true||job?.spec?.cpuOnly===true;
export const cpuOnlyCapable=host=>Array.isArray(host?.gpuq?.capabilities)&&host.gpuq.capabilities.includes('cpu-only-jobs-v1');
export const isSlice=job=>job?.slice===true||job?.spec?.slice===true;
// Dispatched work holds quota even while queued on the node. Only jobs still
// waiting in the portal are free; use reported cards, fixed cards, then capacity.
export function gpuCardUsage(jobs,userId,machine,candidate){
  const cards=new Map();let unknown=0;
  const add=(host,indices,weight=1)=>{for(const index of indices)cards.set(host+':'+index,Math.min(1,(cards.get(host+':'+index)||0)+weight));};
  for(const job of jobs){
    if(job.userId!==userId||machine&&job.machine!==machine||candidate?.id&&job.id===candidate.id||!occupiesGpu(job))continue;
    const indices=job.assignedIndices?.length?job.assignedIndices:(job.placement??job.spec?.placement)?.gpuIndices;
    // A slice job requeued after preemption still counts its half card.
    if(isSlice(job)){if(indices?.length)add(job.machine,indices.slice(0,1),SLICE_WEIGHT);else unknown+=SLICE_WEIGHT;}
    else if(indices?.length){
      add(job.machine,indices);
      if(job.elastic??job.spec?.elastic)unknown+=Math.max(0,job.cards-indices.length);
    }else unknown+=job.cards;
  }
  if(candidate&&!candidate.gpuRelease&&!isCpuOnly(candidate)){
    const indices=(candidate.placement??candidate.spec?.placement)?.gpuIndices;
    if(isSlice(candidate))unknown+=SLICE_WEIGHT;else if(indices?.length)add(candidate.machine,indices);else unknown+=candidate.cards;
  }
  return [...cards.values()].reduce((sum,weight)=>sum+weight,0)+unknown;
}
// Existing Console contract: scripts/configure.mjs inventories and the
// job-resources.py budget reader both support up to 64 cards per node. Native
// GPUQ itself limits by configured pool size; this is not a new native cap.
export function elasticAllocation(value,cards,scheduling){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('弹性卡参数无效。');
  const {minCards,globalBatch,microBatch,autoExpand=false}=value;
  if(!Number.isInteger(cards)||cards<1||cards>64||!Number.isInteger(minCards)||minCards<1||minCards>cards)throw Error('最低卡数须为 1 到最大卡数之间的整数。');
  if(!Number.isSafeInteger(globalBatch)||globalBatch<1||!Number.isSafeInteger(microBatch)||microBatch<1||typeof autoExpand!=='boolean')throw Error('global batch、每卡 micro batch 须为正整数。');
  // Division first avoids unsafe products for large valid JS integers.
  const allowed=globalBatch%microBatch===0?Array.from({length:cards-minCards+1},(_,i)=>i+minCards).filter(n=>(globalBatch/microBatch)%n===0):[];
  if(!allowed.length)throw Error('弹性范围内没有能够整除 global batch 的合法卡数。');
  if(autoExpand){
    let consent;
    try{consent=schedulingPolicy(scheduling,true);}catch(error){throw Error('自动扩卡需要有效的保存和恢复策略：'+error.message);}
    if(consent.yieldPolicy!=='save'||!consent.checkpointable||consent.restartPolicy!=='on-preempt')throw Error('自动扩卡需要 checkpoint 适配器及保存后自动恢复策略。');
  }
  if(autoExpand&&allowed.length<2)throw Error('自动扩卡需要至少两种合法卡数。');
  return {elastic:{minCards,globalBatch,microBatch,autoExpand},allowed};
}

export function gpuReleaseText(job){
  if(!job.gpuRelease)return '';
  return '已释放显卡：30 分钟没有用到显卡'+(job.state==='RUNNING'?'，任务继续以仅 CPU 运行':'');
}

export function allocationLabel(job){if(job.gpuRelease)return gpuReleaseText(job);const p=job.placement;if(isCpuOnly(job))return '仅 CPU';if(isSlice(job))return '半张卡';return (job.elastic?`弹性 ${job.elastic.minCards}–${job.cards} 张 · 当前 ${job.actualCards??job.assignedIndices?.length??0} 张 · 合法卡数 ${(job.allowedGpuCounts||[]).join(',')}`:`${job.cards} 张`)+(p?` · ${p.shared?'共享':'固定'} GPU ${p.gpuIndices.join(',')}${p.shared?' · '+p.vramMiB+' MiB':''}${p.hami?' · HAMi SM '+p.smPercent+'%':''}`:'');}

export function gpuPlacement(value,cards,elastic,scheduling,priority){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('固定/共享选卡参数无效。');
  const {gpuIndices,shared=false,hami=false,smPercent=hami?100:undefined}=value;
  if(elastic)throw Error('固定或共享显卡不能与弹性卡数混用。');
  if(!Number.isInteger(cards)||cards<1||cards>64||!Array.isArray(gpuIndices)||gpuIndices.length!==cards||gpuIndices.some(n=>!Number.isSafeInteger(n)||n<0)||new Set(gpuIndices).size!==cards||typeof shared!=='boolean'||typeof hami!=='boolean')throw Error('显卡编号必须唯一，且数量等于申请卡数。');
  const placement={gpuIndices:[...gpuIndices].sort((a,b)=>a-b),shared};
  if(shared){
    if(cards!==1||!Number.isInteger(value.vramMiB)||value.vramMiB<1||value.vramMiB>2**31-1)throw Error('共享需明确选择一张卡并声明正整数 MiB 显存预算。');
    const policy=scheduling===undefined||scheduling===null?null:schedulingPolicy(scheduling,true);
    if(policy&&(policy.yieldPolicy!=='never'||policy.restartPolicy!=='never'||(policy.mode??'queue')!=='queue')||priority==='idle')throw Error('共享任务使用普通排队，且不支持自动让位或恢复。');
    Object.assign(placement,{vramMiB:value.vramMiB,hami});
    if(hami){if(!Number.isInteger(smPercent)||smPercent<1||smPercent>100)throw Error('HAMi SM 百分比须为 1–100 的整数。');placement.smPercent=smPercent;}
    else if(value.smPercent!==undefined)throw Error('SM 限制需要启用 HAMi。');
  }else if(value.vramMiB!==undefined||hami||value.smPercent!==undefined)throw Error('显存预算和 HAMi 仅用于共享任务。');
  return placement;
}

// A card in MIG mode is split into instances and never takes whole-card work.
// One plain sentence for the resource page and gpuctl; '' for a whole card.
export function migCardNote(gpu){
  if(gpu?.mig?.enabled!==true)return '';
  const count=gpu.mig.instances;
  if(count===0)return '已开启切分但还没切好，暂时用不了';
  return Number.isSafeInteger(count)&&count>0?`这张卡已切分成 ${count} 个实例（MIG），暂不参与整卡调度`:'这张卡已切分（MIG），暂不参与整卡调度';
}

// One row per card, from the scheduler's own readings. Unknown is never free.
export function cardAvailability(host,stale=false){
  if(host?.displayMasked||host?.metricsOnly||!Array.isArray(host?.gpus))return [];
  const q=host.gpuq,known=!stale&&host.reachable===true&&host.samplingStale!==true&&q?.connected===true&&q.health==='ok'&&q.observeOnly!==true;
  return host.gpus.map(({index,mig})=>{
    if(mig?.enabled===true)return {index,state:'sliced'};
    if(!known)return {index,state:'unknown'};
    if(q.schedulableIndices?.includes(index))return {index,state:'free'};
    const shared=q.sharing?.find(row=>row.index===index);
    if(shared)return {index,state:'shared',jobs:shared.jobs,headroomMiB:shared.headroomMiB};
    const holders=(q.jobs||[]).filter(job=>job.assigned_gpu_indices?.includes(index)&&!job.gpu_release);
    const yields=holders.length===1&&holders[0].state==='RUNNING'&&!holders[0].share_gpu&&['now','save'].includes(holders[0].yield_policy);
    return {index,state:'busy',...(yields?{yieldPolicy:holders[0].yield_policy,priority:holders[0].priority??null}:{})};
  });
}
export function cardAvailabilityText(card){
  if(card.state==='free')return '整卡空闲';
  if(card.state==='unknown')return '读数过期或调度器未连上，当前状态未知';
  if(card.state==='shared')return `共享中，${card.jobs} 个任务，还可分 ${(card.headroomMiB/1024).toFixed(1)} GiB`;
  return '占用中'+(card.yieldPolicy?`，${card.priority==null?'':'P'+card.priority+' '}任务可${card.yieldPolicy==='now'?'立即':'保存后'}让位`:'');
}

export const loanHint=fresh=>fresh?'你们要用卡时，借用任务会立即让出。':'上次采样，当前占用未知。';
export const borrowedTasks=host=>Array.isArray(host?.tasks)?host.tasks.filter(task=>task.source==='borrowed'):[];
// Report the physical card (or the exact MIG slice), not per-process estimates.
export function borrowedReadings(host,task,card){
  return task.assignedGpuIndices.filter(index=>card==null||card===index).map(index=>{
    const gpu=task.slice?hostSlices(host).find(s=>s.card===index&&s.jobId===task.id):host.gpus.find(g=>g.index===index);
    return {index,memoryUsedMiB:gpu?.memoryUsedMiB??null,memoryTotalMiB:gpu?.memoryTotalMiB??null,utilization:gpu?.utilization??null};
  });
}
export function borrowedText(task,readings){
  const gib=n=>Number.isFinite(n)?(n/1024).toFixed(1):'未知';
  const cards=readings.map(r=>'GPU '+r.index+(task.slice?' 半卡':'')+' · 显存 '+gib(r.memoryUsedMiB)+' / '+gib(r.memoryTotalMiB)+' GiB · 利用率 '+(Number.isFinite(r.utilization)?r.utilization+'%':'未知'));
  const yielding=task.state==='PREEMPTING'?' · 让位收尾中':['CANCELING','DRAINING','CANCELED','FAILED','SUCCEEDED'].includes(task.state)?' · 收尾中':'';
  return '借用 · '+task.name+' · '+task.submitter.name+yielding+' · '+cards.join('，');
}

// Half cards (MIG slices) a server's scheduler offers. Only a node that says it
// supports them ever receives a slice job; an older node would run a whole card.
export const sliceCapable=host=>Array.isArray(host?.gpuq?.capabilities)&&host.gpuq.capabilities.includes('mig-slice-v1');
export const hostSlices=host=>Array.isArray(host?.gpuq?.migSlices)?host.gpuq.migSlices:[];
export const usableSlices=(host,minVramGiB=0)=>hostSlices(host).filter(slice=>slice.state!=='unusable'&&Number.isFinite(slice.memoryTotalMiB)&&slice.memoryTotalMiB>=minVramGiB*1024-512);
// A server that splits cards on demand offers half cards before any exists.
export const onDemandSliceMiB=host=>Number.isSafeInteger(host?.gpuq?.migOnDemandMiB)&&host.gpuq.migOnDemandMiB>0?host.gpuq.migOnDemandMiB:null;
export const offersSlices=(host,minVramGiB=0)=>sliceCapable(host)&&(usableSlices(host,minVramGiB).length>0||(onDemandSliceMiB(host)??-Infinity)>=minVramGiB*1024-512);
export const sliceMiB=host=>Math.min(...usableSlices(host).map(slice=>slice.memoryTotalMiB),onDemandSliceMiB(host)??Infinity);
export function sliceCardNote(gpu,host){
  const slices=hostSlices(host).filter(slice=>slice.card===gpu?.index);
  const card=(Array.isArray(host?.gpuq?.migCards)?host.gpuq.migCards:[]).find(row=>row?.card===gpu?.index);
  if(card?.problem)return card.problem;
  if(card?.state==='closing')return '正在切回整卡';
  if(!slices.length)return '';
  const busy=slices.filter(slice=>slice.state==='busy').length;
  return `切片 ${busy}/${slices.length} 在用（每片约 ${Math.round((slices[0].memoryTotalMiB||0)/1024)} GiB）`;
}
