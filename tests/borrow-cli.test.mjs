import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {borrowTargets,formatBorrowTargets} from '../borrow-cli.mjs';

test('gpuctl borrow lists other teams\' idle cards and marks only borrowed work',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'borrow-cli-')),session=join(dir,'session.json'),calls=[];
  const state={demo:false,taskMetadata:{version:1},jobs:[],users:[],
    machines:[{id:'own-server',model:'RTX 4090',cards:8},{id:'team-server',model:'RTX 6000D',cards:4,borrowed:true}],
    gpuq:{stale:false,hosts:[{id:'team-server',reachable:true,gpus:[],gpuq:{connected:true,schedulableIndices:[1,3]}}]}};
  const server=createServer(async(req,res)=>{
    let text='';for await(const chunk of req)text+=chunk;const body=JSON.parse(text);res.setHeader('Content-Type','application/json');
    if(body.operation==='community.announcements.pending')return res.end(JSON.stringify({result:{posts:[]}}));
    calls.push(body);
    if(body.operation==='state')return res.end(JSON.stringify({state,principal:{userId:'admin',role:'admin'}}));
    assert.equal(body.operation,'jobs.submit');res.end(JSON.stringify({result:{...body.args,id:'22222222-2222-4222-8222-222222222222',state:'SUBMITTING'}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const url='http://127.0.0.1:'+server.address().port;
  await writeFile(session,JSON.stringify({url,token:'fixture-session',principal:{userId:'admin',role:'admin'},machine:'own-server'}));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
  const gpuctl=(...args)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'--session-file',session,'--url',url,...args]);let stdout='',stderr='';
    child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));child.stdin.end();
  });
  const listed=await gpuctl('borrow');
  assert.equal(listed.code,0,listed.stderr);assert.match(listed.stdout,/team-server .*空闲 2 张（GPU 1, 3）/);assert.doesNotMatch(listed.stdout,/own-server/);
  const named=await gpuctl('--json','borrow','run','team-server','-g','2','--project','demo','--key','11111111-1111-4111-8111-111111111111','--','python','train.py');
  assert.equal(named.code,0,named.stderr);
  assert.deepEqual([calls.at(-1).args.machine,calls.at(-1).args.borrow,calls.at(-1).args.cards],['team-server',true,2]);
  const automatic=await gpuctl('--json','borrow','run','-g','1','--project','demo','--','python','train.py');
  assert.equal(automatic.code,0,automatic.stderr);assert.equal(calls.at(-1).args.borrow,true);assert.equal(calls.at(-1).args.machine,'auto');
  const ordinary=await gpuctl('--json','run','own-server','-g','1','--project','demo','--','python','train.py');
  assert.equal(ordinary.code,0,ordinary.stderr);assert.equal(Object.hasOwn(calls.at(-1).args,'borrow'),false);
  const ranked=await gpuctl('borrow','run','team-server','-g','1','--priority','high','--','true');
  assert.notEqual(ranked.code,0);assert.match(ranked.stderr,/固定按“空闲”运行/);
  const unnamed=await gpuctl('borrow','ssh');
  assert.notEqual(unnamed.code,0);assert.match(unnamed.stderr,/gpuctl borrow ssh SERVER/);
});

test('borrow targets keep unknown idle cards unknown',()=>{
  const rows=borrowTargets({machines:[{id:'team-server',cards:4,borrowed:true}],gpuq:{stale:true,hosts:[]}});
  assert.deepEqual(rows,[{machine:'team-server',model:null,cards:4,idle:null}]);
  assert.match(formatBorrowTargets(rows),/空闲情况未知/);
  assert.match(formatBorrowTargets([]),/只限平台管理员/);
});
