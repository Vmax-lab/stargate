import test from 'node:test';
import assert from 'node:assert/strict';
import {visibleGPUQStatus} from '../gpuq-status.mjs';
import {otherTeamJob} from '../teams.mjs';
import {selectMachine} from '../machine-selection.mjs';
import {pendingJobReason} from '../execution.mjs';
import {cardReading,resourceCards,resourceServerView,resourceTotals} from '../dist/resources-ui.js';

const user={id:'member',role:'member',enabled:true,total:2,limits:{a:2,b:2}};
const machine={id:'a',cards:2},mine=new Set();
const loan=(id,indices,extra={})=>({id,name:'实验'+id,owner:'guest:submitter',state:'RUNNING',assigned_gpu_indices:indices,...extra});
const host=jobs=>({id:'a',reachable:true,gpuq:{jobs,connected:true,health:'ok',observeOnly:false,schedulableIndices:[]},
  gpus:[0,1].map(index=>({index,memoryTotalMiB:16384,memoryUsedMiB:4096+index*2048,utilization:20+index*50,processesAvailable:true,processes:[]}))});
function fixture(jobs){
  const sample=host(jobs),gpuq={checkedAt:new Date().toISOString(),stale:false,hosts:[sample]};
  const team={team:true,machines:[machine],store:{users:[user],jobs:[],get:()=>user},gpuq,refreshGPUQ:async()=>{}};
  const home={store:{users:[{id:'submitter',username:'hidden-login',name:'甲'}],jobs:[]}};
  team.portals=[home,team,{team:true,store:{users:[{id:'another-site',name:'hidden-sibling'}],jobs:[]}}];
  const context={...team.store,team,hidden:row=>otherTeamJob(team,user,row)};
  const view=()=>resourceServerView(machine,{production:true,snapshot:visibleGPUQStatus(gpuq,user,context,[machine])});
  return {team,home,sample,view};
}

test('shared loans, multigpu and draining leases count physical cards once; both names survive without exposing commands',()=>{
  const {view,sample,team}=fixture([loan('甲',[0,1]),loan('乙',[0],{state:'PREEMPTING'}),
    loan('末',[1],{state:'CANCELED',active_attempt_id:'active'}),loan('待',[1],{state:'PENDING'}),loan('无',[])]);
  const original=structuredClone(sample),first=view(),totals=resourceTotals([first]);
  assert.equal(first.busy,2);
  assert.deepEqual(totals,{busy:2,free:0,reclaimable:2,queued:0});
  assert.deepEqual(cardReading(first,0,mine).loans.map(t=>t.name),['实验甲','实验乙']);
  assert.deepEqual(cardReading(first,1,mine).loans.map(t=>t.name),['实验甲','实验末']);
  assert.deepEqual(first.gpus.filter(g=>g.lent).map(g=>g.index),[0,1]);
  const html=resourceCards({machines:[machine],production:true,usable:['a'],selectedGPU:1,snapshot:{stale:false,hosts:[first.host]}});
  assert.match(html,/<details class="resource-loans" [^>]*><summary>3 项借用详情<\/summary>/);
  assert.doesNotMatch(html,/<details class="resource-loans"[^>]* open/);
  assert.match(html,/实验甲.*GPU 0.*4\.0.*20%.*GPU 1.*6\.0.*70%/);
  assert.match(html,/实验乙.*让位收尾中/);assert.match(html,/实验末 · 甲 · 收尾中/);
  assert.doesNotMatch(html,/实验待|实验无|hidden-|guest:/);
  assert.deepEqual(sample,original,'each projection leaves the shared observation untouched');
  team.gpuq.stale=true;sample.samplingStale=true;
  assert.equal(resourceTotals([view()]).reclaimable,undefined);
  assert.equal(cardReading(view(),0,mine).state,'unknown');
  const stale=resourceCards({machines:[machine],production:true,usable:['a'],snapshot:{stale:true,hosts:[view().host]}});
  assert.match(stale,/上次采样/);assert.doesNotMatch(stale,/立即让出|可收回|data-new-job-gpu/);
});

test('partial telemetry leaves the missing card unknown while the assigned loan is still visible',()=>{
  const {view,sample}=fixture([loan('甲',[0,1])]);
  sample.gpus.pop();delete sample.gpus[0].processes;
  const snapshot={stale:false,hosts:[view().host]};
  const html=resourceCards({machines:[machine],production:true,usable:['a'],selectedGPU:1,snapshot});
  assert.match(html,/已采集 1 \/ 2 张/);assert.match(html,/实验甲 · 甲 · GPU 1 · 显存 未知/);
  assert.doesNotMatch(html,/data-new-job-gpu|可收回/);
  assert.deepEqual(snapshot.hosts[0].gpuq.schedulableIndices,[]);
});

test('returned terminals, missing accounts, foreign jobs and unrelated processes do not supply loan identities or admission',()=>{
  const {sample,home,view}=fixture([loan('壳',[0],{active_attempt_id:'attempt'}),loan('一',[1],{owner:'guest:gone'}),
    loan('hidden-sibling',[1],{owner:'portal:another-site'}),loan('hidden-foreign',[1],{owner:'guest:another-site'})]);
  home.store.jobs.push({machine:'a',userId:'submitter',nodeJobId:'壳',name:'交互终端',latestAttempt:{id:'attempt',gpusReturned:true}});
  sample.gpus[1].processes=[{pid:12,name:'unrelated',memoryUsedMiB:100},{pid:13,name:'hidden-program',scheduling:{jobId:'hidden-sibling'}}];
  const first=view().host;
  assert.equal(first.tasks.length,1);assert.deepEqual(first.tasks[0].submitter,{name:'平台管理员'});
  assert.doesNotMatch(JSON.stringify(first),/hidden-|guest:|another-site|交互终端/);
  assert.deepEqual(first.gpus[1].processes.map(p=>p.name),['unrelated','使用中']);
  assert.deepEqual(first.gpuq.schedulableIndices,[0]);assert.equal(first.gpus[0].available,true);
  sample.gpuq.jobs.splice(2);sample.gpus[1].processes.pop();
  assert.deepEqual(view().host.gpuq.schedulableIndices,[0],'an unowned process alone blocks reclaim');
  sample.gpuq.jobs[0].active_attempt_id='next';
  assert.equal(view().host.tasks[0].name,'交互终端','a previous attempt cannot hide the current lease');
  sample.gpus[1].processes=[];sample.gpus[1].processesAvailable=false;
  assert.deepEqual(view().host.gpuq.schedulableIndices,[0]);
  sample.gpuq.jobs[1].id=null;
  Object.assign(sample.gpus[1],{processesAvailable:true,processes:[{pid:18,name:'unassociated',scheduling:{jobId:null}}]});
  assert.equal(view().host.gpus[1].processes[0].name,'unassociated');
  assert.deepEqual(view().host.gpuq.schedulableIndices,[0]);
});

test('ranking and quota see team work only, including the last two cards and an explicit placement',async()=>{
  const {team,sample}=fixture([loan('运行',[0]),loan('启动',[1],{state:'STARTING'}),loan('排队',[],{state:'PENDING'})]);
  const other=host([]);other.id='b';other.gpuq.schedulableIndices=[0,1];
  team.gpuq.hosts.unshift(other);team.machines.unshift({...machine,id:'b'});
  const pick=async(candidates,placement)=>selectMachine(team,user,{cards:2,machineSelection:{candidates},placement});
  const selection=await pick();
  assert.equal(selection.machine,'a','wins the same tie against a completely empty server');
  assert.equal(selection.selectionSummary.queuedJobs,0);
  assert.equal((await pick(['a'],{gpuIndices:[0,1]})).selectionSummary.gpuPoolAvailable,true);
  const waiting={machine:'a',state:'PENDING',userId:user.id,cards:2};
  assert.equal(pendingJobReason(team,waiting),'等待调度器分配，原因未上报');
  sample.gpuq.jobs.push({id:'local',owner:'portal:member',state:'PENDING'});
  assert.equal((await pick()).machine,'b','a real team queue tips the tie');
  assert.equal((await pick(['a'])).selectionSummary.queuedJobs,1);
  team.store.jobs.push({machine:'a',state:'RUNNING',assignedIndices:[0],userId:user.id,cards:1});
  assert.equal(pendingJobReason(team,waiting),'已占用 1/2 张卡');
  sample.gpus[0].processes.push({pid:20,name:'unrelated'});
  assert.equal((await pick(['a'])).selectionSummary.gpuPoolAvailable,false);
});
