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

const machine={id:'fixture-node-a',cards:4,model:'RTX 6000D'};
const base={machine:machine.id,minVramGiB:0,argv:['python','x.py'],name:'t',key:'11111111-1111-4111-8111-111111111111'};
const principal={userId:'u',role:'member'};

test('zero cards is accepted only with an explicit cpuOnly flag',()=>{
  const request=normalizeJobSubmission({...base,cards:0,cpuOnly:true},principal,[machine]);
  assert.equal(request.cards,0);assert.equal(request.cpuOnly,true);
  assert.equal(request.placement,undefined);assert.equal(request.elastic,undefined);
  assert.throws(()=>normalizeJobSubmission({...base,cards:0},principal,[machine]),/仅 CPU/);
  assert.throws(()=>normalizeJobSubmission({...base},principal,[machine]),/卡数超出/);
  assert.throws(()=>normalizeJobSubmission({...base,cards:null},principal,[machine]),/卡数超出/);
  assert.throws(()=>normalizeJobSubmission({...base,cards:1,cpuOnly:true},principal,[machine]),/不需要填卡数/);
  assert.throws(()=>normalizeJobSubmission({...base,cards:0,cpuOnly:'yes'},principal,[machine]),/仅 CPU 参数无效/);
  for(const extra of [{slice:true},{placement:{gpuIndices:[0],shared:false}},{minVramGiB:40},{elastic:{minCards:1,globalBatch:8,microBatch:1}}])
    assert.throws(()=>normalizeJobSubmission({...base,cards:0,cpuOnly:true,...extra},principal,[machine]),/仅 CPU 任务不能同时/);
  assert.throws(()=>normalizeJobSubmission({...base,cards:0,cpuOnly:true,argv:['/bin/bash','--noprofile','--norc','-i'],interactive:true},principal,[machine]),/仅 CPU 任务不能同时/);
});

test('a CPU-only job keeps cards 0 and the flag in both the record and the node spec',()=>{
  const request=normalizeJobSubmission({...base,cards:0,cpuOnly:true},principal,[machine]);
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

test('a waiting CPU-only job is never explained by full cards or card quota',()=>{
  const job={id:'a',userId:'u',machine:machine.id,state:'PENDING',cards:0,cpuOnly:true,nodeJobId:'na'};
  const other={id:'b',userId:'u',machine:machine.id,state:'RUNNING',cards:4,nodeJobId:'nb',assignedIndices:[0,1,2,3]};
  const service={store:{jobs:[job,other],get:()=>({id:'u',role:'member',enabled:true,limits:{[machine.id]:1},total:1})},machines:[machine],
    gpuq:{stale:false,checkedAt:new Date().toISOString(),hosts:[{id:machine.id,reachable:true,gpuq:{connected:true,jobs:[]},gpus:[]}]},jobReference:()=>null};
  assert.equal(pendingJobReason(service,job),'等待调度器分配，原因未上报');
});

test('gpuctl run --cpu-only sends zero cards and rejects GPU options and -g 0 in plain Chinese',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cpu-only-cli-')),session=join(dir,'session.json'),calls=[];
  const server=createServer(async(req,res)=>{
    let text='';for await(const chunk of req)text+=chunk;const body=JSON.parse(text);res.setHeader('Content-Type','application/json');
    if(body.operation==='community.announcements.pending')return res.end(JSON.stringify({result:{posts:[]}}));
    calls.push(body);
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
  const sent=await gpuctl('run',machine.id,'--cpu-only','--key','11111111-1111-4111-8111-111111111111','--','python','prepare.py');
  assert.equal(sent.code,0,sent.stderr);
  const submit=calls.find(call=>call.operation==='jobs.submit').args;
  assert.deepEqual([submit.cards,submit.cpuOnly,submit.slice,submit.placement,submit.elastic],[0,true,undefined,undefined,undefined]);
  for(const extra of [['-g','1'],['--gpu','0'],['--slice'],['--interactive'],['--min-vram','8'],['--share'],['--min-cards','1']]){
    const refused=await gpuctl('run',machine.id,'--cpu-only',...extra,'--','python','prepare.py');
    assert.notEqual(refused.code,0,extra.join(' '));assert.match(refused.stderr,/--cpu-only 不能和/);
  }
  const zero=await gpuctl('run',machine.id,'-g','0','--','python','x.py');
  assert.notEqual(zero.code,0);assert.match(zero.stderr,/--cpu-only/);
  assert.equal(calls.filter(call=>call.operation==='jobs.submit').length,1);
});
