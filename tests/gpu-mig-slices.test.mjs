// Half cards (MIG slices) in the portal and gpuctl: quota weights, server
// choice, submission rules, status and the resource page.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {readGPUQStatus} from '../gpuq-status.mjs';
import {gpuCardUsage,allocationLabel,sliceCardNote,usableSlices,sliceCapable,offersSlices,sliceMiB} from '../dist/gpu-allocation.js';
import {resourceCards,resourceServerView,resourceTotals} from '../dist/resources-ui.js';
import {normalizeJobSubmission} from '../job-submission.mjs';
import {selectMachine} from '../machine-selection.mjs';
import {teamHost} from '../teams.mjs';
import {borrowTargets,formatBorrowTargets} from '../borrow-cli.mjs';

const machine={id:'fixture-node-a',cards:4,model:'RTX 6000D'};
const card=(index,mig)=>({index,uuid:'GPU-'+index,model:'NVIDIA RTX 6000D',memoryTotalMiB:85651,memoryUsedMiB:mig?900:0,utilization:mig?null:0,
  temperatureC:20,processesAvailable:true,processes:[],...(mig?{mig}:{})});
const slice=(cardIndex,state,jobId=null)=>({card:cardIndex,memoryTotalMiB:42375,memoryUsedMiB:state==='busy'?900:0,jobId,state});
const gpuq=(extra={})=>({connected:true,health:'ok',observeOnly:false,jobs:[],capabilities:['priority-policy-v1','mig-slice-v1'],
  schedulableIndices:[2,3],migSlices:[slice(0,'busy','J1'),slice(0,'free'),slice(1,'free'),slice(1,'free')],...extra});
const host=(extra)=>({id:machine.id,reachable:true,checkedAt:'2026-12-05T08:00:00Z',tasks:[],disks:[],
  gpus:[card(0,{enabled:true,instances:2}),card(1,{enabled:true,instances:2}),card(2),card(3)],gpuq:gpuq(extra)});

test('half a card counts 0.5, one person\'s halves on one card count at most 1, and a requeued half still counts 0.5',()=>{
  const job=(id,state,extra={})=>({id,userId:'u',machine:machine.id,state,cards:1,nodeJobId:'n'+id,slice:true,...extra});
  assert.equal(gpuCardUsage([job('a','RUNNING',{assignedIndices:[0]})],'u'),0.5);
  assert.equal(gpuCardUsage([job('a','RUNNING',{assignedIndices:[0]}),job('b','RUNNING',{assignedIndices:[0]})],'u'),1);
  assert.equal(gpuCardUsage([job('a','RUNNING',{assignedIndices:[0]}),job('b','RUNNING',{assignedIndices:[1]})],'u'),1);
  // Preempted and back in the node queue: no card yet, still half a card of quota.
  assert.equal(gpuCardUsage([job('a','QUEUED')],'u'),0.5);
  assert.equal(gpuCardUsage([job('a','RUNNING',{assignedIndices:[0]}),{id:'w',userId:'u',machine:machine.id,state:'RUNNING',cards:2,assignedIndices:[2,3]}],'u'),2.5);
  // A new half card fits a quota of 1 next to one running half card, a whole card does not.
  assert.equal(gpuCardUsage([job('a','RUNNING',{assignedIndices:[0]})],'u',undefined,{id:'c',machine:machine.id,cards:1,slice:true}),1);
  assert.equal(gpuCardUsage([job('a','RUNNING',{assignedIndices:[0]})],'u',undefined,{id:'c',machine:machine.id,cards:1}),1.5);
  // Waiting in the portal holds nothing.
  assert.equal(gpuCardUsage([{...job('a','PENDING'),nodeJobId:null}],'u'),0);
  assert.equal(allocationLabel({cards:1,slice:true}),'半张卡');
});

test('a slice request is one slice, never with several cards, elastic, fixed cards or a borrowed GPU terminal',()=>{
  const base={machine:machine.id,cards:1,minVramGiB:0,argv:['python','x.py'],name:'t',key:'11111111-1111-4111-8111-111111111111'};
  const principal={userId:'u',role:'admin'};
  assert.equal(normalizeJobSubmission({...base,slice:true},principal,[machine]).slice,true);
  assert.equal(normalizeJobSubmission(base,principal,[machine]).slice,undefined);
  assert.throws(()=>normalizeJobSubmission({...base,slice:'yes'},principal,[machine]),/半张卡参数无效/);
  assert.throws(()=>normalizeJobSubmission({...base,cards:2,slice:true},principal,[machine]),/只能用一个切片/);
  assert.throws(()=>normalizeJobSubmission({...base,slice:true,placement:{gpuIndices:[0],shared:false}},principal,[machine]),/只能用一个切片/);
  const shell=['/bin/bash','--noprofile','--norc','-i'];
  assert.throws(()=>normalizeJobSubmission({...base,argv:shell,slice:true,borrow:true,interactive:true},principal,[machine]),/借用的带显卡终端只能用整卡/);
  assert.equal(normalizeJobSubmission({...base,argv:shell,slice:true,interactive:true},principal,[machine]).slice,true);
  assert.equal(normalizeJobSubmission({...base,slice:true,borrow:true},principal,[machine]).slice,true);
});

test('automatic server choice sends half cards only where slices are offered and big enough',async()=>{
  const service=(h)=>({machines:[machine],store:{get:()=>({enabled:true}),jobs:[]},refreshGPUQ:async()=>{},maintenanceFor:()=>null,gpuq:{stale:false,hosts:[h]}});
  const user={id:'u',role:'member',enabled:true,limits:{[machine.id]:1},total:4};
  const pick=(h,request)=>selectMachine(service(h),user,{machineSelection:{},minVramGiB:0,cards:1,...request},()=>0);
  assert.equal((await pick(host(),{slice:true})).machine,machine.id);
  assert.equal((await pick(host(),{slice:true,minVramGiB:40})).machine,machine.id);
  await assert.rejects(pick(host(),{slice:true,minVramGiB:60}),/没有已授权/);
  await assert.rejects(pick(host({capabilities:['priority-policy-v1']}),{slice:true}),/没有已授权/);
  await assert.rejects(pick(host({migSlices:[]}),{slice:true}),/没有已授权/);
  assert.equal(sliceCapable(host()),true);
  assert.deepEqual(usableSlices(host(),41).length,4);
});

test('a server that splits cards on demand offers half cards before any exists and says what is wrong with a card',async t=>{
  const onDemand=host({migSlices:[],migOnDemandMiB:42375,migCards:[{card:3,mode:'error',state:'whole',problem:'切分出错，需要管理员看一下：没有权限'},{card:2,mode:'auto',state:'closing',problem:null}]});
  assert.equal(offersSlices(onDemand),true);
  assert.equal(offersSlices(onDemand,41),true);
  assert.equal(offersSlices(onDemand,60),false);
  assert.equal(offersSlices(host({migSlices:[]})),false);
  assert.equal(sliceMiB(onDemand),42375);
  const service={machines:[machine],store:{get:()=>({enabled:true}),jobs:[]},refreshGPUQ:async()=>{},maintenanceFor:()=>null,gpuq:{stale:false,hosts:[onDemand]}};
  const user={id:'u',role:'member',enabled:true,limits:{[machine.id]:1},total:4};
  assert.equal((await selectMachine(service,user,{machineSelection:{},minVramGiB:0,cards:1,slice:true},()=>0)).machine,machine.id);
  assert.equal(sliceCardNote(card(3),onDemand),'切分出错，需要管理员看一下：没有权限');
  assert.equal(sliceCardNote(card(2),onDemand),'正在切回整卡');
  const dir=await mkdtemp(join(tmpdir(),'gpu-mig-cards-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'status.json'),now=Date.now();
  await writeFile(path,JSON.stringify({checkedAt:new Date(now).toISOString(),hosts:[{...onDemand,gpuq:{...onDemand.gpuq,migCards:[...onDemand.gpuq.migCards,{card:9,mode:'auto'},{card:1,mode:'auto',problem:'x'.repeat(300)}]}}]}));
  const status=await readGPUQStatus(path,now,undefined,[machine]);
  assert.deepEqual(status.hosts[0].gpuq.migCards.map(row=>[row.card,row.state,row.problem?.length??null]),[[3,'whole',18],[2,'closing',null],[1,null,200]]);
});

test('a borrowed half is busy in readings, but free to the team\'s automatic picker',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gpu-mig-slices-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'status.json'),now=Date.now();
  const raw=host({migSlices:[slice(0,'busy','J1'),{card:9,state:'free'},slice(1,'free')]});
  await writeFile(path,JSON.stringify({checkedAt:new Date(now).toISOString(),hosts:[raw]}));
  const status=await readGPUQStatus(path,now,undefined,[machine]);
  assert.deepEqual(status.hosts[0].gpuq.migSlices.map(row=>row.card),[0,1]);
  const borrowed=host({jobs:[{id:'Jguest',owner:'guest:ours',state:'RUNNING',assigned_gpu_indices:[0],slice:true}],migSlices:[slice(0,'busy','Jguest'),slice(0,'busy','Jteam')]});
  const team=teamHost(borrowed,{}),[task]=team.tasks;
  assert.deepEqual(team.gpuq.migSlices.map(row=>[row.state,row.jobId,row.memoryUsedMiB]),[['busy',task.id,900],['busy','Jteam',900]]);
  assert.equal(task.slice,true);
  assert.deepEqual(team.gpuq.jobs,[]);
  const snapshot={stale:false,hosts:[team]},options={production:true,snapshot,usable:[machine.id]};
  const totals=resourceTotals([resourceServerView(machine,options)]);
  assert.equal(totals.slices,undefined);
  assert.equal(totals.reclaimableSlices,1);
  assert.equal(totals.reclaimable,undefined);
  assert.equal(totals.busy,1);
  const html=resourceCards({...options,machines:[machine]});
  assert.match(html,/GPU 0 半卡 · 显存 0.9 \/ 41.4 GiB · 利用率 未知/);
  assert.doesNotMatch(html,/data-new-job-gpu="0"|Jguest/);
  const user={id:'member',enabled:true,total:1,limits:{[machine.id]:1}};
  const service={team:true,machines:[machine],store:{get:()=>user,jobs:[]},refreshGPUQ:async()=>{},gpuq:{stale:false,hosts:[borrowed]}};
  const pick=await selectMachine(service,user,{machineSelection:{},cards:1,slice:true});
  assert.equal(pick.selectionSummary.gpuPoolAvailable,true);
  assert.deepEqual(teamHost(borrowed).gpuq.migSlices.map(row=>[row.state,row.jobId]),[['free',null],['busy','Jteam']]);
});

test('the resource page shows each split card\'s halves and counts free halves apart from whole cards',()=>{
  const snapshot={stale:false,hosts:[host()]};
  const html=resourceCards({machines:[machine],production:true,snapshot,metricMode:'memory',selectedGPU:0,usable:[machine.id]});
  assert.match(html,/aria-label="GPU 0 · [^"]*切片 1\/2 在用（每片约 41 GiB）/);
  assert.match(html,/切片 0\/2 在用/);
  assert.equal(sliceCardNote(card(2),host()),'');
  assert.deepEqual(resourceTotals([resourceServerView(machine,{production:true,snapshot})]),{free:2,busy:0,slices:3,queued:0});
  const rows=borrowTargets({machines:[{...machine,borrowed:true}],gpuq:{stale:false,hosts:[host()]}});
  assert.equal(rows[0].idleSlices,3);
  assert.match(formatBorrowTargets(rows),/空闲 2 张（GPU 2, 3），另有空闲半卡 3 个（--slice）/);
});

test('gpuctl run -g 1 --slice asks for one half card and explains what cannot go with it',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gpu-mig-slices-cli-')),session=join(dir,'session.json'),calls=[];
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
  const sent=await gpuctl('run',machine.id,'-g','1','--slice','--min-vram','40','--key','11111111-1111-4111-8111-111111111111','--','python','small.py');
  assert.equal(sent.code,0,sent.stderr);
  const submit=calls.find(call=>call.operation==='jobs.submit').args;
  assert.deepEqual([submit.slice,submit.cards,submit.minVramGiB],[true,1,40]);
  for(const extra of [['-g','2'],['-g','1','--gpu','0'],['-g','1','--min-cards','1']]){
    const refused=await gpuctl('run',machine.id,'--slice',...extra,'--','python','small.py');
    assert.notEqual(refused.code,0);assert.match(refused.stderr,/--slice 只能用一个切片/);
  }
  assert.equal(calls.filter(call=>call.operation==='jobs.submit').length,1);
});
