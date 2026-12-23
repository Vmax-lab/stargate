import {priorityLabel,taskIdentityHTML,nativeOwnerLabel} from './execution-ui.js';
import {reducedMotion,rollNumber,flyLight,RISE,GLOW} from './motion-ui.js';
import {patch} from './patch-ui.js';
import {transferBytes} from './data-route.js';
import {diskLabel} from './disk-media.js';
import {JOB_TERMINAL,progressPercent,progressText,remainingTime,remainingText} from './job-progress.js';
import {maintenanceFor,maintenanceTime} from './maintenance-state.js';
import {serverIdHTML,personalQuotaReadout,usableMachines,ownServers,escapeUI as esc} from './workbench-ui.js';
import {migCardNote,sliceCardNote,hostSlices,borrowedTasks,borrowedReadings,borrowedText,loanHint} from './gpu-allocation.js';
import {bring,onPurpose} from './flow-ui.js';
import {turner} from './turn-ui.js';
const known=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
const metric=(value,suffix='',digits=0)=>known(value)?`${value.toFixed(digits)}${suffix}`:'未知';
const gib=value=>metric(known(value)?value/1024:null,'',1);
function info(id,label,text){return `<details class="resource-info" data-resource-info="${esc(id)}"><summary aria-label="${esc(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.2"/></svg></summary><div class="resource-info-content" role="note"><div>${text}</div></div></details>`;}
const help={memory:'柱高可切换显存占比或 GPU 利用率。白色是自己的任务，灰色是其他进程；混用时仅将能归属到自己的显存画白。利用率无法拆分到进程，混用时统一画灰。斜纹表示读数或进程列表采集不可用；未采到进程时仍可能有任务占卡。',sample:'细线保留上次采集的位置，变化时闪一次。第一次采集、过期或恢复连接都直接显示。',quota:'额度是你同时能占用的显卡张数，同一张卡上的多个共享任务只算一张。提交不受额度限制；超出额度的任务先在平台排队，有额度时再派发。',process:'卡位显示调度器已分配的任务，进程归属另按节点确认。任务的命令、日志和操作在任务详情中查看。进度和剩余时间来自训练 SDK 上报；没报剩余时间时按已用时间估算，仅供参考。',totals:'空闲和使用中只算已开通服务器上读数已确认的卡；读不到的卡算进「读数未知」，不算空闲。维护中服务器上的空闲卡暂停接新任务，不算空闲。未开通的服务器只在下方显示，不计入合计。排队只加读到队列的已开通服务器；有任务状态待核对时显示未知。'};
function clock(value,seconds=false){return Number.isFinite(Date.parse(value))?new Date(value).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit',...(seconds?{second:'2-digit'}:{})}):'—';}
// Each server says in one line why its cards are not offered as free.
function rowBand(view,open,production){
  if(!open)return `<p class="resource-band"><i class="resource-swatch closed" aria-hidden="true"></i>还没给你开通：只显示${view.host?.displayMasked?'匿名占用':'读数'}，不计入页头合计。</p>`;
  const loans=loanLines(view);
  if(view.maintenance)return `<div class="resource-band"><div><i class="resource-swatch pause" aria-hidden="true"></i>维护中 · 自 ${esc(maintenanceTime(view.maintenance.since))} · ${esc(view.maintenance.reason)}。暂停新操作，监控和运行中的任务继续，维护结束后由管理员恢复。${loans?'<br>'+loans:''}</div></div>`;
  if(loans)return '<div class="resource-band"><div>'+loans+'</div></div>';
  return production&&!view.observed?'<p class="resource-band"><span class="resource-unknown"><span>未知</span></span>节点暂时没有回报；不代表空闲或停机。</p>':'';
}
const loansOn=(view,index)=>view.loans.filter(task=>task.assignedGpuIndices.includes(index));
export function loanLines({loans,host,fresh},query=''){
  const lines=loans.map(task=>borrowedText(task,borrowedReadings(host,task)))
    .filter(line=>!query||(host.id+' · '+line).toLocaleLowerCase().includes(query));
  if(!lines.length)return '';
  const rows=lines.map(line=>esc(line)).join('<br>');
  // Keep the cards in reach on a fully lent server. A search shows its hits directly.
  if(query||lines.length===1&&loans[0].assignedGpuIndices.length===1)return loanHint(fresh)+'<br>'+rows;
  return loanHint(fresh)+`<details class="resource-loans" data-resource-detail="loans:${esc(host.id)}"><summary>${lines.length} 项借用详情</summary>${rows}</details>`;
}
function processPriority(process,admin){
  const s=process.scheduling;
  if(!s||!Number.isInteger(s.priority)||s.priority<0||s.priority>4)return '<span class="muted">未确认</span>';
  return `${esc(priorityLabel(s.priority))}${admin&&s.jobId?`<small>${esc(s.jobId)}</small>`:''}`;
}
function processList(gpu,admin,key,jobs,metricsOnly){
  const progressHTML=task=>{
    const job=task?.source==='portal'?jobs.get(task.id):null;
    if(!job||JOB_TERMINAL.has(job.state))return '';
    const progress=job.progress,percent=progressPercent(progress);
    if(progress?.stale)return `<small class="muted">${esc(progressText({...progress,snapshot:progress.snapshot?{...progress.snapshot,etaSeconds:null}:null}))}</small>`;
    if(progress?.reported!==true||progress.error||percent===null)return `<small class="muted">${esc('进度未上报')}</small>`;
    return `<div class="resource-process-progress"><progress max="100" value="${esc(percent)}" aria-label="${esc((job.name||task.name||job.id)+' 的训练进度')}">${esc(percent+'%')}</progress><small>${esc(percent+'% · '+remainingText(remainingTime(job)))}</small></div>`;
  };
  const list=Array.isArray(gpu.processes)?gpu.processes:[],available=gpu.processesAvailable===true&&Array.isArray(gpu.processes);
  const rows=!list.length?`<p class="muted">${available?'暂未采到计算或图形进程。':'采集失败，请稍后刷新。'}</p>`
    :metricsOnly?`<table class="process-table resource-redacted-processes"><thead><tr><th>状态</th><th>显存 MiB</th></tr></thead><tbody>${list.map(p=>`<tr><td>使用中</td><td>${metric(p.memoryUsedMiB)}</td></tr>`).join('')}</tbody></table>`
    :`<table class="process-table"><thead><tr><th>PID</th><th>任务 / 提交者 / 描述</th>${admin?'<th>程序</th><th>系统用户</th>':''}<th>显存 MiB</th><th>优先级</th></tr></thead><tbody>${list.map(p=>`<tr><td>${esc(p.pid??'—')}${p.type==='graphics'?' · 图形':''}</td><td>${p.task?taskIdentityHTML(p.task):'<span class="muted">外部进程／未确认归属</span>'}${progressHTML(p.task)}</td>${admin?`<td>${esc(p.name||'—')}</td><td>${esc(p.owner||'—')}</td>`:''}<td>${metric(p.memoryUsedMiB)}</td><td>${processPriority(p,admin)}</td></tr>`).join('')}</tbody></table>${info(key+':process-info','了解进程归属',help.process)}`;
  return `<details open class="gpu-processes" data-resource-detail="${esc(key)}"><summary>${available?`${list.length} 个进程`:list.length?`${list.length} 个 · 列表不完整`:'采集不可用'}</summary><div class="process-content">${gpu.processesError?'<p class="monitor-warning">进程采集不完整。</p>':''}${rows}</div></details>`;
}
const waitingStates=new Set(['PENDING','QUEUED']);
function queuedTasks(view){
  if(!view.fresh||view.host?.gpuq?.connected===false)return null;
  const rows=Array.isArray(view.host?.tasks)?view.host.tasks.filter(task=>task.source!=='borrowed'):Array.isArray(view.host?.gpuq?.jobs)?view.host.gpuq.jobs:null;
  if(!rows)return null;
  return {waiting:rows.filter(row=>waitingStates.has(row.state)),unconfirmed:rows.filter(row=>!row.state||row.state==='UNKNOWN').length};
}
// D3: only servers open to this member count, and only cards whose reading is
// confirmed. Cards that cannot be read are counted apart and never as free;
// free cards on a server under maintenance are paused, not free.
export function resourceTotals(views,{usable,mine=new Set()}={}){
  const counted=usable?views.filter(view=>usable.includes(view.machine.id)):views,sum={free:0,busy:0,mine:0,unknown:0,paused:0,read:0,reclaimable:0,halves:0};
  for(const view of counted)for(let index=0;index<view.count;index++){
    const gpu=view.gpus.find(row=>row.index===index),state=cardState(gpu,view,mine);
    if(state==='unknown'){sum.unknown++;continue;}
    sum.read++;
    if(!view.maintenance){
      if(state==='used'&&gpu.reclaimable)sum.reclaimable++;
      sum.halves+=loansOn(view,index).filter(task=>task.slice).length;
    }
    if(state==='free')sum[view.maintenance?'paused':'free']++;
    else if(state==='used'||state==='mine'||gpu.processes.length||loansOn(view,index).length){sum.busy++;if(state==='mine')sum.mine++;}
  }
  // Free half cards (MIG slices) are counted apart, never as a fraction of a card.
  const slices=counted.reduce((n,view)=>n+(view.maintenance||!view.fresh?0:hostSlices(view.host).filter(slice=>slice.state==='free').length),0);
  const queues=counted.filter(view=>view.fresh&&!view.host?.metricsOnly&&!view.host?.displayMasked).map(queuedTasks);
  return {free:sum.read?sum.free:null,busy:sum.read?sum.busy:null,...(sum.mine?{mine:sum.mine}:{}),...(sum.unknown?{unknown:sum.unknown}:{}),...(sum.paused?{paused:sum.paused}:{}),...(slices?{slices}:{}),
    ...(sum.reclaimable?{reclaimable:sum.reclaimable}:{}),...(sum.halves?{reclaimableSlices:sum.halves}:{}),
    queued:queues.length&&queues.every(reading=>reading!==null&&!reading.unconfirmed)?queues.reduce((n,reading)=>n+reading.waiting.length,0):null};
}
export function returnable(totals){
  const parts=[totals.reclaimable&&totals.reclaimable+' 张',totals.reclaimableSlices&&totals.reclaimableSlices+' 个半卡'].filter(Boolean);
  return parts.length?'可收回 '+parts.join('、'):'';
}
const QUEUE_PREVIEW=5;
function queue(view){
  if(view.host?.displayMasked)return '<p class="muted">任务中</p>';
  if(view.maintenance)return '<p class="muted">维护中，不接新任务。</p>';
  const reading=queuedTasks(view);
  if(reading===null)return '<p class="muted hatch">队列读数未知</p>';
  const rows=reading.waiting,notice=reading.unconfirmed?`<p class="muted">另有 ${reading.unconfirmed} 项任务状态待核对 · <a href="#jobs">查看任务</a></p>`:'';
  if(!rows.length)return `<p class="muted">${reading.unconfirmed?'暂无已确认的排队任务。':'没有排队任务。'}</p>${notice}`;
  // The full queue lives in Tasks; here only the next few are shown.
  const more=rows.length-QUEUE_PREVIEW;
  return `<ol class="resource-queue-list">${rows.slice(0,QUEUE_PREVIEW).map((task,index)=>{
    const rank=Number.isInteger(task.priority)?task.priority:({idle:0,P1:1,normal:2,P3:3,high:4})[task.priority],cards=task.gpuCount??task.gpu_count??task.cards;
    return `<li class="resource-queue-row" data-resource-queue-row><span>${index+1}. ${esc(task.name||task.id||'未命名任务')}</span><span>${rank==null?'优先级未知':'P'+rank} · ${task.cpu_only===true||task.cpuOnly===true?'仅 CPU':(known(cards)?cards:'未知')+' 张'}</span></li>`;
  }).join('')}</ol>${more>0?`<a class="resource-queue-more" href="#jobs">还有 ${more} 个排队 · 在任务里看全部</a>`:''}${notice}`;
}
// Monitoring, process evidence and scheduler admission are independent. A
// measured memory level never proves that the scheduler can start a task.
export function resourceServerView(machine,{limits={},snapshot,admin=false,production=false,maintenance}={}){
  const quota=known(limits[machine.id])?limits[machine.id]:0;
  const hosts=(snapshot?.hosts||[]).filter(host=>host.id===machine.id),host=hosts.length===1?hosts[0]:null;
  const masked=host?.displayMasked===true;
  const observed=production===true&&host?.reachable===true&&(masked||snapshot?.stale===false||host.samplingStale===true);
  const fresh=observed&&(masked||snapshot?.stale===false&&host.samplingStale!==true);
  const count=Number.isSafeInteger(machine.cards)&&machine.cards>0&&machine.cards<=64?machine.cards:0;
  const raw=Array.isArray(host?.gpus)?host.gpus:[];
  const validInventory=count>0&&raw.every(gpu=>gpu&&Number.isSafeInteger(gpu.index)&&gpu.index>=0&&gpu.index<count)&&new Set(raw.map(gpu=>gpu.index)).size===raw.length;
  const gpus=observed&&validInventory?[...raw].sort((a,b)=>a.index-b.index):[];
  const complete=validInventory&&gpus.length===count;
  const processesComplete=fresh&&complete&&gpus.every(gpu=>gpu.processesAvailable===true&&Array.isArray(gpu.processes));
  const loans=borrowedTasks(host);
  const occupied=gpu=>gpu.processes.length>0||loans.some(task=>task.assignedGpuIndices.includes(gpu.index));
  const busy=processesComplete?gpus.filter(occupied).length:null;
  // A card in MIG mode takes no whole-card work: never counted as free.
  const split=processesComplete?gpus.filter(gpu=>gpu.mig?.enabled===true&&!occupied(gpu)).length:null;
  const status=masked?'任务中':!production?'暂无采集':observed&&!fresh?'上次采样 · '+clock(host.checkedAt):snapshot?.stale===true?'采集已过期':!fresh?'无法采集':host.gpuq?.observeOnly===true?'仅观察':host.gpuq?.health==='degraded'?'监控在线 · 调度异常':'监控在线';
  return {machine,quota,host,observed,fresh,count,gpus,loans,complete,validInventory,processesComplete,busy,split,status,checkedAt:host?.checkedAt||snapshot?.checkedAt,maintenance:maintenanceFor(maintenance,machine.id)};
}
function gpuLevel(gpu){return gpu&&known(gpu.memoryUsedMiB)&&known(gpu.memoryTotalMiB)&&gpu.memoryTotalMiB>0&&gpu.memoryUsedMiB<=gpu.memoryTotalMiB?gpu.memoryUsedMiB/gpu.memoryTotalMiB*100:null;}
function processEvidence(gpu,view){
  const list=Array.isArray(gpu?.processes)?gpu.processes:[],note=sliceCardNote(gpu,view.host)||migCardNote(gpu);
  if(!list.length&&gpu&&leasedJobs(view,gpu.index).length)return gpu.processesAvailable?'已分配 · 暂未采到进程':'已分配 · 进程占用未确认';
  if(gpu?.available&&cardState(gpu,view,new Set())==='free')return '空闲';
  const evidence=list.length?`${list.length} 个已采集进程`:view.fresh&&view.validInventory&&gpu?.processesAvailable===true&&Array.isArray(gpu.processes)?'暂未采到进程':'进程占用未确认';
  return note?(list.length?note+' · '+evidence:note):evidence;
}
function holdsCard(job,index){
  return !job.gpu_release&&job.assigned_gpu_indices?.includes(index);
}
function leasedJobs(view,index){
  const scheduler=view.host?.gpuq;
  if(!view.fresh||!view.validInventory||view.host.metricsOnly||!scheduler?.connected)return [];
  return (scheduler.jobs||[]).filter(job=>holdsCard(job,index));
}
export function cardState(gpu,view,mine){
  if(!view.fresh||!view.validInventory||!gpu)return 'unknown';
  const issue=view.host?.gpuq?.health==='degraded'?view.host.gpuq.healthIssue:null;
  if(issue?.kind==='managed-gpu-missing'&&Array.isArray(issue.indices)&&issue.indices.includes(gpu.index))return 'unknown';
  const loans=loansOn(view,gpu.index);
  if(loans.length)return gpu.mig?.enabled||loans.some(task=>task.slice)?'split':'used';
  if(gpu.processesAvailable!==true||!Array.isArray(gpu.processes)||!gpu.available&&gpuLevel(gpu)===null)return 'unknown';
  if(gpu.mig?.enabled===true)return 'split';
  if(!gpu.processes.length){
    const scheduler=view.host?.gpuq;
    if((scheduler?.jobs||[]).some(job=>holdsCard(job,gpu.index)))return 'used';
    if(view.host?.metricsOnly)return gpu.available?'free':'unknown';
    if(!scheduler?.connected||scheduler.health!=='ok'||scheduler.observeOnly===true)return 'unknown';
    return scheduler.schedulableIndices?.includes(gpu.index)?'free':'unknown';
  }
  return gpu.processes.every(process=>process.task&&mine.has(process.task.id))?'mine':'used';
}
// One card as the new-task sheet shows it: the state and memory read the same way as this page, and who uses it.
export function cardReading(view,index,mine){
  const gpu=view.gpus.find(row=>row.index===index),tasks=cardTasks(gpu,view,index);
  const state=cardState(gpu,view,mine),level=state==='unknown'?null:gpuLevel(gpu),task=tasks[0];
  const loans=tasks.filter(t=>t.source==='borrowed');
  return {state,lent:state!=='unknown'&&gpu?.lent===true,...(loans.length?{loans,reclaimable:state==='used'&&!!gpu.reclaimable}:{}),memory:level===null?null:{used:gpu.memoryUsedMiB/1024,total:gpu.memoryTotalMiB/1024},who:task&&['used','split'].includes(state)?nativeOwnerLabel(task)||task.submitter?.name||task.submitter?.username||'':''};
}
function gpuTaskSummary(tasks,mine,view,index){
  const loans=tasks.filter(task=>task.source==='borrowed');
  if(loans.length)return loans.map(task=>'<span>'+esc(borrowedText(task,borrowedReadings(view.host,task,index)))+'</span>').join('')+'<span>'+loanHint(view.fresh)+'</span>';
  const task=tasks[0],submitter=nativeOwnerLabel(task)||task.submitter?.name||task.submitter?.username||'未知提交者';
  return `<strong title="${esc(task.name)}">${esc(task.name)}</strong><span title="${esc(submitter)}">${esc(submitter)}${mine.has(task.id)?' · 我':''}</span>${tasks.length>1?`<span>另 ${tasks.length-1} 个任务 · 详见进程</span>`:''}`;
}
const WORDS={mine:'我的',used:'在用',free:'空闲',unknown:'未知'};
// A card's size is written one way on the whole page: as measured, or else from the server list, in GiB like every reading.
function cardSize({gpus,machine}){
  const total=gpus[0]?.memoryTotalMiB,size=known(total)&&total>0&&gpus.every(gpu=>gpu.memoryTotalMiB===total)?total/1024:parseFloat(machine.memory),whole=Math.round(size);
  return size>0?(Math.abs(size-whole)<.25?whole:size.toFixed(1))+' GiB':'';
}
// One strip per server. Every card is a button that shows the chosen metric
// with its unit and, in words, what is on it; fills are scaled, never resized.
function towers(view,mine,{selectedGPU=null,metricMode='memory'}={}){
  const byIndex=new Map(view.gpus.map(gpu=>[gpu.index,gpu])),slices=hostSlices(view.host),id=view.machine.id;
  return `<div class="resource-towers" data-resource-towers="${esc(id)}" data-resource-card-count="${view.count}" role="group" aria-label="${esc(id)} 每张显卡的${metricMode==='utilization'?'利用率':'显存'}">${Array.from({length:view.count},(_,index)=>{
    const gpu=byIndex.get(index),memory=gpuLevel(gpu),util=known(gpu?.utilization)&&gpu.utilization<=100?gpu.utilization:null,value=metricMode==='utilization'?util:memory;
    // A MIG card has no whole-card utilization; it still shows as split.
    const tasks=cardTasks(gpu,view,index),loan=tasks.some(t=>t.source==='borrowed');
    const state=value===null&&!loan&&!gpu?.available&&gpu?.mig?.enabled!==true?'unknown':cardState(gpu,view,mine),chosen=index===selectedGPU;
    // Only colour memory backed by this user's linked process evidence. GPU
    // utilization has no per-process attribution in the monitor response.
    const ownMemory=(gpu?.processes||[]).filter(p=>p.task&&mine.has(p.task.id)).reduce((sum,p)=>sum+(known(p.memoryUsedMiB)?p.memoryUsedMiB:0),0);
    const own=state==='mine'?100:metricMode==='memory'&&known(gpu?.memoryUsedMiB)&&gpu.memoryUsedMiB>0?Math.min(100,ownMemory/gpu.memoryUsedMiB*100):0;
    const kind=state!=='unknown'&&gpu?.lent===true?state+' lent':state;
    const label=!gpu?'占用未知':view.host?.metricsOnly&&gpu.available&&state==='free'?'空闲':`显存 ${gib(gpu.memoryUsedMiB)} / ${gib(gpu.memoryTotalMiB)} GiB · 利用率 ${metric(gpu.utilization,'%')} · ${state==='unknown'?'占用未知':processEvidence(gpu,view)}${tasks.map(task=>' · '+(task.name||task.id)+' · '+(mine.has(task.id)?'我':nativeOwnerLabel(task)||task.submitter?.name||'未知提交者')).join('')}`;
    const free=slices.filter(slice=>slice.card===index&&slice.state==='free').length;
    const word=loan&&state!=='unknown'?(state==='split'?'半卡借用':'借用'):state==='split'?'半卡'+(free?` · ${free} 空`:''):state==='free'&&view.maintenance?'空闲 · 暂停':view.host?.displayMasked&&state==='used'?'使用中':WORDS[state];
    const reading=state==='unknown'?'未知':metricMode==='utilization'?(util===null?'—':`${util}<small>%</small>`):known(gpu?.memoryUsedMiB)?`${gib(gpu.memoryUsedMiB)}<small>GiB</small>`:'—';
    const fill=value===null?'':`<i class="resource-fill" data-resource-level="${value}" data-resource-sample="${esc(view.checkedAt)}" data-resource-fill-key="${esc(id)}:${index}:${metricMode}" data-resource-confirmed="${state!=='unknown'}" aria-hidden="true"><svg viewBox="0 0 100 100" preserveAspectRatio="none"><rect class="resource-fill-own" width="${own}" height="100"/></svg></i><i class="resource-previous" hidden aria-hidden="true"></i><i class="resource-delta" aria-hidden="true"></i><i class="resource-sample-edge" aria-hidden="true"></i>`;
    return `<button type="button" class="resource-tower ${kind}${chosen?' selected':''}" data-resource-card="${index}" data-resource-server="${esc(id)}" aria-pressed="${chosen}" aria-label="查看 GPU ${index} · ${loan?'借用 · ':''}${esc(label)}"><span class="resource-bay-label" aria-hidden="true">${String(index).padStart(2,'0')}</span><span class="resource-tower-bar ${kind}${state==='split'&&free?' half':''}" role="img" aria-label="GPU ${index} · ${esc(label)}">${fill}</span><span class="resource-bay-value" aria-hidden="true">${reading}</span><span class="resource-bay-word" aria-hidden="true">${esc(word)}</span><i class="resource-ring" aria-hidden="true"></i></button>`;
  }).join('')}</div>`;
}
// A loan can still hold its lease before CUDA starts or while descendants drain.
function cardTasks(gpu,view,index){
  const processes=(gpu?.processes||[]).map(p=>p.task).filter(Boolean);
  // A confirmed allocation counts even before the task creates a GPU context.
  // Never infer who owns an unattributed process from the card it is on.
  const ids=new Set(gpu?leasedJobs(view,index).map(job=>job.id).filter(Boolean):[]);
  const leased=ids.size&&Array.isArray(view.host?.tasks)?view.host.tasks.filter(t=>ids.has(t.nodeJobId)&&!JOB_TERMINAL.has(t.state)&&!t.gpuRelease):[];
  return [...new Map([...loansOn(view,index),...processes,...leased].map(t=>[t.id,t])).values()];
}
function gpuFacts(view,index,mine){
  const gpu=view.gpus.find(row=>row.index===index),tasks=cardTasks(gpu,view,index);
  return {gpu,tasks,owner:tasks.length?gpuTaskSummary(tasks,mine,view,index):processEvidence(gpu,view)};
}
const diskBytes=value=>known(value)?transferBytes(value):'未知';
function disksHTML(view){
  const disks=[];
  // The monitor reports configured data mounts. Do not manufacture a second
  // disk from the GPU model or duplicate one filesystem when it is identified.
  if(view.observed)for(const disk of view.host?.disks||[]){
    if(disks.some(row=>disk.fs!=null&&disk.fs!==''&&row.fs===disk.fs||disk.mountPoint&&row.mountPoint===disk.mountPoint))continue;
    disks.push(disk);
  }
  return `<section class="resource-disks" aria-label="数据盘"><h3>${disks.length===1?'数据盘':disks.length?disks.length+' 块数据盘':'数据盘'}</h3>${disks.length?disks.map(disk=>{
    const label=diskLabel(disk);
    const measured=view.fresh&&known(disk.usedBytes)&&known(disk.availableBytes)&&known(disk.totalBytes)&&disk.totalBytes>0,low=measured&&disk.availableBytes<64*1024**3;
    const usage=measured?disk.usedBytes/disk.totalBytes:0;
    return `<div class="resource-disk ${measured?'measured':'unknown'}${low||usage>=.9?' low':''}${usage>=.95?' urgent':''}"><div class="resource-disk-label">${esc(label)}<span>${view.fresh?'':'上次采样 · '}可用 ${diskBytes(measured?disk.availableBytes:null)} / ${diskBytes(measured?disk.totalBytes:null)}</span></div><div class="resource-disk-bar" role="img" aria-label="${esc(label)} · 已用 ${diskBytes(measured?disk.usedBytes:null)} · 可用 ${diskBytes(measured?disk.availableBytes:null)}">${measured?`<i data-resource-disk-level="${Math.min(100,disk.usedBytes/disk.totalBytes*100)}"></i>`:''}</div>${low?'<p>空间不足，低于 64 GiB</p>':usage>=.9?`<p>已用 ${(usage*100).toFixed(1)}%，请及时备份并清理</p>`:''}</div>`;
  }).join(''):'<p class="muted">数据盘读数未知</p>'}</section>`;
}
// A reading: label, value and unit. Unknown is a hatched 「未知」, not-applicable a 「—」, never 0.
function readout(label,value,unit='',under=''){
  const shown=value===null?'<span class="resource-unknown"><span>未知</span></span>':value==='—'?'<span class="resource-na" aria-label="不适用">—</span>':`<span class="resource-num">${esc(value)}</span>${unit?` <small>${esc(unit)}</small>`:''}`;
  return `<div><dt>${label}</dt><dd class="resource-ro-v">${shown}</dd>${under&&under!=='<small></small>'?`<dd class="resource-ro-t">${under}</dd>`:''}</div>`;
}
// Band gauge: the script sets --p through CSSOM and the fill is scaled with transform.
function tape(fraction,label){
  const p=Math.max(0,Math.min(1,fraction));
  return `<span class="resource-tape" role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(p*100)}" data-resource-tape="${p.toFixed(3)}"><i></i></span>`;
}
// Temperature and power come from the node probe; a card that did not report them says 「未知」.
function cardReadouts(gpu,view){
  const util=known(gpu?.utilization)&&gpu.utilization<=100?gpu.utilization:null,used=gpu?.memoryUsedMiB,total=gpu?.memoryTotalMiB,temp=gpu?.temperatureC,draw=gpu?.powerDrawW,limit=gpu?.powerLimitW;
  const memory=known(used)&&known(total)&&total>0&&used<=total,capped=known(draw)&&known(limit)&&limit>0;
  return `<dl class="resource-card-metrics${view.fresh?'':' stale'}">${[
    gpu?.mig?.enabled===true&&util===null?readout('利用率','—','','<small>MIG 卡没有整卡利用率</small>'):readout('利用率',util===null?null:String(util),'%',util===null?'':tape(util/100,'利用率')),
    readout('显存',memory?gib(used):null,memory?`/ ${gib(total)} GiB`:'',memory?tape(used/total,'显存占用'):''),
    readout('温度',known(temp)?String(Math.round(temp)):null,'°C',known(temp)?`<small class="mono">采样 ${clock(view.checkedAt,true)}</small>`:''),
    readout('功率',known(draw)?String(Math.round(draw)):null,capped?`/ ${Math.round(limit)} W`:'W',capped?tape(draw/limit,'功率'):'')].join('')}</dl>`;
}
function selectedDetail(view,{admin,mine,production,index,idPrefix='',usable=[]},jobs){
  const m=view.machine,h=view.host,{gpu,tasks,owner}=gpuFacts(view,index,mine),state=cardState(gpu,view,mine);
  const redacted=h?.metricsOnly&&gpu?.available;
  // The team can select a card it can reclaim just as it can a free one.
  const startHere=(state==='free'||state==='used'&&gpu.reclaimable)&&!view.maintenance&&usable.includes(m.id);
  const job=tasks.map(task=>task.source==='portal'&&jobs.get(task.id)).find(Boolean);
  const action=startHere?`<button type="button" class="button primary resource-use-card" data-new-job-server="${esc(m.id)}" data-new-job-gpu="${index}">用这张卡新建任务</button>`:job?`<a class="button quiet resource-open-job" href="#jobs/${encodeURIComponent(job.id)}">打开任务 →</a>`:'';
  const warning=!production?'演示模式，无真实采集。':!view.observed?'状态未知，请稍后刷新。':!view.fresh?'上次采样 · '+clock(view.checkedAt):!view.validInventory?'卡号异常，请刷新。':!view.complete?`已采集 ${view.gpus.length} / ${view.count} 张`:'',issue=view.fresh&&h?.gpuq?.health==='degraded'?h.gpuq.healthIssue:null;
  const diagnosis=issue?.kind==='managed-gpu-missing'?'部分 GPU 不可用；调度状态异常。':view.fresh&&h?.gpuq?.health==='degraded'?'调度状态异常；不能据此判断任务可启动。':'';
  return `<div class="fold" data-key="detail" data-fold="${esc(m.id)}"><section class="resource-detail" id="${esc(idPrefix)}resource-detail" data-resource-selected="${esc(m.id)}" aria-labelledby="${esc(idPrefix)}resource-selected-title"><header class="resource-detail-head"><p>选中卡位</p><h3 id="${esc(idPrefix)}resource-selected-title">${serverIdHTML(m.id)}<span class="resource-gpu-number">· GPU ${index}</span></h3><p class="resource-gpu-model">${esc(gpu?.model||m.model)}</p><button type="button" class="button quiet resource-collapse" data-resource-collapse>收起</button></header>${warning||diagnosis?`<p class="monitor-warning">${esc([warning,diagnosis].filter(Boolean).join(' · '))}</p>`:''}<article class="resource-gpu ${state}" data-resource-gpu="${index}">${redacted?'':cardReadouts(gpu,view)}<div class="resource-gpu-who"><div class="resource-gpu-owner">${owner}</div>${action}</div></article>${redacted?'':gpu?processList(gpu,admin,`${m.id}:${index}`,jobs,h?.metricsOnly):'<p class="monitor-empty">这张显卡的读数未知，请稍后刷新。</p>'}${h?.metricsOnly?'':`<div class="resource-below">${disksHTML(view)}<section class="resource-queue" aria-label="这台的队列"><h3>这台的队列</h3>${queue(view)}</section></div>`}</section></div>`;
}
// One row per server: name, spec and sampling; why its cards are not free; its
// card strip; free and queued counts. The chosen card's readings open under it.
const scheduler=(view,production)=>!production||!view.fresh||view.host?.metricsOnly||view.host?.displayMasked?'':view.host.gpuq?.observeOnly?'仅观察':view.host.gpuq?.connected!==true?'训练连接不可用':view.host.gpuq?.health==='degraded'?'调度异常':'';
function serverRow(view,{open,mine,metricMode,chosen,index,detail,production,idPrefix}){
  const m=view.machine,totals=resourceTotals([view],{mine}),reading=queuedTasks(view);
  const status=[...new Set([view.status,scheduler(view,production)].filter(Boolean))].join(' · ');
  const tag=open?'':'<span class="resource-closed">未开通</span>';
  // Nothing out of the ordinary: the live dot says it, the words stay for a screen reader.
  const calm=open&&status==='监控在线';
  const free=!open?readout('使用中',totals.busy===null?null:String(totals.busy),`/ ${view.count} 张`,'<small>未开通 · 不计入合计</small>'):view.maintenance?readout('空闲','—','','<small>维护中不接新任务</small>')
    :readout('空闲',totals.free===null?null:String(totals.free),`/ ${view.count} 张`,`<small>${totals.free===null?'':returnable(totals)||(totals.unknown?`另 ${totals.unknown} 张未知`:'')}</small>`);
  const queued=!open||view.host?.displayMasked||view.host?.metricsOnly||reading&&!reading.waiting.length&&!reading.unconfirmed?'':readout('排队',reading===null?null:String(reading.waiting.length),'个',reading?.unconfirmed?`<small>另 ${reading.unconfirmed} 项待核对</small>`:'');
  return `<article class="resource-row${chosen?' selected':''}${open?'':' closed'}${view.maintenance?' maintenance':''}${open&&totals.free===null?' unread':''}" data-resource-machine="${esc(m.id)}"><div class="resource-row-id"><h2 class="resource-identity"><button type="button" class="resource-select" data-resource-select="${esc(m.id)}" aria-expanded="${chosen}"${chosen?` aria-controls="${esc(idPrefix)}resource-detail"`:''} aria-label="${esc(m.id)} · ${chosen?'收起':'展开'}卡位读数">${serverIdHTML(m.id)}<span class="resource-swap-arrow" aria-hidden="true">→</span></button></h2><p class="resource-spec">${view.fresh?`<i class="resource-live" data-resource-live="${esc(view.checkedAt||'')}" aria-hidden="true"></i>`:''}<span>${m.cards} × ${esc(m.model)} · ${esc(cardSize(view)||'显存未知')}</span></p><p class="${calm?'sr-only':'resource-state'}"><span class="resource-status">${tag}${esc(status)}</span>${view.observed&&view.checkedAt?`<span class="mono">采样 ${clock(view.checkedAt,true)}</span>`:''}</p></div>${rowBand(view,open,production)}${towers(view,mine,{selectedGPU:chosen?index:null,metricMode})}<dl class="resource-row-stats">${free}${queued}</dl>${chosen?detail:''}</article>`;
}
// The horizon: every card of every server as one mark on a planet's limb, grouped by server in the order of the
// rows below, so the first screen already shows where a card is free. The marks repeat the bays' states and are
// decorative; the button under each group names the server, says what it offers and jumps to its row.
// Places are fractions of the arc's width (-.5 to .5), handed to CSS through CSSOM. Each button also carries what CSS
// needs to give a small server the room its neighbours do not use for their names: distances to both, and their letters.
// A card never gets less than ARC_SLOT pixels and a server never less than ARC_ROOM: what does not fit then is turned to (turn-ui.js).
const ARC_GAP=1.6,ARC_MIN=4,ARC_FILL=24,ARC_SLOT=13,ARC_ROOM=104;
function arcSize(view,width){
  const total=Number(view.querySelector('[data-arc-cards]')?.dataset.arcCards)||1,slot=width<720?11:ARC_SLOT;
  const fit=[...view.querySelectorAll('.sky-place')].reduce((sum,{dataset})=>sum+Math.max((dataset.to-dataset.from)*total*slot,ARC_ROOM),0);
  return {fit,full:total*(width<720?slot:slot+1)};
}
function horizon(views,{mine,open,jump,size,selected,production}){
  const spans=views.map(view=>Math.max(view.count,ARC_MIN)),used=spans.reduce((sum,span)=>sum+span,0)+ARC_GAP*(views.length-1),total=Math.max(used,ARC_FILL);
  // A small fleet gathers at the top of the arc instead of spreading thin across it.
  let from=(total-used)/2;const marks=[],buttons=[];
  // Letters a button needs, in monospace widths: the name, or the line under it where a Chinese character takes two.
  const letters=views.map(view=>Math.max([...view.machine.id].length,[...jump(view)+size(view)].reduce((sum,char)=>sum+(char>'\u2e80'?2:1),0)));
  const cell=span=>(span+ARC_GAP)/2/total,vars=values=>esc(Object.entries(values).map(([key,value])=>key+':'+(+value.toFixed(5))).join(';'));
  for(const [order,view] of views.entries()){
    const span=spans[order],at=unit=>((from+unit)/total-.5).toFixed(5),lead=(span-view.count)/2,{free,unknown}=resourceTotals([view],{mine}),cards=[];
    const note=!open(view)?'':view.maintenance?'维护':free===null||unknown?'未知':/异常|不可用/.test(scheduler(view,production))?'异常':'';
    for(let index=0;index<view.count;index++){
      const state=cardState(view.gpus.find(gpu=>gpu.index===index),view,mine),lent=state!=='unknown'&&view.gpus.find(gpu=>gpu.index===index)?.lent===true;
      cards.push(`<i class="${!open(view)?'closed '+state:state==='free'&&view.maintenance?'pause':state+(lent?' lent':'')}" data-card="${esc(view.machine.id)}:${index}" data-x="${at(lead+index+.5)}"></i>`);
    }
    marks.push(`<div class="sky-place" data-key="${esc(view.machine.id)}" data-from="${at(-ARC_GAP/2)}" data-to="${at(span+ARC_GAP/2)}" data-need="${Math.min(150,Math.round(Math.max([...view.machine.id].length*7.2,size(view)?98:52)))}" data-note="${note}">${cards.join('')}</div>`);
    buttons.push(`<button type="button" data-resource-jump="${esc(view.machine.id)}" data-arc="${vars({x:+at(span/2),w:span/total,n:letters[order],c:cell(span),
      // At either end the page margin is free too.
      l:order?cell(span)+cell(spans[order-1]):(from+span/2)/total,ln:order?letters[order-1]:-8,r:order<views.length-1?cell(span)+cell(spans[order+1]):1-(from+span/2)/total,rn:order<views.length-1?letters[order+1]:-8})}"${view===selected?' aria-current="true"':''}>${serverIdHTML(view.machine.id)}<span>${jump(view)}<span class="resource-jump-size">${size(view)}</span></span></button>`);
    from+=span+ARC_GAP;
  }
  return `<div class="sky-window"><div class="resource-arc" data-arc-cards="${total.toFixed(2)}" aria-hidden="true">${marks.join('')}</div></div><nav class="resource-switch" aria-label="跳到服务器">${buttons.join('')}</nav>`;
}
export function resourceCards({machines=[],limits={},snapshot,admin=false,management=admin,production=false,maintenance,selectedMachine,selectedGPU=0,idPrefix='',userId,jobs=[],metricMode='memory',usable=[]}={}){
  const views=machines.map(machine=>resourceServerView(machine,{limits,snapshot,admin,production,maintenance}));
  if(!views.length)return '<div class="monitor-empty">暂无服务器，请联系管理员。<button type="button" class="button" data-resource-contact>去协作区</button></div>';
  // No choice given opens the first server; null keeps every server folded.
  const selected=selectedMachine===null?null:views.find(view=>view.machine.id===selectedMachine)||views[0];
  const jobsById=new Map(jobs.map(job=>[job.id,job])),mine=new Set(jobs.filter(job=>userId&&job.userId===userId).map(job=>job.id));
  const index=selected&&Number.isSafeInteger(selectedGPU)&&selectedGPU>=0&&selectedGPU<selected.count?selectedGPU:0,open=view=>usable.includes(view.machine.id);
  // One button per server: under its marks on the horizon, or a strip to swipe on phones; it says why a server offers nothing.
  const jump=view=>{const totals=resourceTotals([view],{mine});return !open(view)?'未开通':view.maintenance?'‖ 维护':totals.free===null?'未知':'空闲 '+totals.free;};
  const size=view=>open(view)&&cardSize(view)?' · '+cardSize(view):'';
  return `${horizon(views,{mine,open,jump,size,selected,production})}<nav class="resource-strip" aria-label="服务器一览">${stripHTML(views,{mine,open,jump})}</nav>${views.map(view=>serverRow(view,{open:open(view),mine,metricMode,chosen:view===selected,index,production,idPrefix,
    detail:view===selected?selectedDetail(view,{admin:management,mine,production,index,idPrefix,usable},jobsById):''})).join('')}`;
}
export function monitorSummary(snapshot,production){
  if(!production)return '演示模式';
  if(!snapshot?.checkedAt)return '暂无采集';
  const samples=(snapshot.hosts||[]).filter(host=>host.gpus?.length);
  if(samples.length&&samples.every(host=>host.samplingStale))return '上次采样 · '+clock(samples.map(host=>host.checkedAt).sort().at(-1));
  return snapshot.stale?'采集已过期':'更新于 '+clock(snapshot.checkedAt);
}

// Where the cards that cannot be read are: a whole server, or single cards.
function unknownWhere(views,mine){
  const where=views.map(view=>{
    const cards=Array.from({length:view.count},(_,index)=>index).filter(index=>cardState(view.gpus.find(gpu=>gpu.index===index),view,mine)==='unknown');
    return !cards.length?'':cards.length===view.count?view.machine.id+' 整台':`${view.machine.id} GPU ${cards.join('、')}`;
  }).filter(Boolean);
  return where.slice(0,2).join(' · ')+(where.length>2?` 等 ${where.length} 台`:'');
}
const SUMMARY=[['free','空闲 GPU','张'],['busy','使用中','张'],['unknown','读数未知','张'],['queued','排队','个']];
const LEGEND=[['mine','我的'],['used','在用'],['free','空闲'],['split','半卡 MIG'],['lent','借用'],['unknown','未知'],['pause','维护'],['closed','未开通 · 匿名']];
// The horizon laid flat: once it has scrolled away, one line under the top bar keeps the free count and every card in
// view. Each group goes to its server; the count goes back up. It repeats the page, so it is a shortcut, not a new list.
function stripHTML(views,{mine,open,jump}){
  return `<button type="button" class="resource-strip-top" data-strip-top aria-label="回到页首">${views.some(open)?'<b class="resource-num" data-strip-free></b><span>空闲</span>':'<span>回页首</span>'}</button>`+views.map(view=>`<button type="button" data-strip-jump="${esc(view.machine.id)}"><span class="resource-ticks" aria-hidden="true">${Array.from({length:view.count},(_,index)=>{
    const gpu=view.gpus.find(row=>row.index===index),state=cardState(gpu,view,mine);
    return `<i class="${!open(view)?'closed':state==='free'&&view.maintenance?'pause':state}${state!=='unknown'&&gpu?.lent?' lent':''}" data-card="${esc(view.machine.id)}:${index}"></i>`;}).join('')}</span>${serverIdHTML(view.machine.id)}<b${/^空闲 /.test(jump(view))?'':' class="word"'}>${jump(view).replace(/^空闲 /,'')}</b></button>`).join('');
}
export function resourcesUI(store,{machines,getPage,navigate}){
  const grid=document.querySelector('#machine-grid');
  document.querySelector('#resource-summary').hidden=true;document.querySelector('#monitor-status').hidden=true;
  const summary=document.createElement('div');summary.className='resource-summary';summary.hidden=true;
  summary.innerHTML=`<dl aria-label="平台显卡与排队任务">${SUMMARY.map(([key,label,unit])=>`<div><dt>${label}</dt><dd class="resource-ro-v"><span class="resource-num" data-summary="${key}">未知</span> <small>${unit}</small></dd><dd class="resource-ro-t" data-summary-note="${key}"></dd></div>`).join('')}</dl><div class="resource-horizon"><i class="resource-limb" aria-hidden="true"></i></div><div class="resource-summary-note"><span data-summary-excluded></span><span class="mono" data-summary-sample></span>${info('totals','了解合计口径',help.totals)}</div>`;
  document.querySelector('.heading-actions').append(summary);
  const chrome=document.createElement('div');chrome.className='resource-chrome';chrome.hidden=true;
  chrome.innerHTML=`<div class="resource-rule"><h2>服务器与卡位</h2><span class="mono" data-resource-rule-meta></span></div><div class="resource-tools"><div class="resource-metric-switch" role="group" aria-label="卡位读数"><button type="button" data-resource-metric="memory" aria-pressed="true">显存</button><button type="button" data-resource-metric="utilization" aria-pressed="false">利用率</button></div>${info('memory','了解卡位读数',help.memory+help.sample)}<ul class="resource-legend" aria-label="图例">${LEGEND.map(([key,label])=>`<li data-legend="${key}"><i class="resource-swatch ${key}" aria-hidden="true"></i>${label}</li>`).join('')}</ul></div>`;
  grid.before(chrome);
  let actor=null,selected=null,metricMode='memory',resourceHTML='',levels=new Map(),arriving=true,seen=new Map(),pulse=new Map(),freeWas='',lit=null,spy=null,spots=null;const expanded=new Map(),selectedGPUs=new Map();
  const identity=()=>store.principal?store.principal.userId+'|'+store.principal.role:null;
  const turn=turner(summary.querySelector('.resource-horizon'),{size:width=>arcSize(summary,width),turned:()=>{spots=null;}});
  const row=id=>grid.querySelector(`[data-resource-machine="${CSS.escape(id)}"]`);
  function applyMeasurements(){
    const nextLevels=new Map(),moved=[],visible=getPage()==='resources'&&!document.hidden,still=reducedMotion();
    for(const towers of grid.querySelectorAll('[data-resource-card-count]'))towers.style.setProperty('--gpu-count',String(Math.max(8,Number(towers.dataset.resourceCardCount)||1)));
    for(const mark of summary.querySelectorAll('[data-arc]'))for(const pair of mark.dataset.arc.split(';')){const [key,value]=pair.split(':');mark.style.setProperty('--'+key,value);}
    for(const arc of summary.querySelectorAll('[data-arc-cards]'))arc.style.setProperty('--cards',arc.dataset.arcCards);
    for(const disk of grid.querySelectorAll('[data-resource-disk-level]'))disk.style.setProperty('--p',String(Number(disk.dataset.resourceDiskLevel)/100));
    for(const tape of grid.querySelectorAll('[data-resource-tape]'))tape.style.setProperty('--p',tape.dataset.resourceTape);
    for(const fill of grid.querySelectorAll('[data-resource-level]')){
      const value=Number(fill.dataset.resourceLevel),key=fill.dataset.resourceFillKey,sample=fill.dataset.resourceSample,confirmed=fill.dataset.resourceConfirmed==='true',previous=levels.get(key);
      const newSample=Number.isFinite(Date.parse(sample))&&Date.parse(sample)>Date.parse(previous?.sample),trusted=confirmed&&previous?.confirmed,prior=trusted?newSample?previous.value:sample===previous.sample?previous.prior:null:null;
      fill.style.setProperty('--m',String(value/100));fill.parentElement.style.setProperty('--m',String(value/100));nextLevels.set(key,{value,sample,confirmed,prior});
      const line=fill.parentElement.querySelector('.resource-previous'),delta=fill.parentElement.querySelector('.resource-delta'),edge=fill.parentElement.querySelector('.resource-sample-edge');
      if(line){line.hidden=prior===null||prior===undefined;if(!line.hidden)line.style.bottom=prior+'%';}
      if(visible&&trusted&&newSample&&value!==previous.value)moved.push({fill,value,was:previous.value,delta,edge});
    }
    // Everything is written first and measured once: asking for a box between two writes made the browser restyle the page for every card.
    for(const {fill,value,was,delta,edge} of moved.filter(({fill})=>fill.getClientRects().length)){
        fill.animate(still?[{opacity:.6},{opacity:1}]:[{transform:`scaleY(${was/100})`},{transform:`scaleY(${value/100})`}],{duration:still?0:420,easing:'cubic-bezier(.16,1,.3,1)'});
        if(!still&&delta&&edge){delta.style.bottom=Math.min(value,was)+'%';delta.style.height=Math.abs(value-was)+'%';edge.style.bottom=value+'%';for(const element of [delta,edge])element.animate([{opacity:0},{opacity:element===edge?1:.45,offset:.2},{opacity:0}],{duration:420,easing:'cubic-bezier(.2,0,0,1)'});}
    }
    levels=nextLevels;
  }
  // What moved since this page was last looked at. A card that came free rises and its beam lights; one that was taken
  // settles; a reading that was lost flickers out without moving, because nobody knows where it went. A new sample
  // lights each server's dot once: when samples stop, so does the pulse. A hidden page plays nothing and catches up later.
  function playChanges(){
    if(getPage()!=='resources'||document.hidden)return;
    const still=reducedMotion(),now=new Map(),beats=new Map(),moved=[];
    for(const mark of summary.querySelectorAll('.resource-arc i')){
      const key=mark.dataset.card,state=mark.className,was=seen.get(key);now.set(key,state);
      if(!still&&was!==undefined&&was!==state)moved.push({mark,key,state,was,place:getComputedStyle(mark).transform});
    }
    for(const {mark,key,state,was,place} of moved){
      if(state==='unknown'){mark.animate([{opacity:1},{opacity:.2},{opacity:.8},{opacity:.15},{opacity:1}],{duration:700,easing:'steps(1,end)'});continue;}
      if(was==='unknown'){mark.animate([{opacity:.2},{opacity:1}],GLOW);continue;}
      const up=/^(free|mine)/.test(state)&&!/^(free|mine)/.test(was),bay=bayOf(key);
      mark.animate([{transform:`${place} scaleY(${up?.4:/^(free|mine)/.test(state)?1:2.4})`},{transform:place}],RISE);
      if(state.startsWith('free')){mark.animate([{transform:'scaleY(0)',opacity:0},{transform:'none',opacity:.55}],{duration:700,easing:RISE.easing,delay:160,fill:'backwards',pseudoElement:'::before'});bay?.animate([{transform:'scale(.9)',opacity:0},{transform:'none',opacity:1}],{...RISE,pseudoElement:'::before'});}
      else glow(mark);
    }
    seen=now;
    for(const dot of grid.querySelectorAll('[data-resource-live]')){
      const id=dot.closest('[data-resource-machine]').dataset.resourceMachine,sample=dot.dataset.resourceLive;beats.set(id,sample);
      if(!still&&pulse.has(id)&&pulse.get(id)!==sample)dot.animate([{transform:'none',opacity:.7},{transform:'scale(3.4)',opacity:0}],{...GLOW,pseudoElement:'::after'});
    }
    if(!still&&[...beats].some(([id,sample])=>pulse.has(id)&&pulse.get(id)!==sample))summary.querySelector('[data-summary-sample]').animate([{opacity:.35},{opacity:1}],GLOW);
    pulse=beats;
  }
  const glow=node=>node?.animate([{opacity:1},{opacity:0}],{...GLOW,pseudoElement:'::after'});
  const bayOf=key=>{const cut=key.lastIndexOf(':');return grid.querySelector(`[data-resource-server="${CSS.escape(key.slice(0,cut))}"][data-resource-card="${key.slice(cut+1)}"]`);};
  // One card, three places: its mark on the horizon, its tick on the line, its bay. Pointing at one lights the others.
  function light(key){
    if(key===lit)return;lit=key;
    for(const part of [summary,grid])for(const node of part.querySelectorAll('.lit'))node.classList.remove('lit');
    for(const button of summary.querySelectorAll('[data-point]'))delete button.dataset.point;
    if(!key)return;
    for(const part of [summary,grid])for(const node of part.querySelectorAll(`[data-card="${CSS.escape(key)}"]`))node.classList.add('lit');
    bayOf(key)?.classList.add('lit');
  }
  // The marks are thinner than a pointer, so the nearest one to it is meant; the line under the server's name says which.
  function pointAt(event){
    if(event.pointerType!=='mouse')return;
    let best=null,near=14;
    spots??=[...summary.querySelectorAll('.resource-arc i')].filter(mark=>!mark.parentElement.style.opacity).map(mark=>[mark.dataset.card,mark.getBoundingClientRect()]);
    if(!summary.querySelector('.held'))for(const [key,box] of spots){const away=Math.abs(event.clientX-(box.left+box.right)/2);if(away<near&&event.clientY<box.bottom+4&&event.clientY>box.top-48){near=away;best=key;}}
    if(best===lit)return;light(best);summary.querySelector('.resource-horizon').classList.toggle('aimed',!!best);if(!best)return;
    const bay=bayOf(best),button=summary.querySelector(`[data-resource-jump="${CSS.escape(best.slice(0,best.lastIndexOf(':')))}"]`);
    if(bay&&button)button.dataset.point=`GPU ${best.slice(best.lastIndexOf(':')+1)} · ${bay.querySelector('.resource-bay-word').textContent}`;
  }
  for(const type of ['scroll','resize'])addEventListener(type,()=>{spots=null;},{passive:true});
  summary.addEventListener('pointermove',pointAt);summary.addEventListener('pointerleave',()=>{light(null);summary.querySelector('.resource-horizon').classList.remove('aimed');});
  for(const type of ['pointerover','focusin'])grid.addEventListener(type,event=>{
    const bay=event.target.closest('.resource-tower'),tick=event.pointerType!=='touch'&&event.target.closest('[data-card]');
    light(bay&&(type==='focusin'||event.pointerType==='mouse')?bay.dataset.resourceServer+':'+bay.dataset.resourceCard:tick?tick.dataset.card:null);
  });
  grid.addEventListener('pointerleave',()=>light(null));grid.addEventListener('focusout',()=>light(null));
  // The line comes in when the horizon has left under the top bar, and its current group follows the row being read.
  const bar=()=>parseFloat(getComputedStyle(document.documentElement.querySelector('.sb.root')||document.body).getPropertyValue('--topbar-height'))||64;
  if(globalThis.IntersectionObserver){
    // It hangs from the window only while nothing around it is on its way; until then it would drift along.
    let flat=false;const around=()=>{const moves=[];for(let at=grid;at;at=at.parentElement)moves.push(...at.getAnimations());return moves.map(motion=>motion.finished.catch(()=>{}));};
    new IntersectionObserver(async([entry])=>{if(!entry.boundingClientRect.height)return;const now=flat=!entry.isIntersecting&&entry.boundingClientRect.bottom<innerHeight/2;if(now)await Promise.all(around());if(now===flat)grid.classList.toggle('flat',flat);},{rootMargin:`-${bar()}px 0px 0px`}).observe(summary.querySelector('.resource-horizon'));
    spy=new IntersectionObserver(entries=>{
      for(const entry of entries)entry.target.classList.toggle('reading',entry.isIntersecting);
      const first=grid.querySelector('.resource-row.reading')?.dataset.resourceMachine;
      for(const button of grid.querySelectorAll('[data-strip-jump]'))if(button.dataset.stripJump===first)button.setAttribute('aria-current','true');else button.removeAttribute('aria-current');
    },{rootMargin:`-${bar()+64}px 0px -70% 0px`});
  }
  // A task was sent from here: its light flies to the cards it asked for, or to the server when no card was named.
  // It lights the place and nothing more; the mark turns solid only when a sample says so.
  document.addEventListener('sg-job-sent',event=>{
    if(getPage()!=='resources')return;
    const {machine,gpus=[],from}=event.detail,root=grid.classList.contains('flat')?grid.querySelector('.resource-strip'):summary;
    const named=gpus.map(index=>root.querySelector(`[data-card="${CSS.escape(machine+':'+index)}"]`)).filter(Boolean),server=root.querySelector(`[data-resource-jump="${CSS.escape(machine||'')}"] .server-id,[data-strip-jump="${CSS.escape(machine||'')}"] .server-id`),targets=named.length?named:[server].filter(Boolean);
    if(targets.length)event.detail.flight=turn.reveal(machine).then(()=>Promise.all(targets.map((node,index)=>new Promise(done=>setTimeout(()=>{const box=node.getBoundingClientRect();flyLight(from,{x:(box.left+box.right)/2,y:named.length?box.top:(box.top+box.bottom)/2}).then(flown=>{if(flown)glow(node);done();});},index*70)))));
  });
  function render(){
    if(actor!==identity()){actor=identity();selected=null;metricMode='memory';levels.clear();seen.clear();pulse.clear();freeWas='';expanded.clear();selectedGPUs.clear();}
    for(const detail of grid.querySelectorAll('details[data-resource-detail],details[data-resource-info]'))expanded.set(detail.dataset.resourceDetail||'info:'+detail.dataset.resourceInfo,detail.open);
    const shown=ownServers(machines),user=store.users.find(row=>row.id===store.principal?.userId),admin=store.principal?.role==='admin',options={limits:user?.limits||{},snapshot:store.data?.gpuq,admin,production:store.production,maintenance:store.data?.operationalMaintenance,quotaExempt:personalQuotaReadout(user).exempt,usable:usableMachines(store,shown).map(row=>row.id)};
    const views=shown.map(machine=>resourceServerView(machine,options)),mine=new Set(store.jobs.filter(job=>store.principal&&job.userId===store.principal.userId).map(job=>job.id));
    if(!views.some(view=>view.machine.id===selected))selected=null;
    const view=views.find(view=>view.machine.id===selected),remembered=selectedGPUs.get(selected),index=Number.isSafeInteger(remembered)&&remembered>=0&&remembered<view?.count?remembered:0;
    const html=resourceCards({machines:shown,...options,management:admin,selectedMachine:selected,selectedGPU:index,metricMode,userId:store.principal?.userId,jobs:store.jobs});
    if(html!==resourceHTML){resourceHTML=html;const sky=summary.querySelector('.resource-horizon'),next=document.createElement('template');next.innerHTML=html;
      const arc=[...next.content.children].filter(node=>node.matches('.sky-window,.resource-switch')),marks=document.createDocumentFragment();marks.append(sky.querySelector('.resource-limb').cloneNode(),...arc);
      patch(grid,next.content);patch(sky,marks);sky.classList.toggle('empty',!arc.length);if(arriving&&arc.length){arriving=false;sky.querySelector('.resource-arc').classList.add('rise');}
      spy?.disconnect();for(const node of grid.querySelectorAll('[data-resource-machine]'))spy?.observe(node);if(lit){const key=lit;lit=null;light(key);}
      const used=new Set([...sky.querySelectorAll('.resource-arc i')].flatMap(mark=>mark.matches('.closed')?['closed']:[...mark.classList]));for(const item of chrome.querySelectorAll('[data-legend]'))item.hidden=!used.has(item.dataset.legend);}
    chrome.hidden=summary.hidden=!store.principal||getPage()!=='resources';
    chrome.querySelector('[data-resource-rule-meta]').textContent='卡位读数：'+(metricMode==='utilization'?'利用率 %':'显存 GiB');
    for(const button of chrome.querySelectorAll('[data-resource-metric]'))button.setAttribute('aria-pressed',String(button.dataset.resourceMetric===metricMode));
    // D3: the header counts only servers open to this member; the rest are named beside it.
    const counted=views.filter(view=>options.usable.includes(view.machine.id)),totals=resourceTotals(views,{usable:options.usable,mine}),left=views.filter(view=>!counted.includes(view));
    for(const node of summary.querySelectorAll('[data-summary]')){const key=node.dataset.summary,value=!counted.length?'—':key==='unknown'?totals.unknown||0:totals[key];const text=value===null?'未知':String(value);if(key==='free'){for(const copy of grid.querySelectorAll('[data-strip-free]'))copy.textContent=text;if(getPage()==='resources'&&!document.hidden){rollNumber(node,text,freeWas||text);freeWas=text;}else node.textContent=text;}else node.textContent=text;node.classList.toggle('hatch',value===null);node.classList.toggle('na',value==='—');if(key==='free')summary.style.setProperty('--digits',String(text.length));}
    const notes={free:totals.slices?`另有半卡 ${totals.slices} 个`:'',busy:[totals.mine?`含我的 ${totals.mine} 张`:'',returnable(totals)].filter(Boolean).join(' · '),unknown:unknownWhere(counted,mine),queued:''};
    for(const node of summary.querySelectorAll('[data-summary-note]'))node.textContent=notes[node.dataset.summaryNote];
    const excluded=[left.length?left.map(view=>view.machine.id).join('、')+' 未开通':'',totals.paused?`维护中的空闲卡 ${totals.paused} 张`:''].filter(Boolean).join(' · ');
    summary.querySelector('[data-summary-excluded]').textContent=excluded&&'未计入：'+excluded;
    summary.querySelector('[data-summary-sample]').textContent='采样 '+clock(store.data?.gpuq?.checkedAt,true);
    for(const detail of grid.querySelectorAll('details[data-resource-detail],details[data-resource-info]')){const key=detail.dataset.resourceDetail||'info:'+detail.dataset.resourceInfo;if(expanded.has(key))detail.open=expanded.get(key);}
    spots=null;applyMeasurements();turn.update();playChanges();
  }
  // Folding returns focus to what opened the readings: the chosen card, or else the server name.
  function fold(){
    const id=selected,card=selectedGPUs.get(id);selected=null;render();
    ((card===undefined?null:grid.querySelector(`[data-resource-server="${CSS.escape(id)}"][data-resource-card="${card}"]`))||grid.querySelector(`[data-resource-select="${CSS.escape(id)}"]`))?.focus({preventScroll:true});
  }
  // The row someone pressed stays under their hand while another one folds above it, and what it opens comes into view.
  function choose(id,card){
    const at=row(id)?.getBoundingClientRect().top;selected=id;if(card!==undefined)selectedGPUs.set(id,card);render();void turn.reveal(id);
    const box=row(id)?.getBoundingClientRect();if(!box||at===undefined)return;
    const low=box.top-at,below=box.bottom-low-innerHeight+16,room=at-bar()-64;
    onPurpose(row(id),()=>scrollBy({top:low+Math.max(0,Math.min(below,room)),behavior:'instant'}));
  }
  function show(id){selected=id;render();void turn.reveal(id);bring(row(id),{block:'start'});grid.querySelector(`[data-resource-select="${CSS.escape(id)}"]`)?.focus({preventScroll:true});}
  document.addEventListener('click',event=>{
    const button=event.target.closest('button');
    // Aimed at one mark on the horizon: its server opens on that card.
    if(lit&&summary.querySelector('[data-point]')&&event.target.closest('.resource-horizon')){const key=lit,cut=key.lastIndexOf(':'),id=key.slice(0,cut);selectedGPUs.set(id,Number(key.slice(cut+1)));show(id);bayOf(key)?.focus({preventScroll:true});return;}
    if(!button||button.disabled||![grid,chrome,summary].some(part=>part.contains(button)))return;
    if(button.dataset.newJobServer){document.dispatchEvent(new CustomEvent('sg-new-job',{detail:{machine:button.dataset.newJobServer,gpu:Number(button.dataset.newJobGpu)}}));return;}
    if(button.dataset.resourceSelect){if(selected===button.dataset.resourceSelect)fold();else choose(button.dataset.resourceSelect);return;}
    if(button.hasAttribute('data-strip-top')){onPurpose(document.documentElement,()=>scrollTo({top:0}));document.querySelector('#main-content')?.focus({preventScroll:true});return;}
    if(button.dataset.stripJump){bring(row(button.dataset.stripJump),{block:'start'});return;}
    if(button.dataset.resourceJump){show(button.dataset.resourceJump);return;}
    // Pressing the open card again folds it.
    if(button.hasAttribute('data-resource-card')){if(button.getAttribute('aria-pressed')==='true')fold();else choose(button.dataset.resourceServer,Number(button.dataset.resourceCard));return;}
    if(button.hasAttribute('data-resource-collapse')){fold();return;}
    if(button.dataset.resourceMetric&&button.dataset.resourceMetric!==metricMode){
      const before=new Map([...grid.querySelectorAll('[data-resource-confirmed=true]')].map(fill=>[fill.dataset.resourceFillKey.split(':').slice(0,-1).join(':'),Number(fill.dataset.resourceLevel)]));
      metricMode=button.dataset.resourceMetric;render();
      if(!reducedMotion())for(const fill of grid.querySelectorAll('[data-resource-confirmed=true]')){
        const previous=before.get(fill.dataset.resourceFillKey.split(':').slice(0,-1).join(':'));
        if(previous!==undefined)fill.animate([{transform:`scaleY(${previous/100})`},{transform:`scaleY(${fill.dataset.resourceLevel/100})`}],{duration:420,easing:'cubic-bezier(.16,1,.3,1)'});
      }
    }
    if(button.hasAttribute('data-resource-contact'))navigate('community');
  });
  // Esc folds the open readings when focus is inside that server's row.
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.defaultPrevented&&selected!==null&&getPage()==='resources'&&row(selected)?.contains(document.activeElement)&&!document.activeElement.closest('details[open]'))fold();});
  // The beams rise again on each visit, never on a refresh.
  document.addEventListener('gpuq-route-entered',event=>{const arc=event.detail?.next==='resources'&&summary.querySelector('.resource-arc');if(arc){arc.classList.remove('rise');arc.getBoundingClientRect();arc.classList.add('rise');}});
  document.addEventListener('gpuq-open-resource',event=>{if(event.detail?.userId!==store.principal?.userId||getPage()!=='resources')return;if(Number.isSafeInteger(event.detail.gpu))selectedGPUs.set(event.detail.machine,event.detail.gpu);show(event.detail.machine);});
  store.onAuthChange(()=>{grid.replaceChildren();summary.hidden=chrome.hidden=true;actor=null;selected=null;metricMode='memory';resourceHTML='';levels.clear();seen.clear();pulse.clear();freeWas='';expanded.clear();selectedGPUs.clear();});
  return render;
}
