import test from 'node:test';
import assert from 'node:assert/strict';
import {gpuCardUsage,allocationLabel,occupiesGpu} from '../dist/gpu-allocation.js';
import {schedulerResult} from '../execution.mjs';
import {liveJob} from '../portal-jobs.mjs';
import {jobCompletion} from '../job-observation.mjs';
import {taskCatalog} from '../task-catalog.mjs';
import {teamHost} from '../teams.mjs';
import {resourceTotals,resourceServerView,cardState} from '../dist/resources-ui.js';
import {missionGPUs,jobFacts} from '../dist/workbench-ui.js';

const current={id:'a1',ordinal:1,state:'RUNNING'};
const report={nodeJobId:'node',state:'RUNNING',latestAttempt:current,assignedIndices:[0]};
const marker={reason:'idle',attempt_id:'a1',ordinal:1,gpu_count:1,released_at:1801};
const released={...report,gpuRelease:marker};
const running=(overrides={})=>({id:'local',userId:'member',machine:'machine',cards:1,state:'RUNNING',assignedIndices:[0],...overrides});

test('only a known release removes GPU quota, keeping the original request and CPU lifecycle',()=>{
  for(const request of [{},{slice:true},{placement:{gpuIndices:[0],shared:true}},
    {placement:{gpuIndices:[0]}},{elastic:{minCards:1},cards:4}]){
    const job=running(request);
    schedulerResult(job,{...report,assignedIndices:[]});
    const charge=()=>gpuCardUsage([job],'member');
    assert.equal(charge(),job.slice?0.5:job.cards);
    schedulerResult(job,{...report,gpuRelease:{...marker,reason:'other'}});
    assert.equal(charge(),job.slice?0.5:job.cards);
    schedulerResult(job,{...released,gpuMetrics:{gpus:[{index:0}]}});
    for(const next of [report,{state:'UNKNOWN'},report]){
      schedulerResult(job,next);
      assert.equal(job.gpuRelease?.attemptId,'a1');
      assert.equal(job.latestAttempt.id,'a1');
      assert.deepEqual(job.assignedIndices,[]);
      assert.equal(job.actualCards,0);
      assert.equal(job.gpuMetrics,null);
      assert.equal(job.resourcesReleased,undefined);
      assert.equal(charge(),0);
      assert.equal(gpuCardUsage([job],'member','machine'),0);
      assert.equal(occupiesGpu(job),false);
      assert.equal(liveJob(job),true);
    }
    assert.equal(job.cards,request.cards??1);
    assert.match(allocationLabel(job),/已释放显卡.*仅 CPU/);
    assert.doesNotMatch(jobFacts(job),/弹性|固定 GPU|共享 GPU/);
    assert.deepEqual(missionGPUs(job),[]);
    schedulerResult(job,{...report,state:'PENDING',assignedIndices:[]});
    assert.equal(job.gpuRelease,undefined);
    assert.equal(charge(),job.slice?0.5:job.cards);
    schedulerResult(job,{...report,latestAttempt:{...current,id:'a2',ordinal:2}});
    schedulerResult(job,released);
    assert.equal(job.latestAttempt.id,'a2');
    assert.equal(charge(),job.slice?0.5:job.cards);
  }
});

test('a shared neighbour keeps its quota, including during CPU-only draining',()=>{
  const job=running(),other=running({id:'neighbour'});
  schedulerResult(job,{...released,state:'CANCELED',latestAttempt:{...current,state:'DRAINING'}});
  assert.equal(liveJob(job),true);
  assert.equal(gpuCardUsage([job,other],'member'),1);
  assert.equal(gpuCardUsage([job],'member'),0);
  const completion=jobCompletion(running(),{...released,state:'SUCCEEDED',latestAttempt:{...current,state:'EXITED_SUCCESS'}});
  assert.equal(completion.nativeObservation.gpuRelease.releasedAt,1801);
  assert.equal(completion.completed,true);
});

test('sampled release is visible for native and portal tasks without exposing raw assignment details',()=>{
  const native={id:'node',state:'RUNNING',active_attempt_id:'a1',assigned_gpu_indices:[0],gpu_release:{...marker,extra:'omit'}};
  for(const jobs of [[],[running({nodeJobId:'node'})]]){
    const {tasks}=taskCatalog({id:'machine',gpuq:{jobs:[native]}},{jobs});
    assert.equal(tasks[0].gpuRelease.reason,'idle');
    assert.equal(tasks[0].gpuRelease.extra,undefined);
    assert.deepEqual(tasks[0].assignedGpuIndices,[]);
  }
});

test('zero processes require fresh admission and no lease, respecting shared and team views',()=>{
  const machine={id:'machine',cards:1},lease={id:'holder',state:'RUNNING',assigned_gpu_indices:[0]};
  const host={id:machine.id,reachable:true,gpuq:{jobs:[lease],connected:true,health:'ok',schedulableIndices:[]},
    gpus:[{index:0,memoryTotalMiB:1024,memoryUsedMiB:0,processesAvailable:true,processes:[]}]};
  const snapshot={hosts:[host],stale:false};
  const view=(source=snapshot)=>resourceServerView(machine,{production:true,snapshot:source});
  const state=(source)=>cardState(view(source).gpus[0],view(source),new Set());
  assert.equal(state(),'used');
  assert.equal(resourceTotals([view()]).busy,1);
  host.gpuq.jobs.push({...lease,id:'loan',owner:'guest:team'});
  const team=()=>({...snapshot,hosts:[teamHost(host,{})]});
  assert.equal(state(team()),'used');
  assert.equal(team().hosts[0].gpus[0].reclaimable,undefined,'a non-guest lease still blocks admission');
  host.gpuq.jobs.shift();
  assert.equal(state(team()),'used','a loan is visible even before the first GPU process');
  assert.equal(team().hosts[0].gpus[0].lent,true,'the blue marker follows the occupied card');
  assert.equal(resourceTotals([view(team())]).reclaimable,1);
  assert.deepEqual(teamHost(host).gpuq.schedulableIndices,[0]);
  Object.assign(host.gpuq.jobs[0],{gpu_release:marker,assigned_gpu_indices:[]});
  assert.deepEqual(team().hosts[0].tasks,[]);
  host.gpuq.jobs=[];
  assert.equal(state(),'unknown');
  host.gpuq.schedulableIndices=[0];
  assert.equal(state(),'free');
  host.gpuq.jobs=[lease];
  assert.equal(state(),'used');
  host.gpuq.jobs=[];
  snapshot.stale=true;
  assert.equal(state(),'unknown');
  snapshot.stale=false;
  host.gpus[0].mig={enabled:true};
  assert.equal(state(),'split');
});
