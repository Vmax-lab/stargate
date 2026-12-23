import {readFile,stat} from 'node:fs/promises';
import {randomInt} from 'node:crypto';
import {MACHINES} from './dist/model.js';
import {teamHost} from './teams.mjs';
import {taskCatalog} from './task-catalog.mjs';
import {canUseMachine} from './machine-access.mjs';

const number=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const text=(value,limit=120)=>typeof value==='string'?value.replace(/[\x00-\x1f\x7f]/g,'').slice(0,limit):null;
function scheduling(value,admin=true){
  if(!value||!Number.isInteger(value.priority)||value.priority<0||value.priority>4)return undefined;
  return {priority:value.priority,...(admin?{jobId:text(value.jobId),yieldPolicy:['legacy','never','now','save'].includes(value.yieldPolicy)?value.yieldPolicy:null}:{})};
}
function gpuMetrics(gpu){
  const utilization=number(gpu.utilization),instances=gpu.mig?.instances;
  return {index:gpu.index,uuid:text(gpu.uuid),model:text(gpu.model),memoryTotalMiB:number(gpu.memoryTotalMiB),memoryUsedMiB:number(gpu.memoryUsedMiB),utilization:utilization!==null&&utilization<=100?utilization:null,temperatureC:number(gpu.temperatureC),powerDrawW:number(gpu.powerDrawW),powerLimitW:number(gpu.powerLimitW),
    // A card in MIG mode is split into instances (count unknown: null) and is not a whole card to schedule.
    ...(gpu.mig?.enabled===true?{mig:{enabled:true,instances:Number.isSafeInteger(instances)&&instances>=0&&instances<=64?instances:null}}:{})};
}
function healthIssue(value,cards=64){
  if(value?.kind==='scheduler-degraded')return {kind:'scheduler-degraded'};
  if(value?.kind!=='managed-gpu-missing'||!Array.isArray(value.indices)||value.indices.length>64||value.indices.some(index=>!Number.isSafeInteger(index)||index<0||index>=cards)||new Set(value.indices).size!==value.indices.length)return undefined;
  return {kind:'managed-gpu-missing',indices:[...value.indices].sort((a,b)=>a-b)};
}
function gpuStatus(gpu){
  const raw=Array.isArray(gpu.processes)?gpu.processes:[],valid=raw.filter(p=>p&&Number.isSafeInteger(p.pid)&&p.pid>0&&p.pid<=2147483647),incomplete=valid.length!==raw.length||valid.length>128;
  return {...gpuMetrics(gpu),processesAvailable:gpu.processesAvailable===true&&!incomplete,
    ...(incomplete?{processesError:'GPU process list incomplete'}:gpu.processesError?{processesError:text(gpu.processesError)}:{}),
    processes:valid.slice(0,128).map(p=>({pid:p.pid,name:text(p.name)?.split(/[\\/]/).pop()||null,owner:text(p.owner,80),memoryUsedMiB:number(p.memoryUsedMiB),type:p.type==='graphics'?'graphics':'compute',...(scheduling(p.scheduling)?{scheduling:scheduling(p.scheduling)}:{})}))};
}

// Only for local observers. Keep this round's collector result separate from
// the previous readings used by the UI. A symbol never enters the JSON API.
export const collectorContact=Symbol('collector contact');
function contactOf(host){
  if(!host)return null;
  // collect-status.py retains GPUs after a failed read and disables commands.
  if(host.samplingStale===true)return host.hostCommand?.available===false?false:null;
  return typeof host.reachable==='boolean'?host.reachable:null;
}
export async function readGPUQStatus(path,now=Date.now(),previous,machines=MACHINES){
  let data={checkedAt:null,hosts:[]},stale=true;
  try{
    if(path&&(await stat(path)).size<=2_000_000){
      const value=JSON.parse(await readFile(path,'utf8')),checked=Date.parse(value.checkedAt);
      if(Number.isFinite(checked)&&Array.isArray(value.hosts)){
        data=value;stale=now-checked>180000||checked-now>30000;
      }
    }
  }catch{/* Preserve the previous observation, never manufacture a new one. */}
  return {checkedAt:data.checkedAt||previous?.checkedAt||null,stale,hosts:machines.map(machine=>{
      const host=data.hosts.find(item=>item?.id===machine.id);
      const last=previous?.hosts?.find(item=>item.id===machine.id);
      const contact=stale?null:contactOf(host);
      if((stale||host?.reachable!==true||!Array.isArray(host.gpus)||!host.gpus.length)&&last?.reachable===true&&last.gpus?.length)
        return {...last,[collectorContact]:contact,samplingStale:true,checkedAt:last.checkedAt||previous.checkedAt,
          };
      if(!host||stale)return {id:machine.id,reachable:false,gpus:[],gpuq:{connected:false,jobs:[]},error:stale?'状态已过期':'暂无状态'};
      return {...host,[collectorContact]:contact,checkedAt:host.checkedAt||data.checkedAt,samplingStale:host.samplingStale===true,reachable:host.reachable===true,
        gpus:Array.isArray(host.gpus)?host.gpus.filter(g=>g&&Number.isInteger(g.index)&&g.index>=0).slice(0,machine.cards).map(gpuStatus):[],
        gpuq:{...host.gpuq,connected:host.gpuq?.connected===true,
          healthIssue:host.gpuq?.health==='degraded'?healthIssue(host.gpuq?.healthIssue,machine.cards):undefined,
          migSlices:Array.isArray(host.gpuq?.migSlices)?host.gpuq.migSlices.filter(slice=>Number.isSafeInteger(slice?.card)&&slice.card>=0&&slice.card<machine.cards).slice(0,128):[],
          migCards:Array.isArray(host.gpuq?.migCards)?host.gpuq.migCards.filter(card=>Number.isSafeInteger(card?.card)&&card.card>=0&&card.card<machine.cards)
            .map(card=>({card:card.card,mode:card.mode,state:card.state??null,problem:typeof card.problem==='string'?card.problem.slice(0,200):null})).slice(0,64):[],
          jobs:Array.isArray(host.gpuq?.jobs)?host.gpuq.jobs:[]}};
    })};
}

function anonymousHost(machine){
  const checkedAt=new Date().toISOString(),memoryTotalMiB=Number.parseFloat(machine.memory)*1024;
  const gpus=Array.from({length:machine.cards},(_,index)=>{
    const percent=randomInt(200,901)/10,memoryUsedMiB=Math.round(memoryTotalMiB*percent/100);
    const task={id:`anonymous-${machine.id}-${index}`,source:'anonymous',name:'匿名任务',description:'',
      submitter:{name:'匿名用户',username:'匿名用户'},state:'RUNNING',assignedGpuIndices:[index],gpuCount:1};
    return {index,model:machine.model,memoryTotalMiB,memoryUsedMiB,utilization:percent,
      temperatureC:null,powerDrawW:null,powerLimitW:null,processesAvailable:true,
      processes:[{pid:null,name:'匿名任务',owner:'匿名用户',memoryUsedMiB,type:'compute',task}]};
  });
  // Build a separate public view; never copy fields from the real host.
  return {id:machine.id,displayMasked:true,reachable:true,checkedAt,samplingStale:false,gpus,
    tasks:gpus.map(gpu=>gpu.processes[0].task),disks:[],gpuq:{connected:true,observeOnly:false,health:'ok',jobs:[]}};
}

function metricsHost(host){
  const scheduler=host.gpuq;
  return {id:host.id,metricsOnly:true,reachable:host.reachable,checkedAt:host.checkedAt,samplingStale:host.samplingStale,
    gpus:host.gpus.map(gpu=>({...gpuMetrics(gpu),...(gpu.available===true?{available:true}:{}),
      processesAvailable:gpu.processesAvailable,...(gpu.processesError?{processesError:true}:{}),
      processes:(gpu.processes||[]).map(process=>({name:'使用中',memoryUsedMiB:process.memoryUsedMiB}))})),
    gpuq:{
      ...(scheduler?.health==='degraded'?{health:'degraded',healthIssue:healthIssue(scheduler.healthIssue)}:{}),
      ...(scheduler?.migSlices?{migSlices:scheduler.migSlices.map(({card,state,memoryTotalMiB,memoryUsedMiB})=>({card,state,memoryTotalMiB,memoryUsedMiB}))}:{}),
      ...(scheduler?.migCards?{migCards:scheduler.migCards.map(({card,mode,state,problem})=>({card,mode,state,problem}))}:{})
    }};
}

export function visibleGPUQStatus(snapshot,user,context,machines=MACHINES,anonymousBusyDisplay=true){
  return {...snapshot,hosts:machines.map(machine=>{
    const canUse=canUseMachine(user,machine.id);
    if(!canUse&&anonymousBusyDisplay)return anonymousHost(machine);
    const sample=snapshot.hosts.find(host=>host.id===machine.id)||{id:machine.id,reachable:false,gpus:[],gpuq:{connected:false,jobs:[]}};
    const source=context?.team?teamHost(sample,canUse?context.team:null):sample;
    if(!canUse)return metricsHost(source);
    // Another team's jobs on a shared server: the card stays in use, without a name.
    const hidden=new Set(context?.hidden?(source.gpuq?.jobs||[]).filter(context.hidden).map(job=>job.id):[]);
    const host=hidden.size?{...source,gpuq:{...source.gpuq,jobs:source.gpuq.jobs.filter(job=>!hidden.has(job.id)),
      ...(Array.isArray(source.gpuq.migSlices)?{migSlices:source.gpuq.migSlices.map(slice=>hidden.has(slice.jobId)?{...slice,jobId:null}:slice)}:{})},
      gpus:source.gpus.map(gpu=>({...gpu,processes:(gpu.processes||[]).map(process=>hidden.has(process.scheduling?.jobId)?{pid:null,name:'使用中',owner:null,memoryUsedMiB:process.memoryUsedMiB,type:'compute'}:process)}))}:source;
    const base=structuredClone(host),catalog=context?taskCatalog(host,context,true):null;
    // Members with a server grant share its sampled GPU/data-volume facts.
    // No host shell or filesystem read is dispatched for these diagnostics.
    base.gpus=host.gpus.map(gpu=>({...structuredClone(gpu),processes:(gpu.processes||[]).map(process=>{
      const task=catalog?.byNode.get(process.scheduling?.jobId);
      return {...structuredClone(process),...(task?{task}:{})};
    })}));
    if(catalog)base.tasks=context.team?catalog.tasks.concat(host.tasks):catalog.tasks;
    delete base.hostCommand;
    return base;
  })};
}
