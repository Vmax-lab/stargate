// CPU-only jobs in the portal and gpuctl: zero cards, no card quota, plain errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {gpuCardUsage,allocationLabel,isCpuOnly,cpuOnlyCapable} from '../dist/gpu-allocation.js';
import {normalizeJobSubmission,createSubmittedJob} from '../job-submission.mjs';
import {pendingJobReason} from '../execution.mjs';
import {submitTask,firstDispatch} from '../tasks/submit.mjs';

const machine={id:'fixture-node-a',cards:4,model:'RTX 6000D'};
const base={machine:machine.id,minVramGiB:0,argv:['python','x.py'],name:'t',key:'11111111-1111-4111-8111-111111111111'};
const principal={userId:'u',role:'member'};

test('an explicit numeric card count is required, zero alone means CPU only',()=>{
  const submit=extra=>normalizeJobSubmission({...base,...extra},principal,[machine]);
  const request=submit({cards:0});
  assert.equal(request.cards,0);assert.equal(request.cpuOnly,true);
  assert.equal(request.placement,undefined);assert.equal(request.elastic,undefined);
  assert.deepEqual(request,submit({cards:0,cpuOnly:true}));
  assert.equal(submit({cards:1}).cpuOnly,undefined);
  for(const cards of [undefined,null,'',false,'0',-1,0.5,NaN,5])
    assert.throws(()=>submit({cards}),/卡数/);
  for(const extra of [{},{cpuOnly:true},{placement:{gpuIndices:[0]}},{slice:true}])
    assert.throws(()=>submit(extra),/卡数/);
  assert.throws(()=>submit({cards:1,cpuOnly:true}),/仅 CPU/);
  for(const flag of [false,'yes'])assert.throws(()=>submit({cards:0,cpuOnly:flag}),/仅 CPU/);
  for(const extra of [{slice:true},{placement:{gpuIndices:[0],shared:false}},{minVramGiB:40},
      {elastic:{minCards:1,globalBatch:8,microBatch:1}},{argv:['/bin/bash','--noprofile','--norc','-i'],interactive:true}])
    assert.throws(()=>submit({cards:0,...extra}),/仅 CPU 任务不能同时/);
});

test('a CPU-only job keeps cards 0 and the flag in both the record and the node spec',()=>{
  const request=normalizeJobSubmission({...base,cards:0},principal,[machine]);
  const job=createSubmittedJob(request,{id:'u',username:'u',name:'U'},true,{id:'22222222-2222-4222-8222-222222222222'});
  assert.deepEqual([job.cards,job.cpuOnly,job.spec.cards,job.spec.cpuOnly],[0,true,0,true]);
  assert.equal(job.spec.placement,undefined);assert.equal(job.spec.slice,undefined);assert.equal(job.state,'SUBMITTING');
  const plain=createSubmittedJob(normalizeJobSubmission({...base,cards:1},principal,[machine]),{id:'u',username:'u'},true);
  assert.equal(plain.cpuOnly,undefined);assert.equal(plain.spec.cpuOnly,undefined);
});

test('a CPU-only job never counts against card limits and shows as 仅 CPU',()=>{
  const cpu=(id,state,extra={})=>({id,userId:'u',machine:machine.id,state,cards:0,cpuOnly:true,nodeJobId:'n'+id,...extra});
  const gpu={id:'g',userId:'u',machine:machine.id,state:'RUNNING',cards:2,nodeJobId:'ng'};
  assert.equal(gpuCardUsage([cpu('a','RUNNING'),cpu('b','PENDING'),cpu('c','STARTING')],'u'),0);
  assert.equal(gpuCardUsage([gpu,cpu('a','RUNNING')],'u'),2);
  // Even an inconsistent record with cards set is not counted when flagged.
  assert.equal(gpuCardUsage([cpu('a','RUNNING',{cards:3})],'u'),0);
  assert.equal(gpuCardUsage([gpu],'u',undefined,{id:'c',machine:machine.id,cards:0,cpuOnly:true}),2);
  assert.equal(gpuCardUsage([],'u',undefined,{id:'c',machine:machine.id,cards:0,cpuOnly:true}),0);
  assert.equal(allocationLabel({cards:0,cpuOnly:true}),'仅 CPU');
  assert.equal(allocationLabel({cards:1}),'1 张');
  assert.equal(isCpuOnly({spec:{cpuOnly:true}}),true);
  assert.equal(cpuOnlyCapable({gpuq:{capabilities:['cpu-only-jobs-v1']}}),true);
  assert.equal(cpuOnlyCapable({gpuq:{capabilities:[]}}),false);
});

test('cards:0 passes a full quota with the same key, waits for its parent and still needs machine access',async()=>{
  const user={id:'u',username:'fixture',role:'member',enabled:true,total:1,limits:{[machine.id]:1}};
  const parent={id:'22222222-2222-4222-8222-222222222222',name:'parent',machine:machine.id,userId:user.id,
    cards:1,assignedIndices:[0],state:'RUNNING',nodeJobId:'node-parent'};
  const jobs=[parent],sent=[];
  const service={machines:[machine],store:{jobs,get:()=>user},job:id=>jobs.find(j=>j.id===id),
    jobReference:id=>jobs.find(j=>j.id===id),jobByKey:key=>jobs.find(j=>j.key===key),
    refreshGPUQ:async()=>{},db:{exec(){}},save(){},audit(){},reconcile:async()=>{},enqueue:fn=>fn(),
    bridge:async(host,op,args)=>{sent.push({host,op,job:args.job});return {state:'PENDING'};}};
  const hooks={usage:gpuCardUsage,jobView:job=>job,fail:assert.fail,authorizedMachine:host=>assert.equal(host,machine.id)};
  const submit=fields=>submitTask(service,principal,user,{...base,...fields},hooks);
  await assert.rejects(submit({}),/卡数/);
  assert.equal(jobs.length,1);
  const job=await submit({cards:0,after:[parent.id]});
  assert.equal(await submit({cards:0,cpuOnly:true,after:[parent.id]}),job);
  assert.equal(jobs.length,2);
  assert.equal(gpuCardUsage(jobs,user.id),1);
  delete parent.nodeJobId;
  assert.equal(await firstDispatch(service,job,hooks),null);
  parent.nodeJobId='node-parent';
  user.limits[machine.id]=0;
  await assert.rejects(firstDispatch(service,job,hooks),{status:403});
  assert.equal(sent.length,0);
  user.limits[machine.id]=1;
  assert.equal((await firstDispatch(service,job,hooks)).dispatched,true);
  assert.equal(sent.length,1);
  assert.deepEqual([sent[0].host,sent[0].op,sent[0].job.cards,sent[0].job.cpuOnly,sent[0].job.after],
    [machine.id,'sync',0,true,['node-parent']]);
});

test('a waiting CPU-only job is never explained by full cards or card quota',()=>{
  const job={id:'a',userId:'u',machine:machine.id,state:'PENDING',cards:0,cpuOnly:true,nodeJobId:'na'};
  const other={id:'b',userId:'u',machine:machine.id,state:'RUNNING',cards:4,nodeJobId:'nb',assignedIndices:[0,1,2,3]};
  const service={store:{jobs:[job,other],get:()=>({id:'u',role:'member',enabled:true,limits:{[machine.id]:1},total:1})},machines:[machine],
    gpuq:{stale:false,checkedAt:new Date().toISOString(),hosts:[{id:machine.id,reachable:true,gpuq:{connected:true,jobs:[]},gpus:[]}]},jobReference:()=>null};
  assert.equal(pendingJobReason(service,job),'等待调度器分配，原因未上报');
});

async function cliFixture(t){
  const dir=await mkdtemp(join(tmpdir(),'cpu-only-cli-')),session=join(dir,'session.json'),calls=[];
  const server=createServer(async(req,res)=>{
    let text='';for await(const chunk of req)text+=chunk;const body=JSON.parse(text);res.setHeader('Content-Type','application/json');
    calls.push(body);
    if(body.operation==='community.announcements.pending')return res.end(JSON.stringify({result:{posts:[]}}));
    if(body.operation==='state')return res.end(JSON.stringify({state:{demo:false,taskMetadata:{version:1},machines:[machine],jobs:[]},principal:{userId:'u',role:'member'}}));
    assert.equal(body.operation,'jobs.submit');res.end(JSON.stringify({result:{...body.args,id:'22222222-2222-4222-8222-222222222222',state:'SUBMITTING'}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+server.address().port;
  await writeFile(session,JSON.stringify({url,token:'fixture-session',principal:{userId:'u',role:'member'},machine:machine.id}));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
  const gpuctl=(...args)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'--session-file',session,'--url',url,'--json',...args]);let stdout='',stderr='';
    child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));child.stdin.end();
  });
  return {gpuctl,calls,dir};
}

test('missing or invalid card counts fail before any API call, sync or submission key',async t=>{
  const {gpuctl,calls,dir}=await cliFixture(t);
  const dependency='22222222-2222-4222-8222-222222222222';
  for(const args of [['run'],['run','--gpu','0'],['run','--slice'],['borrow','run'],
      ['run','--machine','auto','--project','demo','--sync','--sync-dir',dir,'--after',dependency]]){
    const result=await gpuctl(...args,'--','python','prepare.py','-g','1');
    assert.notEqual(result.code,0,args.join(' '));
    assert.match(result.stderr,/-g 0/);assert.match(result.stderr,/--cpu-only/);assert.match(result.stderr,/-g 1/);
    assert.doesNotMatch(result.stderr,/Submission key/);
  }
  for(const count of ['',' ','-1','0.5','yes','1e0','0x0','9007199254740992']){
    const result=await gpuctl('run','-g',count,'--','true');
    assert.notEqual(result.code,0,count);assert.doesNotMatch(result.stderr,/Submission key/);
  }
  assert.equal(calls.length,0);
});

test('gpuctl rejects GPU options on CPU jobs and conflicting fixed card counts before dispatch',async t=>{
  const {gpuctl,calls}=await cliFixture(t);
  for(const extra of [['--gpu','0'],['--slice'],['--interactive'],['--min-vram','8'],['--share'],
      ['--vram-mib','128'],['--min-cards','1'],['--hami'],['--sm-percent','10'],['--auto-expand']]){
    for(const cpu of [['--cpu-only'],['-g','0']]){
      const refused=await gpuctl('run',machine.id,...cpu,...extra,'--','python','prepare.py');
      assert.notEqual(refused.code,0,extra.join(' '));assert.match(refused.stderr,/CPU/);
      assert.ok(refused.stderr.includes(extra[0]),refused.stderr);
    }
  }
  for(const extra of [['--cpu-only','-g','0'],['--cpu-only','-g','1'],['--gpu','0','-g','2']]){
    const result=await gpuctl('run',...extra,'--','true');
    assert.notEqual(result.code,0);assert.doesNotMatch(result.stderr,/Submission key/);
  }
  assert.equal(calls.length,0);
});

test('gpuctl sends zero with either spelling, including auto and borrow, and keeps card index 0 distinct',async t=>{
  const {gpuctl,calls}=await cliFixture(t);
  for(const args of [['run',machine.id,'--cpu-only'],['run',machine.id,'-g','0'],
      ['run','--machine','auto','--cards','0'],['borrow','run','-g','0']]){
    const sent=await gpuctl(...args,'--','python','prepare.py');
    assert.equal(sent.code,0,sent.stderr);
    const submit=calls.findLast(call=>call.operation==='jobs.submit').args;
    assert.deepEqual([submit.cards,submit.cpuOnly,submit.slice,submit.placement,submit.elastic],[0,true,undefined,undefined,undefined]);
    assert.equal(!!submit.borrow,args[0]==='borrow');
  }
  const fixed=await gpuctl('run',machine.id,'-g','1','--gpu','0','--','python','train.py');
  assert.equal(fixed.code,0,fixed.stderr);
  const jobs=calls.filter(call=>call.operation==='jobs.submit');
  assert.equal(jobs.length,5);
  const {cards,cpuOnly,placement}=jobs.at(-1).args;
  assert.deepEqual([cards,cpuOnly,placement.gpuIndices],[1,undefined,[0]]);
});
