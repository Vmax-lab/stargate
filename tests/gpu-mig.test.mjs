// Cards in MIG mode reach the portal and gpuctl as plain words, never as free
// whole cards and never as a scheduler fault of the whole server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {readGPUQStatus} from '../gpuq-status.mjs';
import {migCardNote} from '../dist/gpu-allocation.js';
import {resourceCards,resourceServerView,resourceTotals} from '../dist/resources-ui.js';
import {teamHost} from '../teams.mjs';
import {selectMachine} from '../machine-selection.mjs';

const SPLIT='这张卡已切分（MIG），暂不参与整卡调度',EMPTY='已开启切分但还没切好，暂时用不了';
const machine={id:'fixture-node-a',cards:4,model:'RTX 6000D'};
// Readings of a real 4-card server right after `nvidia-smi -mig 1` (see tests/fixtures/nvidia-smi-mig.json).
const card=(index,mig)=>({index,uuid:'GPU-'+index,model:'NVIDIA RTX 6000D',memoryTotalMiB:85651,memoryUsedMiB:0,utilization:mig?null:0,
  temperatureC:20,processesAvailable:true,processes:[],...(mig?{mig}:{})});
const host=(gpus,gpuq={connected:true,health:'ok',observeOnly:false,jobs:[]})=>({id:machine.id,reachable:true,checkedAt:'2026-12-05T08:00:00Z',tasks:[],disks:[],gpus,gpuq});

test('the note says in plain words whether a split card is usable',()=>{
  assert.equal(migCardNote(card(0)),'');
  assert.equal(migCardNote(card(0,{enabled:true,instances:0})),EMPTY);
  assert.equal(migCardNote(card(0,{enabled:true,instances:null})),SPLIT);
  assert.equal(migCardNote(card(0,{enabled:true,instances:3})),'这张卡已切分成 3 个实例（MIG），暂不参与整卡调度');
});

test('portal status keeps the MIG mode and a sane instance count, and nothing for whole cards',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gpu-mig-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'status.json'),now=Date.now();
  const gpus=[card(0,{enabled:true,instances:0}),card(1,{enabled:true,instances:2}),card(2,{enabled:true,instances:-1}),card(3,{enabled:false,instances:1})];
  await writeFile(path,JSON.stringify({checkedAt:new Date(now).toISOString(),hosts:[host(gpus)]}));
  const status=await readGPUQStatus(path,now,undefined,[machine]);
  assert.deepEqual(status.hosts[0].gpus.map(gpu=>gpu.mig??null),[{enabled:true,instances:0},{enabled:true,instances:2},{enabled:true,instances:null},null]);
  assert.equal(status.hosts[0].gpuq.health,'ok');assert.equal(status.hosts[0].gpuq.healthIssue,undefined);
});

test('the resource page names split cards, never counts them free and shows no scheduler fault',()=>{
  const gpus=[card(0,{enabled:true,instances:0}),card(1,{enabled:true,instances:2}),card(2),card(3)];
  const snapshot={stale:false,hosts:[host(gpus,{connected:true,health:'ok',observeOnly:false,jobs:[],schedulableIndices:[2,3]})]};
  for(const metricMode of ['memory','utilization']){
    const html=resourceCards({machines:[machine],production:true,snapshot,metricMode,selectedGPU:0,usable:[machine.id]});
    assert.match(html,/<i class="resource-live"[^>]*><\/i>/);assert.match(html,/<p class="sr-only"><span class="resource-status">监控在线<\/span>/,'nothing out of the ordinary: the dot shows it, the words stay for a screen reader');
    assert.ok(!html.includes('调度异常'),'no scheduler fault');
    assert.match(html,new RegExp(`aria-label="GPU 0 · [^"]*${EMPTY}`));
    assert.match(html,/aria-label="GPU 1 · [^"]*这张卡已切分成 2 个实例（MIG），暂不参与整卡调度/);
    assert.match(html,/<span class="resource-tower-bar split"[^>]*aria-label="GPU 0/);
    assert.match(html,/resource-bay-word" aria-hidden="true">半卡</);assert.doesNotMatch(html,/aria-label="GPU 1 · [^"]*占用未知/);
    assert.match(html,new RegExp(`resource-gpu-owner">${EMPTY}`));
  }
  const view=resourceServerView(machine,{production:true,snapshot});
  assert.deepEqual(resourceTotals([view]),{free:2,busy:0,queued:0});
  // A real scheduler fault of the server still shows as one.
  const degraded=resourceServerView(machine,{production:true,snapshot:{stale:false,hosts:[host(gpus,{connected:true,health:'degraded',observeOnly:false,jobs:[]})]}});
  assert.equal(degraded.status,'监控在线 · 调度异常');
});

test('a team never sees a split card as free, borrowed or not',()=>{
  const gpus=[card(0,{enabled:true,instances:0}),card(1)];
  const jobs=[{id:'Jguest',owner:'guest:ours',state:'RUNNING',assigned_gpu_indices:[0]}];
  const team=teamHost(host(gpus,{connected:true,health:'ok',jobs,schedulableIndices:[1]}),{});
  assert.deepEqual(team.gpus.map(gpu=>gpu.available===true),[false,true]);
  assert.deepEqual(team.gpuq.schedulableIndices,[1]);
});

test('automatic server choice never counts split cards as cards to run on',async()=>{
  const split=card=>({...card,mig:{enabled:true,instances:2}}),machines=[machine];
  const service={machines,store:{get:()=>({enabled:true}),jobs:[]},refreshGPUQ:async()=>{},maintenanceFor:()=>null,
    gpuq:{stale:false,hosts:[host([split(card(0)),split(card(1)),card(2),card(3)],{connected:true,health:'ok',observeOnly:false,jobs:[],schedulableIndices:[2,3]})]}};
  const user={id:'admin',role:'admin',enabled:true,limits:{},total:0};
  const pick=request=>selectMachine(service,user,{machineSelection:{},minVramGiB:0,...request},()=>0);
  assert.equal((await pick({cards:2})).machine,machine.id);
  await assert.rejects(pick({cards:3}),/没有已授权/);
  await assert.rejects(pick({cards:1,placement:{gpuIndices:[0]}}),/没有已授权/);
});

test('gpuctl queue says what each card can take now, and which cards are split',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gpu-mig-cli-')),session=join(dir,'session.json');
  const state={demo:false,taskMetadata:{version:1},jobs:[],users:[],machines:[machine],
    gpuq:{stale:false,checkedAt:'2026-12-05T08:00:00Z',hosts:[{...host([card(0,{enabled:true,instances:0}),card(1,{enabled:true,instances:null}),card(2),card(3),card(4),card(5)],
      {connected:true,health:'ok',observeOnly:false,schedulableIndices:[2],sharing:[{index:3,jobs:2,headroomMiB:10240}],
        jobs:[{id:'Jyield',state:'RUNNING',assigned_gpu_indices:[4],share_gpu:false,yield_policy:'now',priority:0},
          {id:'Jkeep',state:'RUNNING',assigned_gpu_indices:[5],share_gpu:false,yield_policy:'never',priority:2}]}),checkedAt:'2026-12-05T07:59:40Z'}]}};
  const server=createServer(async(req,res)=>{
    let text='';for await(const chunk of req)text+=chunk;const body=JSON.parse(text);res.setHeader('Content-Type','application/json');
    if(body.operation==='community.announcements.pending')return res.end(JSON.stringify({result:{posts:[]}}));
    assert.equal(body.operation,'state');res.end(JSON.stringify({state,principal:{userId:'member',role:'member'}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+server.address().port;
  await writeFile(session,JSON.stringify({url,token:'fixture-session',principal:{userId:'member',role:'member'},machine:machine.id}));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
  const gpuctl=(...args)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'--session-file',session,'--url',url,...args]);let stdout='',stderr='';
    child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));child.stdin.end();
  });
  const shown=await gpuctl('queue');
  assert.equal(shown.code,0,shown.stderr);
  assert.match(shown.stdout,new RegExp(`GPU 0：${EMPTY}\\n  GPU 1：${SPLIT}\\n`));
  const json=await gpuctl('--json','queue');
  assert.equal(json.code,0,json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).data.hosts[0].migGpus.map(row=>[row.index,row.instances]),[[0,0],[1,null]]);
  assert.match(shown.stdout,/2026-12-05T07:59:40Z/);
  assert.match(shown.stdout,/GPU 2：整卡空闲\n  GPU 3：共享中，2 个任务，还可分 10\.0 GiB\n  GPU 4：占用中，P0 任务可立即让位\n  GPU 5：占用中\n/);
  assert.deepEqual(JSON.parse(json.stdout).data.hosts[0].cards.map(row=>row.state),['sliced','sliced','free','shared','busy','busy']);
  state.gpuq.stale=true;const old=await gpuctl('queue');
  assert.match(old.stdout,/GPU 2：读数过期或调度器未连上，当前状态未知/);assert.doesNotMatch(old.stdout,/整卡空闲/);
  assert.ok(JSON.parse(await readFile(session,'utf8')).token);
});
