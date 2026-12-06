import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/model.js';
import {teamChapters} from '../guide.mjs';
import {selectMachine} from '../machine-selection.mjs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {apiPost} from '../client-http.mjs';
import {nativeJobRequest} from '../native-task-metadata.mjs';
import {installJobNotifications} from '../job-notifications.mjs';
import {normalizeAttempt} from '../dist/job-progress.js';
import {randomUUID} from 'node:crypto';

const password='Synthetic-Team-Portal-2026!',client={name:'gpuctl',protocol:2},lane='https://lane.team.test:8443';
const shared=MACHINES[1].id,[private1,,private2]=MACHINES.map(machine=>machine.id);
const gpus=machine=>Array.from({length:machine.cards},(_,index)=>({index,uuid:'GPU-'+index,model:machine.model,memoryTotalMiB:24576,memoryUsedMiB:index?0:9000,utilization:index?0:80,
  processesAvailable:true,processes:index?[]:[{pid:4242,name:'home-secret-process',owner:'home-os-user',memoryUsedMiB:9000,scheduling:{jobId:'J0123456789ab',priority:2}}]}));

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'teams-')),bootstrap=join(dir,'bootstrap'),status=join(dir,'status.json'),calls=[];
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const bridge=async(machine,operation,args)=>{calls.push({machine,operation,args});
    if(operation==='projects.list')return {projects:[{project:'home-secret-project',ownerId:home.member.id}]};
    if(operation==='datasets.list')return {datasets:[{name:'home-secret-data',ownerId:home.member.id}]};
    return {};};
  const teamCalls=[],teamBridge=async(machine,operation,args)=>{teamCalls.push({machine,operation,args});
    if(operation==='projects.list')return {projects:[{project:'team-project',ownerId:team.member.id}]};
    if(operation==='datasets.list')return {datasets:[{name:'team-data',ownerId:team.member.id}]};
    return {items:[]};};
  const home={host:'home.test'},team={host:'team.test'};
  const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin:'http://home.test',secure:false,statusPath:status,bridge,
    teams:[{id:'vision',name:'视觉组',origin:'http://team.test',machines:[shared],bridge:teamBridge,directUploadOrigins:[lane]}]});
  const [,teamService]=service.portals;
  for(const portal of service.portals)clearInterval(portal.executionTimer);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const request=(host,path,{method='GET',data,headers={}}={})=>new Promise((resolve,reject)=>{
    const req=http.request({port:server.address().port,host:'127.0.0.1',method,path,headers:{Host:host,...(data?{'content-type':'application/json'}:{}),...headers}},res=>{
      let text='';res.on('data',part=>text+=part);res.on('end',()=>resolve({status:res.statusCode,text,headers:res.headers,json:()=>JSON.parse(text)}));});
    req.on('error',reject);req.end(data&&JSON.stringify(data));});
  const post=(host,path,data,headers)=>request(host,path,{method:'POST',data:{client,...data},headers});
  const signIn=async(site,username,secret)=>(await post(site.host,'/api/login',{username,password:secret})).json().token;
  const call=async(site,token,operation,args={})=>{const reply=await post(site.host,'/api/call',{operation,args},{Authorization:'Bearer '+token});return {status:reply.status,text:reply.text,...reply.json()};};
  home.admin=await signIn(home,'admin',password);
  team.password=JSON.parse(await readFile(join(dir,'teams/vision/bootstrap.json'),'utf8')).password;
  team.admin=await signIn(team,'admin',team.password);
  for(const [site,username] of [[home,'home-secret-member'],[team,'team-member']]){
    site.member=(await call(site,site.admin,'users.create',{username,password})).result;
    // Members of our own site can never be granted another team's server.
    await call(site,site.admin,'policy.save',{userId:site.member.id,total:2,limits:{[site===home?private1:shared]:2}});
    site.token=await signIn(site,username,password);
  }
  await writeFile(status,JSON.stringify({checkedAt:new Date().toISOString(),hosts:MACHINES.map(machine=>({id:machine.id,reachable:true,gpus:gpus(machine),
    gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:machine.id===shared?[1]:[],jobs:[{id:'J0123456789ab',name:'home-secret-task',owner:'portal:'+home.member.id,state:'RUNNING',assigned_gpu_indices:[0],gpu_count:1}]}}))}));
  for(const portal of service.portals)await portal.refreshGPUQ();
  return {dir,service,teamService,calls,teamCalls,home,team,request,post,call,signIn};
}

test('a team portal shows only its own servers, members and work, to members and admins alike',async t=>{
  const f=await fixture(t),{team}=f;
  for(const token of [team.token,team.admin]){
    const replies=[await f.call(team,token,'state'),await f.call(team,token,'state',{view:'summary'}),await f.call(team,token,'storage.snapshot'),
      await f.call(team,token,'projects.list',{machine:shared}),await f.call(team,token,'projects.catalog'),await f.call(team,token,'projects.retire.list',{machine:shared}),
      await f.call(team,token,'datasets.list',{machine:shared}),await f.call(team,token,'maintenance.status'),await f.call(team,token,'community.info')];
    for(const reply of replies){
      assert.equal(reply.status,200,reply.text);
      assert.doesNotMatch(reply.text,/home-secret|home-os-user|J0123456789ab/);
      for(const id of [private1,private2])assert.ok(!reply.text.includes(id),'other servers do not appear: '+id);
    }
    const state=replies[0].state??replies[0].data??replies[0];
    assert.match(replies[3].text,/team-project/);assert.match(replies[6].text,/team-data/);
  }
  const inventory=await f.request(team.host,'/machines.js',{headers:{Authorization:'Bearer '+team.token}});
  assert.equal(inventory.status,200);assert.ok(inventory.text.includes(shared));assert.ok(!inventory.text.includes(private1));
});

test('our task on a shared server keeps the card in use for the team without any name',async t=>{
  const f=await fixture(t),view=f.teamService.state(f.teamService.principal(f.team.token)),gpu=view.gpuq.hosts[0].gpus[0];
  assert.deepEqual(view.gpuq.hosts.map(host=>host.id),[shared]);
  assert.equal(gpu.memoryUsedMiB,9000);assert.equal(gpu.processes.length,1);assert.equal(gpu.processes[0].task,undefined);assert.equal(gpu.processes[0].owner,null);
  const admin=f.service.state(f.service.principal(f.home.admin));
  assert.match(JSON.stringify(admin.gpuq),/home-secret-task/);
  const owner='portal:'+f.team.member.id;f.service.gpuq.hosts.find(host=>host.id===shared).gpuq.jobs[0].owner=owner;
  const named=f.service.state(f.service.principal(f.home.admin)).gpuq.hosts.find(host=>host.id===shared);
  assert.match(JSON.stringify(named.tasks),/team-member/,'our administrators see who runs a team task');
  const member=f.service.state(f.service.principal(f.home.token)).gpuq.hosts.find(host=>host.id===shared);
  assert.equal(member,undefined,'our members never see another team\'s server');
});

test('accounts are separate, and a team only ever reaches its own data area on the node',async t=>{
  const f=await fixture(t),{home,team}=f;
  assert.equal((await f.post(team.host,'/api/login',{username:'home-secret-member',password})).status,401);
  assert.equal((await f.post(home.host,'/api/login',{username:'team-member',password})).status,401);
  assert.equal((await f.call(team,home.token,'state')).status,401,'a home login is not a team login');
  const before=f.calls.length,own=f.teamCalls.length;
  await f.call(team,team.token,'projects.status',{machine:shared,ownerId:home.member.id,project:'home-secret-project'});
  assert.equal(f.calls.length,before,'the home data area is never asked');assert.ok(f.teamCalls.length>own);
  const calls=f.teamCalls.length,task=await f.call(team,team.admin,'tasks.display.get',{machine:shared,nodeJobId:'J0123456789ab'});
  assert.equal(task.status,404);assert.equal(f.teamCalls.length,calls,'our task on the shared scheduler cannot be read or renamed');
  for(const machine of [private1,'no-such-server'])
    assert.equal((await f.call(team,team.admin,'projects.list',{machine})).error,'请选择列表中的服务器。','a hidden server answers like one that does not exist');
  assert.equal((await f.request('other.test','/')).status,403);
});

test('a pause on a shared server holds for every team on it',async t=>{
  const f=await fixture(t),{home,team}=f;
  await f.call(team,team.admin,'maintenance.set',{scope:'all',enabled:true,reason:'team repair'});
  assert.ok(f.service.maintenanceFor(shared));assert.equal(f.service.maintenanceFor(private1),null);
  await f.call(team,team.admin,'maintenance.set',{scope:'all',enabled:false});
  await f.call(home,home.admin,'maintenance.set',{scope:'all',enabled:true,reason:'home-secret-release'});
  assert.ok(f.teamService.globalMaintenanceActive());
  const status=await f.call(team,team.admin,'maintenance.status');
  assert.match(status.text,/服务器维护中/);assert.doesNotMatch(status.text,/home-secret/);
});

test('automatic server choice never lands ordinary work on another team\'s server; borrowing chooses only those',async t=>{
  const f=await fixture(t),user=f.service.store.users.find(user=>user.role==='admin'),pick=(machineSelection,borrow)=>
    selectMachine(f.service,f.service.store.get(user.id),{machineSelection,cards:1,minVramGiB:0,...(borrow?{borrow:true}:{})},()=>0);
  assert.notEqual((await pick({})).machine,shared);await assert.rejects(pick({candidates:[shared]}),/没有已授权/);
  assert.equal((await pick({},true)).machine,shared);await assert.rejects(pick({candidates:[private1]},true),/没有已授权/);
  f.teamService.gpuq.hosts[0].gpuq.jobs[0].owner='guest:'+f.home.member.id;
  assert.doesNotMatch(JSON.stringify(f.teamService.state(f.teamService.principal(f.team.admin)).gpuq),/home-secret/);
});

test('our submit form learns which servers are borrowed; the team never does',async t=>{
  const f=await fixture(t),admin=f.service.principal(f.home.admin),borrowed=state=>state.machines.filter(machine=>machine.borrowed).map(machine=>machine.id);
  for(const state of [f.service.state(admin),f.service.stateSummary(admin)])assert.deepEqual(borrowed(state),[shared]);
  const team=f.teamService.principal(f.team.admin);
  for(const state of [f.teamService.state(team),f.teamService.stateSummary(team)])assert.deepEqual(borrowed(state),[]);
  assert.equal(f.service.machines.find(machine=>machine.id===shared).borrowed,undefined);
});

test('only our administrators borrow, only by saying so, and members never get the server',async t=>{
  const f=await fixture(t),{home}=f,job=extra=>({machine:shared,cards:1,argv:['python','train.py'],key:randomUUID(),...extra});
  let reply=await f.call(home,home.admin,'jobs.submit',job());
  assert.equal(reply.status,400);assert.match(reply.error,/gpuctl borrow/);
  assert.equal((await f.call(home,home.token,'jobs.submit',job({borrow:true}))).status,403);
  assert.equal((await f.call(home,home.admin,'jobs.submit',job({machine:private1,borrow:true}))).status,400);
  assert.equal((await f.call(home,home.admin,'jobs.submit',job({borrow:true}))).status,200);
  const stored=f.service.store.jobs.find(row=>row.machine===shared);
  assert.equal(stored.borrow,true);assert.equal(nativeJobRequest(f.service,stored).borrow,true);
  assert.equal(nativeJobRequest(f.service,{...stored,machine:private1,borrow:undefined}).borrow,undefined);
  const terminal=extra=>({machine:shared,project:'default',key:randomUUID(),mode:'new',clientId:randomUUID(),...extra});
  reply=await f.call(home,home.admin,'terminal.open',terminal());
  assert.equal(reply.status,400);assert.match(reply.error,/gpuctl borrow/);
  await f.call(home,home.admin,'terminal.open',terminal({borrow:true}));
  assert.equal(f.calls.findLast(call=>call.operation==='terminal.open')?.args.borrow,true);
  assert.ok(!f.service.state(f.service.principal(home.token)).machines.some(machine=>machine.id===shared));
  assert.notEqual((await f.call(home,home.admin,'policy.save',{userId:home.member.id,total:1,limits:{[shared]:1}})).status,200);
  assert.equal((await f.call(home,home.admin,'policy.full',{userId:home.member.id})).status,200);
  assert.equal(f.service.store.get(home.member.id).limits[shared],undefined);
  assert.ok(f.service.store.get(home.member.id).limits[private1]>0);
  // When the team takes the card back, the submitter hears of it without having subscribed.
  clearInterval(f.service.notificationTimer);
  installJobNotifications(f.service,{chatByUserId:{[stored.userId]:'fixture-chat'},send:async()=>{}},{timer:false});
  Object.assign(stored,{state:'PENDING',latestAttempt:{id:'A1',state:'PREEMPTED'}});f.service.captureJobNotifications();f.service.captureJobNotifications();
  const sent=f.service.db.prepare('SELECT payload FROM job_notification_outbox_v2 WHERE job_id=?').all(stored.id);
  assert.equal(sent.length,1);assert.match(sent[0].payload,/收回了显卡/);
});

test('a borrowed terminal whose cards went back says so; other attempts carry no mark',()=>{
  assert.equal(normalizeAttempt({id:'A1',state:'RUNNING',gpus_returned:true}).gpusReturned,true);
  assert.equal(Object.hasOwn(normalizeAttempt({id:'A1',state:'RUNNING'}),'gpusReturned'),false);
});

test('a team sees cards that our tasks borrow as free, like its other idle cards',async t=>{
  const f=await fixture(t),path=join(f.dir,'status.json'),data=JSON.parse(await readFile(path,'utf8'));
  const host=data.hosts.find(row=>row.id===shared),job=host.gpuq.jobs[0];job.owner='guest:'+f.home.member.id;
  for(const gpu of host.gpus)Object.assign(gpu,{processesAvailable:true,processes:[],memoryUsedMiB:0});
  const busy=host.gpus[job.assigned_gpu_indices[0]];
  Object.assign(busy,{utilization:97,memoryUsedMiB:20000,processes:[{pid:7,name:'python',owner:'x',memoryUsedMiB:20000,scheduling:{priority:0,jobId:job.id}}]});
  await writeFile(path,JSON.stringify(data));for(const portal of f.service.portals)await portal.refreshGPUQ();
  const view=service=>service.state(service.principal(service===f.service?f.home.admin:f.team.admin)).gpuq.hosts.find(row=>row.id===shared);
  const team=view(f.teamService),cards=team.gpus.map(({index,uuid,...gpu})=>gpu);
  for(const card of cards)assert.deepEqual(card,cards[0]);
  assert.equal(cards[0].available,true);assert.equal(cards[0].utilization,null);
  assert.deepEqual([team.gpuq.jobs,team.tasks],[[],[]]);
  assert.ok(f.teamService.gpuq.hosts.find(row=>row.id===shared).gpuq.schedulableIndices.includes(busy.index));
  assert.equal(view(f.service).gpus[busy.index].utilization,97,'we still see our own use');
});

test('project groups accept servers of the own site only',async t=>{
  const f=await fixture(t),own=f.service.machines.find(machine=>machine.id!==shared).id,save=(site,machine)=>{
    const ref={machine,project:'demo'};return f.call(site,site.admin,'projects.group.set',{id:crypto.randomUUID(),displayName:'分组',members:[ref],primary:ref});};
  for(const [site,machine] of [[f.home,own],[f.team,shared]])assert.equal((await save(site,machine)).status,200);
  assert.equal((await save(f.team,own)).status,400);
});

test('a team moves files through its own file lane on its own server',async t=>{
  const f=await fixture(t),{home,team}=f;
  assert.match((await f.request(team.host,'/')).headers['content-security-policy'],/connect-src[^;]*https:\/\/lane\.team\.test:8443/);
  assert.doesNotMatch((await f.request(home.host,'/')).headers['content-security-policy'],/lane\.team\.test/);
  const before=f.calls.length;
  await f.call(team,team.token,'files.direct-ticket',{machine:shared,dataset:'team-data',area:'dataset',path:'a.bin',action:'put',uploadId:'11111111-1111-4111-8111-111111111111',totalSize:1});
  assert.equal(f.calls.length,before,'never through our own bridge');
  assert.equal(f.teamCalls.at(-1).operation,'files.direct.prepare');
});

test('the guide of a team never mentions the home portal',async t=>{
  const f=await fixture(t);
  for(const chapter of teamChapters){
    const page=await f.request(f.team.host,'/guide/'+chapter.id);
    assert.equal(page.status,200);assert.doesNotMatch(page.text,/j4rv1s|统一门户|统一身份|AMAX|其他团队/,chapter.id);
  }
  assert.equal((await f.request(f.team.host,'/guide/queue')).headers.location,'/guide');
});

// Teams under a path of our host: https://gpu.example.com/vision.
async function pathPortal(t,{origin='http://home.test',secure=false,port=0,teams}){
  const dir=await mkdtemp(join(tmpdir(),'team-paths-')),bootstrap=join(dir,'bootstrap'),status=join(dir,'status.json'),teamCalls=[];
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  await writeFile(status,JSON.stringify({checkedAt:new Date().toISOString(),hosts:MACHINES.map(machine=>({id:machine.id,reachable:true,gpus:gpus(machine),gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:[],jobs:[]}}))}));
  const teamBridge=async(machine,operation,args)=>{teamCalls.push({machine,operation,args});return {items:[]};};
  const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin,secure,statusPath:status,bridge:async()=>({}),
    teams:teams.map(row=>({machines:[shared],bridge:teamBridge,directUploadOrigins:[lane],...row}))});
  for(const portal of service.portals)clearInterval(portal.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const host=new URL(origin).host;
  const request=(path,{method='GET',data,headers={},site=host}={})=>new Promise((resolve,reject)=>{
    const req=http.request({port:server.address().port,host:'127.0.0.1',method,path,headers:{Host:site,...(data?{'content-type':'application/json'}:{}),...headers}},res=>{
      let text='';res.on('data',part=>text+=part);res.on('end',()=>resolve({status:res.statusCode,text,headers:res.headers,json:()=>JSON.parse(text)}));});
    req.on('error',reject);req.end(data&&JSON.stringify(data));});
  const teamPassword=async id=>JSON.parse(await readFile(join(dir,'teams',id,'bootstrap.json'),'utf8')).password;
  const browserLogin=async(prefix,username,secret,site=host)=>request(prefix+'/api/login',{method:'POST',site,data:{username,password:secret,client:'browser'},headers:{Origin:new URL(origin).protocol+'//'+site}});
  return {dir,service,teamCalls,request,teamPassword,browserLogin};
}
const rootLinks=prefix=>new RegExp(`\\s(?:href|src)="/(?!/|${prefix.slice(1)}/)`);

test('a team under a path of our host gets its own pages, links and addresses below that path',async t=>{
  const f=await pathPortal(t,{teams:[{id:'vision',origin:'http://home.test/vision'}]});
  for(const [path,location] of [['/vision','/vision/'],['/vision?tab=jobs','/vision/?tab=jobs']]){
    const moved=await f.request(path);assert.equal(moved.status,308);assert.equal(moved.headers.location,location);
  }
  const page=await f.request('/vision/');
  assert.equal(page.status,200);assert.doesNotMatch(page.text,rootLinks('/vision'),'every root link carries the team path');
  for(const link of ['href="/vision/guide"','href="/vision/favicon.svg?v=stargate-2"','href="/vision/xterm.css"','src="/vision/xterm.js"','src="/vision/runtime.js"','href="./styles.css"'])
    assert.ok(page.text.includes(link),link);
  assert.doesNotMatch(page.text,/<base\b/);
  const login=await f.request('/vision/auth/login');
  assert.equal(login.status,200);assert.ok(login.text.includes('src="/vision/login.js"'));assert.doesNotMatch(login.text,rootLinks('/vision'));
  const guide=await f.request('/vision/guide/start');
  assert.equal(guide.status,200);assert.ok(guide.text.includes('href="/vision/guide/development"'));assert.doesNotMatch(guide.text,rootLinks('/vision'));
  assert.ok(guide.text.includes('http://home.test/vision/install.sh'),'the guide installs from the team');
  const alias=await f.request('/vision/guide/user');assert.equal(alias.status,302);assert.equal(alias.headers.location,'/vision/guide/start');
  assert.match((await f.request('/vision/install.sh')).text,/origin='http:\/\/home\.test\/vision'/);
  const gpuctl=await f.request('/vision/gpuctl.mjs');
  assert.equal(gpuctl.status,200);assert.ok(gpuctl.text.includes('"http://home.test/vision"'),'the team client carries the team address');
  assert.equal(Buffer.byteLength(gpuctl.text),Number(gpuctl.headers['content-length']));
  const old=await f.request('/vision/api/call',{method:'POST',data:{operation:'state',args:{}}});
  assert.equal(old.status,426);assert.match(old.json().error,/'http:\/\/home\.test\/vision\/install\.sh'/);
  for(const asset of ['/vision/runtime.js','/vision/app.js','/vision/login.js','/vision/vendor/fonts/Geist-Variable.woff2'])assert.equal((await f.request(asset)).status,200,asset);
  assert.match((await f.request('/vision/runtime.js')).text,/GPUQ_OWN_ACCOUNTS=true/);
});

test('our own site is unchanged next to a team under a path',async t=>{
  const f=await pathPortal(t,{teams:[{id:'vision',origin:'http://home.test/vision'}]});
  const page=await f.request('/');
  assert.equal(page.status,200);assert.ok(page.text.includes('href="/guide"'));assert.ok(page.text.includes('src="/runtime.js"'));assert.doesNotMatch(page.text,/\/vision\//);
  assert.match((await f.request('/runtime.js')).text,/GPUQ_OWN_ACCOUNTS=false/);
  assert.equal((await f.request('/guide/user')).headers.location,'/guide/start');
  assert.match((await f.request('/install.sh')).text,/origin='http:\/\/home\.test'\n/);
  assert.equal((await f.request('/auth/login')).status,200);assert.equal((await f.request('/visionary')).status,404);
  const reply=await f.request('/api/login',{method:'POST',data:{username:'admin',password,client}});
  assert.equal(reply.status,200);assert.equal((await f.request('/vision/api/login',{method:'POST',data:{username:'admin',password,client}})).status,401,'our admin is not a team account');
});

test('teams on one host keep their logins apart, from each other and from our site',async t=>{
  const f=await pathPortal(t,{teams:[{id:'vision',origin:'http://home.test/vision'},{id:'audio',origin:'http://home.test/audio'}]});
  const signedIn=await f.browserLogin('/vision','admin',await f.teamPassword('vision'));
  assert.equal(signedIn.status,200,signedIn.text);
  const [cookie]=signedIn.headers['set-cookie'],token=/^team_session_vision=([a-f0-9]{64}); Path=\/; HttpOnly; SameSite=Strict/.exec(cookie)?.[1];
  assert.ok(token,cookie);
  const call=(prefix,cookies)=>f.request(prefix+'/api/call',{method:'POST',data:{operation:'state',args:{}},headers:{Origin:'http://home.test',Cookie:cookies}});
  assert.equal((await call('/vision',`team_session_vision=${token}`)).status,200);
  for(const [prefix,name] of [['/audio','team_session_vision'],['/audio','team_session_audio'],['','team_session_vision'],['','team_session']])
    assert.equal((await call(prefix,`${name}=${token}`)).status,401,`${prefix||'our site'} rejects ${name}`);
  const out=await f.request('/vision/api/call',{method:'POST',data:{operation:'logout',args:{}},headers:{Origin:'http://home.test',Cookie:`team_session_vision=${token}`}});
  assert.match(out.headers['set-cookie'][0],/^team_session_vision=; Path=\/;.*Max-Age=0/);
});

test('over HTTPS a team under a path gets its own __Host- cookie; a team with its own host keeps the old name',async t=>{
  const f=await pathPortal(t,{origin:'https://home.test',secure:true,teams:[{id:'vision',origin:'https://home.test/vision'},{id:'audio',origin:'https://audio.test'}]});
  const path=await f.browserLogin('/vision','admin',await f.teamPassword('vision'));
  assert.match(path.headers['set-cookie'][0],/^__Host-team_session_vision=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  const own=await f.browserLogin('','admin',await f.teamPassword('audio'),'audio.test');
  assert.match(own.headers['set-cookie'][0],/^__Host-team_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
});

test('a team path that our site uses, or that is not one plain segment, is skipped with a log line',async t=>{
  const logs=[];t.mock.method(console,'error',message=>logs.push(message));
  const f=await pathPortal(t,{teams:[{id:'api',origin:'http://home.test/api'},{id:'vendor',origin:'http://home.test/vendor'},{id:'deep',origin:'http://home.test/a/b'},
    {id:'upper',origin:'http://home.test/Vision'},{id:'vision',origin:'http://home.test/vision'},{id:'twin',origin:'http://home.test/vision/'}]});
  assert.equal(f.service.portals.length,2,'only the valid team starts');
  for(const id of ['api','vendor','deep','upper','twin'])assert.ok(logs.some(line=>line.startsWith(`Team portal ${id} did not start`)),id);
  assert.equal((await f.request('/api/login',{method:'POST',data:{username:'admin',password,client}})).status,200,'our API stays ours');
  assert.equal((await f.request('/vendor/fonts/Geist-Variable.woff2')).status,200);
  assert.equal((await f.request('/vision/')).status,200);
});

test('our own members may come in by a path of ours, which leads to our site',async t=>{
  const logs=[];t.mock.method(console,'error',message=>logs.push(message));
  const f=await pathPortal(t,{teams:[{id:'xz',origin:'http://home.test/xz',home:true},{id:'vision',origin:'http://home.test/vision'},
    {id:'twin',origin:'http://home.test/xz'},{id:'again',origin:'http://home.test/vision',home:true},{id:'away',origin:'http://other.test/ours',home:true},{id:'guide',origin:'http://home.test/guide',home:true}]});
  assert.equal(f.service.portals.length,2,'a path of ours starts no portal');
  for(const [path,location] of [['/xz','/'],['/xz/','/'],['/xz?tab=jobs','/?tab=jobs'],['/xz/guide/start','/guide/start'],['/xz//evil.test/','/evil.test/']]){
    const moved=await f.request(path);assert.equal(moved.status,302,path);assert.equal(moved.headers.location,location,path);
  }
  assert.ok(logs.some(line=>line.startsWith('Team portal twin did not start')));
  for(const origin of ['http://home.test/vision','http://other.test/ours','http://home.test/guide'])assert.ok(logs.some(line=>line.startsWith(`Our path ${origin} was skipped`)),origin);
  assert.equal((await f.request('/vision/')).status,200);assert.equal((await f.request('/guide/user')).status,302);assert.equal((await f.request('/xzz')).status,404);
});

test('a chat picture of a team under a path is fetched below that path',async t=>{
  const f=await pathPortal(t,{teams:[{id:'vision',origin:'http://home.test/vision'}]});
  const token=(await f.request('/vision/api/login',{method:'POST',data:{username:'admin',password:await f.teamPassword('vision'),client}})).json().token;
  const picture=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBPVP8 '),Buffer.alloc(32,7)]);
  const sent=await f.request('/vision/api/call',{method:'POST',headers:{Authorization:'Bearer '+token},
    data:{client,operation:'community.chat.send',args:{key:crypto.randomUUID(),image:{type:'image/webp',data:picture.toString('base64'),width:320,height:200}}}});
  assert.equal(sent.status,200,sent.text);
  const url=new URL(sent.json().result.message.image.url,'http://home.test/vision/');
  assert.equal(url.pathname,'/vision/community/chat-images/'+sent.json().result.message.id);
  assert.equal((await f.request(url.pathname,{headers:{Authorization:'Bearer '+token}})).status,200);
});

test('a team under a path keeps its content policy and its own file lane',async t=>{
  const f=await pathPortal(t,{teams:[{id:'vision',origin:'http://home.test/vision'}]});
  const team=(await f.request('/vision/')).headers['content-security-policy'],home=(await f.request('/')).headers['content-security-policy'];
  assert.match(team,/connect-src 'self' https:\/\/lane\.team\.test:8443;/);assert.match(team,/base-uri 'none'/);
  assert.equal(team.replace(/'nonce-[^']+'/,'').replace(' https://lane.team.test:8443',''),home.replace(/'nonce-[^']+'/,''));
  const token=(await f.request('/vision/api/login',{method:'POST',data:{username:'admin',password:await f.teamPassword('vision'),client}})).json().token;
  const ticket=await f.request('/vision/api/call',{method:'POST',data:{client,operation:'files.direct-ticket',args:{machine:shared,dataset:'team-data',area:'dataset',path:'a.bin',action:'put',uploadId:'11111111-1111-4111-8111-111111111111',totalSize:1}},headers:{Authorization:'Bearer '+token}});
  assert.notEqual(ticket.status,404,ticket.text);assert.equal(f.teamCalls.at(-1).operation,'files.direct.prepare');
});

test('gpuctl sends a team path address to that team and keeps the path as its portal address',async t=>{
  const sent=[];await apiPost('https://gpu.example.com/vision/','call',{operation:'state'},{fetchImpl:async url=>{sent.push(String(url));return Response.json({ok:true});}});
  assert.deepEqual(sent,['https://gpu.example.com/vision/api/call']);
  const reserved=http.createServer();await new Promise(resolve=>reserved.listen(0,'127.0.0.1',resolve));
  const port=reserved.address().port;await new Promise(resolve=>reserved.close(resolve));
  const home='http://127.0.0.1:'+port,f=await pathPortal(t,{origin:home,port,teams:[{id:'vision',origin:home+'/vision'}]}),session=join(f.dir,'session.json');
  const cli=(args,input='')=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[fileURLToPath(new URL('../cli.mjs',import.meta.url)),'--session-file',session,...args],{env:{...process.env,GPUQ_URL:''}});
    let out='',err='';child.stdout.on('data',part=>out+=part);child.stderr.on('data',part=>err+=part);child.on('error',reject);child.on('close',code=>resolve({code,out,err}));child.stdin.end(input);});
  const login=await cli(['login','admin','--url',home+'/vision/','--password-stdin'],await f.teamPassword('vision')+'\n');
  assert.equal(login.code,0,login.err);assert.equal(JSON.parse(await readFile(session,'utf8')).url,home+'/vision');
  const state=await cli(['state','--json']);
  assert.equal(state.code,0,state.err);assert.ok(state.out.includes(shared));assert.ok(!state.out.includes(private1),'only the team servers');
  for(const url of [home+'/a/b',home+'/Vision',home+'/vision?x=1','http://user:secret@127.0.0.1:'+port+'/vision']){
    const wrong=await cli(['state','--url',url]);assert.equal(wrong.code,1,url);assert.match(wrong.err,/最多带一段路径/);
  }
  const elsewhere=await cli(['state','--url',home]);
  assert.equal(elsewhere.code,1);assert.match(elsewhere.err,/请先登录/,'the team login is not used for our site');
});
