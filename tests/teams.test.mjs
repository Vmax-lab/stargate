import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/model.js';
import {teamChapters} from '../guide.mjs';
import {selectMachine} from '../machine-selection.mjs';
import {nativeJobRequest} from '../native-task-metadata.mjs';
import {installJobNotifications} from '../job-notifications.mjs';
import {normalizeAttempt} from '../dist/job-progress.js';
import {randomBytes,randomUUID} from 'node:crypto';

const password='Synthetic-Team-Portal-2026!',client={name:'gpuctl',protocol:2},lane='https://lane.team.test:8443';
const shared=MACHINES[1].id,[private1,,private2]=MACHINES.map(machine=>machine.id);
const gpus=machine=>Array.from({length:machine.cards},(_,index)=>({index,uuid:'GPU-'+index,model:machine.model,memoryTotalMiB:24576,memoryUsedMiB:index?0:9000,utilization:index?0:80,
  processesAvailable:true,processes:index?[]:[{pid:4242,name:'home-secret-process',owner:'home-os-user',memoryUsedMiB:9000,scheduling:{jobId:'J0123456789ab',priority:2}}]}));

async function fixture(t,{site,extraOrigins,directUploadOrigins}={}){
  const dir=await mkdtemp(join(tmpdir(),'teams-')),bootstrap=join(dir,'bootstrap'),status=join(dir,'status.json'),calls=[];
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  if(extraOrigins)await writeFile(join(dir,'direct-upload-origins.json'),JSON.stringify(extraOrigins),{mode:0o600});
  if(site!==undefined)await writeFile(join(dir,'site.json'),site);
  const bridge=async(machine,operation,args)=>{calls.push({machine,operation,args});
    if(operation==='projects.list')return {projects:[{project:'home-secret-project',ownerId:home.member.id}]};
    if(operation==='datasets.list')return {datasets:[{name:'home-secret-data',ownerId:home.member.id}]};
    return {};};
  const teamCalls=[],teamBridge=async(machine,operation,args)=>{teamCalls.push({machine,operation,args});
    if(operation==='projects.list')return {projects:[{project:'team-project',ownerId:team.member.id}]};
    if(operation==='projects.status')return {project:args.project,ownerId:args.ownerId};
    if(operation==='datasets.list')return {datasets:[{name:'team-data',ownerId:team.member.id}]};
    if(operation==='files.direct.prepare')return {available:true,grantId:args.uploadId??randomUUID(),ticket:randomBytes(32).toString('hex'),endpoint:lane,
      certificateSha256:'a'.repeat(64),expiresAt:Date.now()/1000+300,chunkBytes:1024**2,file:{size:1}};
    return {items:[]};};
  const home={host:'home.test'},team={host:'team.test'},audio={host:'audio.test'};
  const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin:'http://home.test',secure:false,statusPath:status,bridge,directUploadOrigins,
    teams:[{id:'vision',name:'视觉组',origin:'http://team.test',machines:[shared],bridge:teamBridge,directUploadOrigins:[lane]},
      {id:'audio',origin:'http://audio.test/',machines:[shared],bridge:async()=>({items:[]})}]});
  const [,teamService,audioService]=service.portals;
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
  // Our administrator, signed in to our site, takes a code there and brings it to the team's host.
  const enter=async(token,{id='vision',teamCookie}={})=>{
    const minted=await request(home.host,'/auth/enter/'+id,{headers:{Cookie:'team_session='+token,'Sec-Fetch-Site':'same-origin'}});
    if(minted.status!==302||!/^http:\/\//.test(minted.headers.location))return {minted};
    const to=new URL(minted.headers.location),arrived=await request(to.host,to.pathname+to.search,{headers:{'Sec-Fetch-Site':'same-site',...(teamCookie?{Cookie:teamCookie}:{})}});
    return {minted,to,arrived,token:/^team_session=([a-f0-9]{64});/.exec(arrived.headers['set-cookie']?.[0]||'')?.[1]};
  };
  team.admin=(await enter(home.admin)).token;
  for(const [site,username] of [[home,'home-secret-member'],[team,'team-member']]){
    site.member=(await call(site,site.admin,'users.create',{username,password})).result;
    // Members of our own site can never be granted another team's server.
    await call(site,site.admin,'policy.save',{userId:site.member.id,total:2,limits:{[site===home?private1:shared]:2}});
    site.token=await signIn(site,username,password);
  }
  await writeFile(status,JSON.stringify({checkedAt:new Date().toISOString(),hosts:MACHINES.map(machine=>({id:machine.id,reachable:true,gpus:gpus(machine),
    gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:machine.id===shared?gpus(machine).slice(1).map(gpu=>gpu.index):[],jobs:[{id:'J0123456789ab',name:'home-secret-task',owner:'portal:'+home.member.id,state:'RUNNING',assigned_gpu_indices:[0],gpu_count:1}]}}))}));
  for(const portal of service.portals)await portal.refreshGPUQ();
  return {dir,server,service,teamService,audioService,calls,teamCalls,home,team,audio,request,post,call,signIn,enter};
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
  assert.equal((await f.call(team,team.token,'projects.status',{machine:shared,ownerId:home.member.id,project:'home-secret-project'})).status,404);
  assert.equal(f.teamCalls.length,own,'known foreign projects never reach the team bridge');
  const local=await f.call(team,team.admin,'projects.status',{machine:shared,ownerId:team.member.id,project:'team-project'});
  assert.equal(local.status,200,local.error);assert.equal(local.result.project,'team-project');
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
  Object.assign(f.teamService.gpuq.hosts[0].gpuq.jobs[0],{owner:'guest:'+f.home.member.id,name:'测试借用'});
  const {gpuq}=f.teamService.state(f.teamService.principal(f.team.admin));
  assert.doesNotMatch(JSON.stringify(gpuq),/home-secret/);
  assert.deepEqual(gpuq.hosts[0].tasks[0].submitter,{name:'平台管理员'},'never use the login as a display name');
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

test('borrowed cards show real readings and a display-only task to the team, but remain selectable',async t=>{
  const f=await fixture(t),path=join(f.dir,'status.json'),data=JSON.parse(await readFile(path,'utf8'));
  const host=data.hosts.find(row=>row.id===shared),job=host.gpuq.jobs[0],admin=f.service.store.users.find(u=>u.role==='admin');
  Object.assign(job,{owner:'guest:'+admin.id,name:'portal-01234567',state_reason:'private-reason',
    display_metadata:{name:'试验甲',description:'private-notes',submitter:{name:'old-name',username:'private-login'}}});
  host.gpuq.jobs.push({...job,id:'J0123456789ac',state:'PENDING',name:'queued-secret',assigned_gpu_indices:[],display_metadata:null});
  Object.assign(host.gpus[1],{memoryUsedMiB:512,utilization:2,temperatureC:41,powerDrawW:23});
  host.tasks=host.gpuq.jobs; // The probe also sends this list. It is never a public catalog.
  await writeFile(path,JSON.stringify(data));for(const portal of f.service.portals)await portal.refreshGPUQ();
  for(const token of [f.team.admin,f.team.token]){
    const state=(await f.call(f.team,token,'state')).state,team=state.gpuq.hosts[0],gpu=team.gpus[0];
    assert.equal(gpu.memoryUsedMiB,9000);
    assert.equal(gpu.utilization,80);
    assert.notEqual(gpu.available,true);
    assert.equal(gpu.reclaimable,true);
    assert.ok(team.gpuq.schedulableIndices.includes(0));
    // Keep the blue flag on exactly the borrowed cards. Idle cards now show the actual sample, too.
    assert.deepEqual(team.gpus.filter(gpu=>gpu.lent).map(gpu=>gpu.index),job.assigned_gpu_indices);
    for(const card of team.gpus.slice(1)){
      assert.equal(card.available,true);assert.equal(card.reclaimable,undefined);
      for(const key of ['memoryUsedMiB','utilization','temperatureC','powerDrawW'])
        assert.equal(card[key],host.gpus[card.index][key]??null);
    }
    assert.deepEqual(team.gpuq.jobs,[]);
    assert.equal(team.tasks.length,1);
    const [task]=team.tasks;
    assert.equal(task.source,'borrowed');
    assert.equal(task.name,'试验甲');
    assert.deepEqual(task.submitter,{name:admin.name});
    assert.deepEqual(task.assignedGpuIndices,[0]);
    assert.deepEqual(gpu.processes[0].task,task);
    assert.equal(gpu.processes[0].memoryUsedMiB,9000);
    assert.deepEqual(state.jobs,[]);
    assert.equal(state.jobsTotal,0);
    assert.doesNotMatch(JSON.stringify(state.gpuq),/guest:|home-secret|home-os|J0123456789a|portal-01234567|private-|old-name|queued-secret|builtin-admin/);
  }
  const own=f.service.state(f.service.principal(f.home.admin)).gpuq.hosts.find(row=>row.id===shared);
  assert.equal(own.gpus[0].utilization,80);
  assert.equal(own.gpuq.jobs[0].owner,job.owner);
  assert.equal(own.gpuq.jobs.length,2);
  const choice=await selectMachine(f.teamService,f.teamService.store.get(f.team.member.id),{machineSelection:{},cards:1,placement:{gpuIndices:[0]}});
  assert.equal(choice.selectionSummary.gpuPoolAvailable,true);
  assert.equal(choice.selectionSummary.queuedJobs,0);
  // gpuctl permits HTTP only on loopback. Route the actual client to the same team virtual host.
  const cli=http.createServer((req,res)=>{req.headers.host=f.team.host;f.server.emit('request',req,res);});
  await new Promise(resolve=>cli.listen(0,'127.0.0.1',resolve));
  t.after(()=>cli.close());
  const url='http://127.0.0.1:'+cli.address().port,session=join(f.dir,'session.json');
  await writeFile(session,JSON.stringify({url,token:f.team.token,principal:f.teamService.principal(f.team.token),machine:shared}));
  const run=async(...args)=>(await promisify(execFile)(process.execPath,[join(import.meta.dirname,'..','cli.mjs'),'--url',url,'--session-file',session,...args])).stdout;
  const queue=await run('queue','--machine',shared);
  assert.match(queue,/借用.*试验甲.*管理员.*GPU 0.*8\.8.*80%/);
  assert.match(queue,/立即让出/);
  const json=await run('queue','--json');
  assert.doesNotMatch(queue+json,/J0123456789a|private-|guest:|builtin-admin|queued-secret|home-secret/);
  const [item]=JSON.parse(json).data.hosts[0].tasks;
  assert.deepEqual(item.readings,[{index:0,memoryUsedMiB:9000,memoryTotalMiB:24576,utilization:80}]);
  assert.deepEqual(JSON.parse(await run('jobs','--json')).data,[]);
  const sent=await f.call(f.team,f.team.token,'jobs.submit',{machine:shared,cards:1,placement:{gpuIndices:[0]},key:randomUUID(),argv:['true']});
  assert.equal(sent.status,200,sent.error);
  const [jobOnTeam]=f.teamService.store.jobs;
  assert.deepEqual(jobOnTeam.placement.gpuIndices,[0]);
  assert.equal(jobOnTeam.userId,f.team.member.id);
  assert.equal(nativeJobRequest(f.teamService,jobOnTeam).borrow,undefined);
});

test('team members and admins cannot open, act on or fetch the output of a borrowed task',async t=>{
  const f=await fixture(t),{team,home}=f;
  const created=await f.call(home,home.admin,'jobs.submit',{machine:shared,project:'private-project',cards:1,borrow:true,key:randomUUID(),argv:['private-command']});
  assert.equal(created.status,200,created.error);
  const job=f.service.store.jobs[0],host=f.teamService.gpuq.hosts[0],native=host.gpuq.jobs[0];
  Object.assign(native,{owner:'guest:'+job.userId,name:'借用示例'});
  job.nodeJobId=native.id;
  const calls=f.calls.length,teamCalls=f.teamCalls.length;
  for(const token of [team.token,team.admin]){
    const ticket=await f.call(team,token,'files.direct-ticket',{machine:shared,area:'output',runId:job.id,project:'private-project',action:'get',path:'result.bin'});
    assert.equal(ticket.status,404,'a foreign run cannot mint a direct download even without an ownerId');
    const view=f.teamService.state(f.teamService.principal(token)),[task]=view.gpuq.hosts[0].tasks;
    assert.equal(task.source,'borrowed');
    assert.doesNotMatch(JSON.stringify(view),/private-command|private-project|home-secret|guest:|J0123456789ab/);
    assert.ok(!JSON.stringify(view).includes(job.id));
    for(const jobId of [task.id,job.id,native.id]){
      for(const op of ['state','jobs.logs','jobs.watch','jobs.diagnostics','jobs.completion','jobs.cancel','outputs.delete','community.notes.create']){
        const args=op==='community.notes.create'?{jobId,key:randomUUID(),body:'测试'}:{jobId};
        const reply=await f.call(team,token,op,args);
        assert.ok([400,403,404].includes(reply.status),op+' '+reply.status);
      }
    }
    const project={machine:shared,project:'private-project',ownerId:job.userId};
    const output={...project,area:'output',runId:job.id,path:'result.bin'};
    for(const [op,args] of [
      ['tasks.display.get',{machine:shared,nodeJobId:native.id}],
      ['tasks.display.set',{machine:shared,nodeJobId:native.id,name:'测试',description:''}],
      ['files.list',output],['files.get',output],['files.list',{...output,ownerId:undefined}],
      ['projects.status',project],['files.list',{...project,area:'code'}],
      ['terminal.open',{...project,mode:'new',key:randomUUID(),clientId:randomUUID()}],
      ['terminal.open',{...project,mode:'reconnect',id:job.id,key:randomUUID(),clientId:randomUUID()}]
    ]){
      const reply=await f.call(team,token,op,args);
      assert.ok([400,403,404].includes(reply.status),op+' '+reply.status);
    }
  }
  assert.equal(f.calls.length,calls,'no request reaches the home data area');
  assert.equal(f.teamCalls.length,teamCalls,'the team rejects access before calling its bridge');
});

test('anonymous busy display is set and audited only by administrators of each site',async t=>{
  const f=await fixture(t),{home,team}=f,operation='settings.anonymous-busy.set';
  const path=join(f.dir,'status.json'),data=JSON.parse(await readFile(path,'utf8')),host=data.hosts.find(row=>row.id===shared);
  const borrowed={id:'J0123456789ac',name:'borrowed-task',owner:'guest:'+home.member.id,state:'RUNNING',assigned_gpu_indices:[1]};
  host.gpuq.jobs.push(borrowed);
  Object.assign(host.gpus[1],{utilization:97,memoryUsedMiB:20000,processes:[{pid:7,name:'borrowed-process',memoryUsedMiB:20000,scheduling:{priority:0,jobId:borrowed.id}}]});
  await writeFile(path,JSON.stringify(data));await f.teamService.refreshGPUQ();

  const state=async(site,token)=>{const reply=await f.call(site,token,'state');assert.equal(reply.status,200,reply.text);return reply.state;};
  const teamView=await state(team,team.token),teamAdminView=await state(team,team.admin);
  assert.equal(teamView.gpuq.hosts[0].gpus[1].utilization,97);
  assert.equal(teamView.gpuq.hosts[0].tasks[0].name,'borrowed-task');
  assert.equal(teamAdminView.anonymousBusyDisplay,true);
  assert.equal((await state(home,home.admin)).anonymousBusyDisplay,true);
  assert.equal(Object.hasOwn(teamView,'anonymousBusyDisplay'),false);
  const refused=await f.call(team,team.token,operation,{enabled:false});
  assert.equal(refused.status,403);
  assert.equal((await f.call(team,home.admin,operation,{enabled:false})).status,401);

  const create=await f.call(team,team.admin,'users.create',{username:'no-grant',password});
  assert.equal(create.status,200,create.text);
  const noGrant=await f.signIn(team,'no-grant',password);
  const initial=await state(team,noGrant);
  assert.equal(initial.gpuq.hosts[0].displayMasked,true);
  assert.doesNotMatch(JSON.stringify(initial.gpuq),/borrowed-|guest:|reclaimable/);
  const result=await f.call(team,team.admin,operation,{enabled:false,unused:'ignored'});
  assert.equal(result.status,200,result.text);
  assert.deepEqual(result.result,{enabled:false});
  const audit=service=>service.db.prepare('SELECT actor,outcome FROM audit WHERE operation=? ORDER BY id').all(operation).map(row=>({...row}));
  assert.deepEqual(audit(f.teamService),[{actor:'admin',outcome:'disabled'}]);
  assert.deepEqual(audit(f.service),[]);
  assert.equal((await state(home,home.admin)).anonymousBusyDisplay,true);
  assert.equal((await state(team,team.admin)).anonymousBusyDisplay,false);
  assert.deepEqual((await state(team,team.token)).gpuq,teamView.gpuq);
  assert.deepEqual((await state(team,team.admin)).gpuq,teamAdminView.gpuq);

  const now=await state(team,noGrant),gpuq=now.gpuq.hosts[0];
  assert.equal(Object.hasOwn(now,'anonymousBusyDisplay'),false);
  assert.deepEqual(now.jobs,[]);
  assert.equal(Object.hasOwn(gpuq,'tasks'),false);
  assert.doesNotMatch(JSON.stringify(gpuq),/borrowed-|guest:|reclaimable/);
  assert.deepEqual(gpuq.gpus[0].processes,[{name:'使用中',memoryUsedMiB:9000}]);
  assert.equal(gpuq.gpus[0].utilization,80);
  for(const gpu of gpuq.gpus.slice(1)){
    assert.equal(gpu.available,true);
    assert.equal(gpu.utilization,null);
    assert.deepEqual(gpu.processes,[]);
  }
  for(const [op,args] of [
    ['jobs.history.list',{machine:shared}],['projects.list',{machine:shared}],
    ['jobs.submit',{machine:shared,project:'fixture',cards:1,argv:['true']}]
  ])assert.equal((await f.call(team,noGrant,op,args)).status,403,op);

  assert.equal((await f.call(home,home.admin,operation,{enabled:false})).status,200);
  assert.equal((await f.call(team,team.admin,operation,{enabled:true})).status,200);
  assert.equal((await state(home,home.admin)).anonymousBusyDisplay,false);
  assert.equal((await state(team,noGrant)).gpuq.hosts[0].displayMasked,true);
  assert.deepEqual(audit(f.teamService),[{actor:'admin',outcome:'disabled'},{actor:'admin',outcome:'enabled'}]);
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
  assert.ok((await f.request(home.host,'/')).text.includes('src="/runtime.js"'),'a team on its own host leaves our root as it was');
  const before=f.calls.length;
  await f.call(team,team.token,'files.direct-ticket',{machine:shared,dataset:'team-data',area:'dataset',path:'a.bin',action:'put',uploadId:'11111111-1111-4111-8111-111111111111',totalSize:1});
  assert.equal(f.calls.length,before,'never through our own bridge');
  assert.equal(f.teamCalls.at(-1).operation,'files.direct.prepare');
});

test('the guide of a team never mentions the home portal',async t=>{
  const f=await fixture(t);
  for(const chapter of teamChapters){
    const page=await f.request(f.team.host,'/guide/'+chapter.id);
    assert.equal(page.status,200);assert.doesNotMatch(page.text,/j4rv1s|统一门户|统一身份|AMAX|其他团队|home\.test/,chapter.id);
  }
  assert.equal((await f.request(f.team.host,'/guide/queue')).headers.location,'/guide');
});


const cookieOf=reply=>reply.headers['set-cookie']?.[0]?.split(';')[0];
const teamCall=(f,site,Cookie,operation,args={})=>f.request(site.host,'/api/call',{method:'POST',data:{operation,args},headers:{Origin:'http://'+site.host,Cookie}});

test('a team row with a path, or a row for our own site, stops the portal before anything opens',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'team-rows-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const bootstrap=join(dir,'bootstrap');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const start=teams=>createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin:'https://gpu.example.test',secure:true,bridge:async()=>({}),teams:teams.map(row=>({machines:[shared],bridge:async()=>({}),...row}))});
  for(const [teams,message] of [
    [[{id:'vision',origin:'https://gpu.example.test/vision'}],/不带路径/],
    [[{id:'vision',origin:'https://vision.amax.example.test/vision'}],/不带路径/],
    [[{id:'xz',origin:'https://gpu.example.test/xz',home:true}],/home/],
    [[{id:'ours',origin:'https://ours.amax.example.test',home:true}],/home/],
    [[{id:'vision',origin:'https://gpu.example.test'}],/已是主站或另一个团队的域名/],
    [[{id:'vision',origin:'https://vision.amax.example.test'},{id:'twin',origin:'https://vision.amax.example.test/'}],/已是主站或另一个团队的域名/],
    [[{id:'vision',origin:'https://vision.amax.example.test'},{id:'vision',origin:'https://other.amax.example.test'}],/不能重复/],
    [[{id:'../x',origin:'https://x.amax.example.test'}],/只用字母/],
    [[{id:'vision',origin:'https://vision.amax.example.test/?x=1'}],/不带路径/],
    [[{id:'vision',origin:'vision.amax.example.test'}],/不带路径/],
    [[{id:'vision',origin:'http://vision.amax.example.test'}],/https/],
    // Cookies do not keep ports apart: another port is still the same host.
    [[{id:'vision',origin:'https://gpu.example.test:8443'}],/gpu\.example\.test 已是主站/],
    [[{id:'vision',origin:'https://vision.amax.example.test'},{id:'twin',origin:'https://vision.amax.example.test:444'}],/vision\.amax\.example\.test 已是主站或另一个团队/],
  ])await assert.rejects(start(teams),message,JSON.stringify(teams));
  await assert.rejects(readFile(join(dir,'portal.sqlite')),{code:'ENOENT'},'nothing was opened');
});

test('our root is our own site: no entrance, no team code, no remembered site',async t=>{
  const f=await fixture(t),{home,team}=f;
  for(const path of ['/','/index.html','/?switch','/?switch&missing']){
    const page=await f.request(home.host,path);
    assert.equal(page.status,200,path);assert.ok(page.text.includes('src="/runtime.js"'),path);
    assert.doesNotMatch(page.text,/action="\/enter"|团队代码|vision|team\.test/,path);assert.equal(page.headers['set-cookie'],undefined,path);
  }
  assert.match((await f.request(home.host,'/runtime.js')).text,/GPUQ_HAS_SESSION=false/,'not signed in: the page goes on to our sign-in');
  assert.match((await f.request(home.host,'/runtime.js')).text,/GPUQ_SITE=null;/,'our own site names no team');
  assert.match((await f.request(team.host,'/runtime.js')).text,/GPUQ_SITE=\{"name":"视觉组"\};/,'a team site names its team, even before sign-in');
  // A team without a name in teams.json shows no name at all, never its id.
  const unnamed=(await f.request(f.audio.host,'/runtime.js')).text;assert.match(unnamed,/GPUQ_SITE=null;/);assert.doesNotMatch(unnamed,/audio/);
  for(const path of ['/enter?team=vision','/vision','/vision/','/xz','/entrance.html'])assert.equal((await f.request(home.host,path)).status,404,path);
  const signedIn=await f.post(home.host,'/api/login',{username:'admin',password,client:'browser'},{Origin:'http://home.test'});
  assert.deepEqual(signedIn.headers['set-cookie'].map(cookie=>cookie.split('=')[0]),['team_session'],'only the session, no site hint');
  const Cookie=cookieOf(signedIn);
  assert.equal((await f.request(home.host,'/',{headers:{Cookie}})).headers['set-cookie'],undefined);
  const again=await f.request(home.host,'/auth/login',{headers:{Cookie}});
  assert.equal(again.status,302,'signed in already');assert.equal(again.headers.location,'/');
  assert.equal((await f.request(home.host,'/auth/login?prompt=login',{headers:{Cookie}})).status,200);
  assert.equal((await f.request(home.host,'/auth/login')).status,200);
  // Next to team sites, our guide is for our signed-in members, and keeps the chapter across sign-in.
  const moved=await f.request(home.host,'/guide/start');assert.equal(moved.status,302);assert.equal(moved.headers.location,'/auth/login?next=%2Fguide%2Fstart');
  assert.equal((await f.request(home.host,'/guide/start',{headers:{Cookie}})).status,200);
  assert.equal((await f.request(home.host,'/guide/user',{headers:{Cookie}})).headers.location,'/guide/start');
  // A team's sign-in page has no way to other teams or to us.
  const login=await f.request(team.host,'/auth/login');
  assert.equal(login.status,200);assert.doesNotMatch(login.text,/other-team|换个团队|home\.test/);
  const member=await f.post(team.host,'/api/login',{username:'team-member',password,client:'browser'},{Origin:'http://team.test'});
  assert.deepEqual(member.headers['set-cookie'].map(cookie=>cookie.split('=')[0]),['team_session']);
});

test('our own site shows a display name from site.json; a broken file is logged and ignored',async t=>{
  const named=await fixture(t,{site:JSON.stringify({name:' 示例课题组 '})});
  assert.match((await named.request(named.home.host,'/runtime.js')).text,/GPUQ_SITE=\{"name":"示例课题组"\};/);
  assert.match((await named.request(named.team.host,'/runtime.js')).text,/GPUQ_SITE=\{"name":"视觉组"\};/,'a team keeps its own name');
  assert.match((await named.request(named.audio.host,'/runtime.js')).text,/GPUQ_SITE=null;/,'and an unnamed team still shows none');
  const logged=t.mock.method(console,'error',()=>{});
  for(const broken of ['{"name":',JSON.stringify({name:42}),JSON.stringify({name:'  '})]){
    const f=await fixture(t,{site:broken});
    assert.match((await f.request(f.home.host,'/runtime.js')).text,/GPUQ_SITE=null;/,'the portal starts without a name: '+broken);
  }
  assert.equal(logged.mock.callCount(),3,'each broken file is logged once');
});

test('our administrator enters a team host with a one-time code and lands signed in as its first account',async t=>{
  const f=await fixture(t),{home,team}=f,admin='team_session='+home.admin;
  const ours=(await f.call(home,home.admin,'state')).state;
  assert.deepEqual(ours.teamSites,[{id:'vision',name:'视觉组',url:'http://home.test/auth/enter/vision'},{id:'audio',name:'audio',url:'http://home.test/auth/enter/audio'}],'without a name, the team id');
  assert.equal((await f.call(home,home.token,'state')).state.teamSites,undefined,'members do not see the teams');
  for(const fetchSite of [undefined,'same-origin','none']){
    const minted=await f.request(home.host,'/auth/enter/vision',{headers:{Cookie:admin,...(fetchSite?{'Sec-Fetch-Site':fetchSite}:{})}});
    assert.equal(minted.status,302,fetchSite);assert.match(minted.headers.location,/^http:\/\/team\.test\/auth\/enter\?code=[\w-]{43}$/,fetchSite);
    assert.equal(minted.headers['referrer-policy'],'no-referrer');assert.equal(minted.headers['set-cookie'],undefined);
  }
  const {minted,to,arrived,token}=await f.enter(home.admin);
  assert.equal(minted.headers['referrer-policy'],'no-referrer');
  assert.equal(arrived.status,302);assert.equal(arrived.headers.location,'/');assert.equal(arrived.headers['referrer-policy'],'no-referrer');
  assert.match(arrived.headers['set-cookie'][0],/^team_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  const inside=(await teamCall(f,team,'team_session='+token,'state')).json();
  assert.equal(inside.principal.username,'admin');assert.equal(inside.state.platformHome,'http://home.test/');assert.equal(inside.state.teamSites,undefined);
  assert.equal((await f.call(team,team.token,'state')).state.platformHome,undefined,'the team never learns where we are');
  // The code works once.
  const reused=await f.request(to.host,to.pathname+to.search);
  assert.equal(reused.status,302);assert.equal(reused.headers.location,'/auth/login');assert.equal(reused.headers['set-cookie'],undefined);
  // Entering again keeps this browser's session; another account's session in it ends.
  const again=await f.enter(home.admin,{teamCookie:'team_session='+token});
  assert.equal(again.arrived.headers.location,'/');assert.equal(again.arrived.headers['set-cookie'],undefined);
  assert.equal((await teamCall(f,team,'team_session='+token,'state')).status,200);
  const member=await f.signIn(team,'team-member',password);
  const replaced=await f.enter(home.admin,{teamCookie:'team_session='+member});
  assert.ok(replaced.token&&replaced.token!==member);assert.throws(()=>f.teamService.accounts.sessions.principal(member),/登录/);
  const audit=f.service.db.prepare("SELECT actor,subject FROM audit WHERE operation='platform.enter'").all();
  assert.equal(audit.length,7);assert.ok(audit.every(row=>row.actor==='admin'&&row.subject==='vision'),'our audit says who entered which team');
  assert.equal(f.teamService.db.prepare("SELECT count(*) n FROM audit WHERE operation='platform.enter'").get().n,0,'the team\'s audit names none of ours');
});

test('a code that is late, for another team, or missing does not let anyone in',async t=>{
  const f=await fixture(t),{home,team,audio}=f,admin='team_session='+home.admin;
  const mint=async()=>new URL((await f.request(home.host,'/auth/enter/vision',{headers:{Cookie:admin}})).headers.location);
  const refused=async(host,path)=>{const reply=await f.request(host,path);assert.equal(reply.status,302,host+path);assert.equal(reply.headers.location,'/auth/login');assert.equal(reply.headers['set-cookie'],undefined);};
  const late=await mint(),now=Date.now();
  t.mock.method(Date,'now',()=>now+61000);
  await refused(team.host,late.pathname+late.search);
  t.mock.restoreAll();
  const elsewhere=await mint();
  await refused(audio.host,elsewhere.pathname+elsewhere.search);
  await refused(team.host,elsewhere.pathname+elsewhere.search);
  for(const path of ['/auth/enter','/auth/enter?code=','/auth/enter?code=nope'])await refused(team.host,path);
  assert.equal((await f.request(team.host,'/auth/enter',{method:'POST'})).status,405);
});

test('only our signed-in administrators, from our own pages, can take a code',async t=>{
  const f=await fixture(t),{home}=f,admin='team_session='+home.admin;
  for(const fetchSite of ['cross-site','same-site']){
    const reply=await f.request(home.host,'/auth/enter/vision',{headers:{Cookie:admin,'Sec-Fetch-Site':fetchSite}});
    assert.equal(reply.status,403,fetchSite);assert.equal(reply.headers.location,undefined);
  }
  for(const Cookie of [undefined,'team_session='+'0'.repeat(64)]){
    const reply=await f.request(home.host,'/auth/enter/vision',{headers:Cookie?{Cookie}:{}});
    assert.equal(reply.status,302);assert.equal(reply.headers.location,'/auth/login');
  }
  assert.equal((await f.request(home.host,'/auth/enter/vision',{headers:{Cookie:'team_session='+home.token}})).status,403,'a member is not an administrator');
  assert.equal((await f.request(home.host,'/auth/enter/nope',{headers:{Cookie:admin}})).status,404);
  for(const method of ['HEAD','POST'])assert.equal((await f.request(home.host,'/auth/enter/vision',{method,headers:{Cookie:admin}})).status,405,method);
  // A bearer token is not a browser on our site.
  assert.equal((await f.request(home.host,'/auth/enter/vision',{headers:{Authorization:'Bearer '+home.admin}})).headers.location,'/auth/login');
  // While our account service cannot answer, nobody gets a code and nobody is turned away for good.
  t.mock.method(f.service,'principal',()=>{throw Object.assign(Error('账号服务暂时无法连接，请稍后重试。'),{status:503});});
  assert.equal((await f.request(home.host,'/auth/enter/vision',{headers:{Cookie:admin}})).status,503);
  t.mock.restoreAll();
  assert.equal(f.service.db.prepare("SELECT count(*) n FROM audit WHERE operation='platform.enter'").get().n,1,'only the fixture entered');
});

test('the team session of our administrator ends with that administrator\'s session on our site',async t=>{
  const f=await fixture(t),{home,team}=f;
  await f.call(home,home.admin,'users.create',{username:'boss',password,role:'admin'});
  const boss=await f.signIn(home,'boss',password),{token}=await f.enter(boss),Cookie='team_session='+token;
  assert.equal((await teamCall(f,team,Cookie,'state')).status,200);
  // While our account service cannot answer, the session waits instead of ending.
  const principal=f.service.principal;
  f.service.principal=()=>{throw Object.assign(Error('账号服务暂时无法连接，请稍后重试。'),{status:503});};
  try{assert.equal((await teamCall(f,team,Cookie,'state')).status,503);assert.equal((await f.call(team,token,'state')).status,503);}
  finally{f.service.principal=principal;}
  assert.equal((await teamCall(f,team,Cookie,'state')).status,200);
  // No longer an administrator of ours: gone, by cookie or as a bearer token.
  assert.equal((await f.call(home,home.admin,'users.role',{userId:f.service.store.users.find(user=>user.username==='boss').id,role:'member'})).status,200);
  assert.equal((await f.call(team,token,'state')).status,401);
  assert.throws(()=>f.teamService.accounts.sessions.principal(token),/登录/);
  // Signed out of our site: gone too.
  const second=(await f.enter(home.admin)).token;
  assert.equal((await f.call(team,second,'state')).status,200);
  await f.call(home,home.admin,'logout');
  assert.equal((await teamCall(f,team,'team_session='+second,'state')).status,401);
  assert.throws(()=>f.teamService.accounts.sessions.principal(second),/登录/);
  // A session of that account that no administrator of ours brought in, e.g. an earlier bearer token, ends on first use.
  const operator=f.teamService.accounts.get(f.teamService.operatorId);
  const earlier=f.teamService.accounts.sessions.issue({userId:operator.id,username:operator.username,role:operator.role});
  assert.equal((await f.call(team,earlier,'state')).status,401);
  assert.throws(()=>f.teamService.accounts.sessions.principal(earlier),/登录/);
  assert.equal((await f.call(team,f.team.token,'state')).status,200,'members keep their sessions');
});

test('file transfers our administrator started in a team stop with that administrator\'s session on our site',async t=>{
  const f=await fixture(t),{home,team}=f;
  const ticket=async token=>(await f.call(team,token,'files.direct-ticket',{machine:shared,dataset:'team-data',area:'dataset',path:'a.bin',action:'put',uploadId:randomUUID(),totalSize:1})).result.ticket;
  const check=async value=>(await f.request(team.host,'/api/files/direct-check',{method:'POST',data:{ticket:value}})).status;
  await f.call(home,home.admin,'users.create',{username:'boss',password,role:'admin'});
  const boss=await f.signIn(home,'boss',password),{token}=await f.enter(boss);
  const ours=await ticket(token),theirs=await ticket(team.token);
  assert.equal(await check(ours),200);assert.equal(await check(theirs),200);
  // While our account service cannot answer, the node is told to wait, not that the transfer ended.
  const principal=f.service.principal;
  f.service.principal=()=>{throw Object.assign(Error('账号服务暂时无法连接，请稍后重试。'),{status:503});};
  try{assert.equal(await check(ours),503);}finally{f.service.principal=principal;}
  assert.equal(await check(ours),200);
  assert.equal((await f.call(home,home.admin,'users.role',{userId:f.service.store.users.find(user=>user.username==='boss').id,role:'member'})).status,200);
  assert.equal(await check(ours),403,'no longer an administrator of ours');
  // Signed out of our site, or the portal restarted and forgot who entered: the same.
  const second=(await f.enter(home.admin)).token,again=await ticket(second);
  assert.equal(await check(again),200);
  await f.call(home,home.admin,'logout');
  assert.equal(await check(again),403);
  assert.equal(await check(theirs),200,'members\' transfers go on');
});

test('the first account of a team never signs in by password, and the refusal names no other site',async t=>{
  const f=await fixture(t),{team}=f;
  const before=f.teamService.db.prepare("SELECT count(*) n FROM audit WHERE operation='login'").get().n;
  for(const [username,secret] of [['admin',team.password],[' admin ',team.password],['admin','wrong']]){
    const web=await f.post(team.host,'/api/login',{username,password:secret,client:'browser'},{Origin:'http://team.test'});
    const cli=await f.post(team.host,'/api/login',{username,password:secret});
    for(const reply of [web,cli]){
      assert.equal(reply.status,403,username);assert.equal(reply.json().error,'这个账号不能用密码登录。');
      assert.equal(reply.headers['set-cookie'],undefined);assert.equal(reply.json().token,undefined);
    }
  }
  assert.equal(f.teamService.db.prepare("SELECT count(*) n FROM audit WHERE operation='login'").get().n,before,'nothing is recorded as a sign-in');
  assert.equal((await f.post(team.host,'/api/login',{username:'team-member',password})).status,200);
  assert.equal((await f.post(f.home.host,'/api/login',{username:'admin',password})).status,200,'our own admin signs in to our site as before');
});

test('a team keeps its first account: its administrators cannot take it away, but can restore it',async t=>{
  const f=await fixture(t),{home,team}=f,operator=f.teamService.operatorId;
  await f.call(team,team.admin,'users.create',{username:'lead',password,role:'admin'});
  const lead=await f.signIn(team,'lead',password);
  for(const [operation,args] of [['users.role',{role:'member'}],['users.enabled',{enabled:false}],['users.delete',{}],['users.reset',{password:'Another-Secret-2026!'}]]){
    const reply=await f.call(team,lead,operation,{userId:operator,...args});
    assert.equal(reply.status,403,operation);assert.match(reply.error,/平台管理员进入团队用的账号/);assert.doesNotMatch(reply.error,/home\.test|主站/);
  }
  for(const [operation,args] of [['users.role',{role:'admin'}],['users.enabled',{enabled:true}]])
    assert.equal((await f.call(team,lead,operation,{userId:operator,...args})).status,200,operation);
  assert.equal((await f.call(team,team.admin,'state')).status,200,'restoring what is already so signs nobody out');
  // An account the team has lost cannot be entered; the team restores it.
  f.teamService.accounts.change(operator,'enabled',false,'lead');
  const blocked=await f.enter(home.admin);
  assert.equal(blocked.arrived.status,409);assert.match(blocked.arrived.json().error,/团队管理员在管理台恢复它/);assert.equal(blocked.arrived.headers['set-cookie'],undefined);
  assert.equal((await f.call(team,lead,'users.enabled',{userId:operator,enabled:true})).status,200);
  assert.ok((await f.enter(home.admin)).token);
});

test('Caddy learns which names get a certificate, but never through a public name',async t=>{
  const f=await fixture(t),ask=(domain,host='amax-console:8080',method='GET')=>f.request(host,'/internal/tls-ask'+(domain===undefined?'':'?domain='+encodeURIComponent(domain)),{method});
  for(const domain of ['home.test','team.test','audio.test','TEAM.test']){const reply=await ask(domain);assert.equal(reply.status,200,domain);assert.equal(reply.text,'');}
  for(const domain of ['other.test','vision.home.test','team.test:443','team.test.',undefined,''])assert.equal((await ask(domain)).status,404,String(domain));
  for(const host of ['home.test','team.test','audio.test','HOME.TEST','home.test:443','team.test:8080']){
    const reply=await ask('team.test',host);assert.equal(reply.status,['HOME.TEST','home.test:443','team.test:8080'].includes(host)?403:404,host);assert.notEqual(reply.text,'');
  }
  assert.notEqual((await ask('team.test','amax-console:8080','POST')).status,200);
  // Through our proxy any made-up name under the wildcard reaches us too; the proxy always says it forwarded.
  for(const header of ['X-Forwarded-For','X-Forwarded-Proto','X-Forwarded-Host','X-Real-IP']){
    const reply=await f.request('zzz.amax.home.test','/internal/tls-ask?domain=team.test',{headers:{[header]:'198.51.100.7'}});
    assert.equal(reply.status,403,header);assert.notEqual(reply.text,'');
  }
  assert.equal((await f.request('zzz.amax.home.test','/internal/tls-ask?domain=team.test')).status,200,'without proxy headers it is a direct question, like Caddy\'s own');
});

test('over HTTPS a team host has a __Host- cookie of its own',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'team-https-')),bootstrap=join(dir,'bootstrap');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin:'https://home.test',secure:true,bridge:async()=>({}),
    teams:[{id:'vision',origin:'https://vision.amax.home.test',machines:[shared],bridge:async()=>({items:[]})}]});
  for(const portal of service.portals)clearInterval(portal.executionTimer);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});});
  const request=(host,path,headers={},data)=>new Promise((resolve,reject)=>{
    const req=http.request({port:server.address().port,host:'127.0.0.1',method:data?'POST':'GET',path,headers:{Host:host,...(data?{'content-type':'application/json'}:{}),...headers}},res=>{res.resume();res.on('end',()=>resolve(res));});
    req.on('error',reject);req.end(data&&JSON.stringify(data));});
  const ours=await service.login('admin',password);
  const minted=await request('home.test','/auth/enter/vision',{Cookie:'team_session='+ours.token});
  assert.equal(minted.statusCode,302);assert.match(minted.headers.location,/^https:\/\/vision\.amax\.home\.test\/auth\/enter\?code=/);
  const to=new URL(minted.headers.location),arrived=await request(to.host,to.pathname+to.search);
  assert.match(arrived.headers['set-cookie'][0],/^__Host-team_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
});

test('main CSP merges the operator file with its environment and keeps team origins separate',async t=>{
  const existing='https://old.example.test',extra='https://new.example.test:8443';
  const f=await fixture(t,{extraOrigins:[existing,extra],directUploadOrigins:JSON.stringify([existing])});
  const connect=async site=>(await f.request(site.host,'/')).headers['content-security-policy'].split(';').map(v=>v.trim()).find(v=>v.startsWith('connect-src'));
  assert.equal(await connect(f.home),`connect-src 'self' ${existing} ${extra}`);
  assert.equal(await connect(f.team),`connect-src 'self' ${lane}`);
});
