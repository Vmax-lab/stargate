import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import fixture from './fixtures/server-cap.json' with {type:'json'};
import {normalProjection,SERVER_CARD_LIMIT,capMessage,capLabel,webHint} from '../dist/server-cap.js';
import {gpuCardUsage} from '../dist/gpu-allocation.js';
import {selectMachine,withServerPreview} from '../machine-selection.mjs';
import {schedulerResult} from '../execution.mjs';
import {PortalService} from '../portal-service.mjs';
import {MACHINES} from '../dist/model.js';
import {seedAccounts} from './fixtures/accounts.mjs';

const userId='member', [machine,other]=MACHINES.map(m=>m.id);
const make=row=>({id:randomUUID(),userId,machine,nodeJobId:randomUUID(),state:'RUNNING',
  cards:row.cards,cpuOnly:row.cards===0,slice:row.slice,assignedIndices:row.assigned,elastic:row.elastic,
  placement:row.pinned?{shared:true,gpuIndices:row.pinned}:undefined,gpuRelease:row.released,
  priority:row.idle?'idle':null,schedulerPriority:row.rank,serverCap:row.limited?{limited:true}:undefined});

test('server card accounting agrees with the scheduler cases',()=>{
  assert.equal(SERVER_CARD_LIMIT,fixture.limit);
  for(const {name,existing,candidate,used,projected,limited} of fixture.cases){
    assert.deepEqual(normalProjection(existing.map(make),userId,make(candidate)),{limit:fixture.limit,used,projected,limited},name);
  }
});

test('normal reservations and personal quota have separate lifetimes',()=>{
  const jobs=[{...make({cards:3}),interactive:true},{...make({cards:1}),state:'CANCELED',latestAttempt:{state:'DRAINING'}},
    {...make({cards:8}),state:'SUBMITTING',dispatchPending:true},make({cards:2,limited:true}),make({cards:1,idle:true}),
    {...make({cards:4}),machine:other},{...make({cards:4}),userId:'peer'}];
  const job=make({cards:1,rank:0});
  assert.equal(gpuCardUsage(jobs,userId,machine),7);
  assert.equal(normalProjection(jobs,userId,job).limited,true);
  jobs[1].resourcesReleased=true;
  assert.equal(normalProjection(jobs,userId,job).limited,false);
  jobs[2].dispatchPending=false;
  assert.equal(normalProjection(jobs,userId,job).used,3);
  jobs[2].state='PENDING';
  assert.equal(normalProjection(jobs,userId,job).used,3);
  jobs[2].state='STARTING';
  assert.equal(normalProjection(jobs,userId,job).used,11);
  assert.equal(normalProjection(jobs,userId,make({cards:1,idle:true})),null);
  assert.equal(normalProjection(jobs,userId,make({cards:0})),null);
  assert.equal(normalProjection(jobs,userId,{...job,borrow:true}),null);
});

function setup(){
  const machines=MACHINES.slice(0,2);
  const user={id:userId,enabled:true,role:'member',total:8,limits:{[machine]:8,[other]:8}};
  const jobs=[make({cards:4,assigned:[0,1,2,3]})];
  const hosts=machines.map(m=>({id:m.id,reachable:true,gpuq:{connected:true,health:'ok',observeOnly:false,
    schedulableIndices:m.id===machine?[0,1,2]:[0],jobs:[]},gpus:[0,1,2,3].map(index=>({index,memoryTotalMiB:32768}))}));
  const service={machines,store:{jobs,get:()=>user,users:[user]},refreshGPUQ:async()=>{},gpuq:{stale:false,hosts}};
  return {service,user,hosts,jobs};
}

test('AUTO prefers normal room, suggestions respect grants, freshness, placement, quota and dependencies',async()=>{
  const {service,user,hosts}=setup(),job={machine,cards:1,userId,machineSelection:{}};
  const pick=async(options={})=>(await selectMachine(service,user,{...job,...options})).machine;
  const suggestions=(options={},viewer=user)=>withServerPreview(service,viewer,{...job,...options},{}).serverCapPreview?.alternatives;
  assert.equal(await pick(),other);
  assert.equal(await pick({machineSelection:{candidates:[machine]}}),machine);
  assert.deepEqual(suggestions(),[{machine:other,used:0,free:1}]);
  assert.deepEqual(suggestions({after:[{}]}),[]);
  assert.deepEqual(suggestions({placement:{gpuIndices:[1]}}),[]);
  assert.deepEqual(suggestions({cards:5}),[]);
  const large=withServerPreview(service,user,{...job,cards:5},{...job,cards:5});
  assert.match(capMessage(large,userId),/原优先级和让位方式/);
  assert.doesNotMatch(capMessage(large,userId),/P0|换机/);
  assert.deepEqual(suggestions({},{id:'peer',enabled:true,limits:{[machine]:8}}),[]);
  assert.equal(await pick({priority:'idle'}),machine);
  assert.equal(await pick({cards:0,cpuOnly:true}),machine);
  hosts[1].gpuq.schedulableIndices=[];
  assert.equal(await pick(),other);
  assert.deepEqual(suggestions(),[]);
  hosts[1].gpuq.schedulableIndices=[0];
  service.gpuq.stale=true;assert.deepEqual(suggestions(),[]);service.gpuq.stale=false;
  service.maintenanceFor=id=>id===other;assert.deepEqual(suggestions(),[]);service.maintenanceFor=()=>false;
  user.total=4;assert.deepEqual(suggestions(),[]);
  user.role='admin';assert.equal(await pick(),other);
  service.team=true;assert.equal(await pick(),machine);assert.equal(suggestions(),undefined);
});

test('only a live overflow job of the same submitter on this server can make normal work wait',()=>{
  const {service,user,jobs}=setup();
  const own=make({cards:2,limited:true}),job=make({cards:1});
  const message=()=>withServerPreview(service,user,job,job);
  jobs[0].cards=3;jobs[0].assignedIndices=[0,1,2];
  jobs.push({...own,userId:'peer'},{...own,machine:other},{...own,gpuRelease:{}},{...own,state:'PENDING'});
  assert.equal(capMessage(message(),userId),'');
  jobs.push(own);
  assert.match(capMessage(message(),userId),/新的正常任务可能要等它结束/);
  assert.doesNotMatch(webHint(message(),userId).summary,/P0/);
  job.cards=5;
  assert.match(capMessage(message(),userId),/原优先级.*新的正常任务可能要等它结束/);
});

test('an unidentified legacy job describes the actual no-replay contract',()=>{
  const job={...make({cards:1,limited:true}),restartPolicy:'never',serverCap:{limited:true,limit:4,used:4}};
  for(const text of [capMessage(job,userId),capLabel(job),webHint(job,userId).risk]){
    assert.match(text,/被打断后不会自动重排/);
    assert.doesNotMatch(text,/从头重跑/);
  }
  assert.match(capLabel({...job,interactive:true}),/终端超额，可能随时被关闭/);
  assert.equal(capLabel({...job,restartPolicy:'on-preempt'}),'本机超额 · P0');
});

test('the node supersedes forecasts, restoration clears the reason',()=>{
  const job={...make({cards:1}),serverCapPreview:{limit:4,used:4,limited:true}};
  const result={state:'RUNNING',schedulerPriority:0,serverCap:{limit:4,used:4,requestedPriority:3,limited:true,idle:false}};
  assert.match(capMessage(job,userId),/预计/);
  schedulerResult(job,result);
  assert.match(capMessage(job,'peer',{priority:true}),/已记下 P3.*提交人.*最低 P0.*被打断后按原编号自动排队，轮到且有空卡时从头重跑，可能覆盖同名输出/);
  assert.doesNotMatch(capMessage(job,userId),/预计/);
  assert.match(capMessage({...job,interactive:true},userId),/超额，可能随时被关闭/);
  schedulerResult(job,{...result,schedulerPriority:3,serverCap:{...result.serverCap,limited:false}});
  assert.equal(capMessage(job,userId),'');
});

test('portal estimates even for administrators, dispatches original policy, never accepts a caller exemption',async t=>{
  const root=await mkdtemp(join(tmpdir(),'cap-')),bootstrap=join(root,'bootstrap'),sent=[];
  await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Local-Fixture-Only-Admin!'}));
  const service=await PortalService.open(join(root,'db'),bootstrap,undefined,async(_machine,op,args)=>{
    sent.push(args);
    return {state:args.job.cards===4?'RUNNING':'PENDING',nodeJobId:'J'+args.job.id.slice(0,8),
      schedulerPriority:op==='priority'?3:4};
  });
  clearInterval(service.executionTimer);service.reconciling=true;
  t.after(async()=>{await service.tail;service.close();await rm(root,{recursive:true,force:true});});
  const user={...setup().user,username:'member',name:'Member'};
  seedAccounts(service,user);
  const token=service.issueSession({userId,username:user.username,role:user.role});
  const admin=await service.login('admin','Local-Fixture-Only-Admin!');
  for(const actor of [token,admin.token]){
    const submit=async cards=>(await service.invoke(actor,'jobs.submit',{key:randomUUID(),machine,project:'demo',cards,argv:['true'],
      priority:'high',serverCap:{limited:false,limit:99},userId:'peer'})).result;
    const first=await submit(4);
    service.reconciling=false;await service.reconcile();service.reconciling=true;
    assert.equal(first.serverCapPreview.limited,false);
    const job=await submit(1);
    assert.equal(job.serverCapPreview.limited,true);assert.equal(job.serverCap,undefined);
    assert.ok(!job.spec);
    service.reconciling=false;await service.reconcile();
    assert.equal(sent.at(-1).job.priority,'high');assert.equal(sent.at(-1).job.serverCap,undefined);
    const changed=(await service.invoke(actor,'jobs.priority',{jobId:job.id,priority:'P3'})).result;
    assert.equal(changed.serverCapPreview.limited,true);assert.equal(changed.schedulerPriority,3);
    assert.equal(changed.serverCap,undefined);
    if(actor===token){
      const pending=await submit(4);await service.reconcile();
      assert.equal(service.job(pending.id).dispatchPending,true);
    }
    service.reconciling=true;
  }
});
