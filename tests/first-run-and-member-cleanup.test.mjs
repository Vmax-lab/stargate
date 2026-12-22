import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {createPortalServer} from '../portal-server.mjs';
import {PortalService} from '../portal-service.mjs';
import {schedulerResult,publicJob} from '../execution.mjs';
import {feedbackKey,jobFeedbackText,preparationText} from '../dist/job-progress.js';
import {jobStage,jobProgress,jobFailure,jobSubmitter} from '../dist/job-state-ui.js';
import {stateWord,trainingReadout} from '../dist/workbench-ui.js';
import {trashLabel} from '../dist/trash-ui.js';
import {MACHINES} from '../dist/model.js';

const password='First-Run-Cleanup-2026!';
const m1=MACHINES[0].id,m2=MACHINES[1].id;

test('first-run environment preparation shows clear notice in tasks state, UI helpers, and gpuctl',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'first-run-cli-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bootstrap=join(dir,'bootstrap');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reserve=createServer();
  await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;
  await new Promise(resolve=>reserve.close(resolve));
  const origin=`http://127.0.0.1:${port}`;
  const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin,secure:false,bridge:async()=>({})});
  clearInterval(service.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const admin=await service.login('admin',password);
  const member=(await service.invoke(admin.token,'users.create',{username:'simtest-6aea',name:'模拟测试（临时）',password})).result;
  await service.invoke(admin.token,'policy.save',{userId:member.id,limits:{[m1]:2},total:2});
  const login=await service.login('simtest-6aea',password);

  const id=randomUUID();
  const job={id,key:randomUUID(),userId:member.id,username:'simtest-6aea',submitterName:'模拟测试（临时）',machine:m1,project:'demo',cards:1,name:'first-run',state:'STARTING',createdAt:new Date().toISOString(),spec:{id,userId:member.id,username:'simtest-6aea',project:'demo',cards:1,argv:['nvidia-smi']}};
  service.store.jobs.push(job);
  schedulerResult(job,{nodeJobId:'J123456789abc',state:'RUNNING',assignedIndices:[0],progress:{reported:false,stale:false,snapshot:null},
    preparation:{state:'PREPARING',step:'pull_image',attempt:2,maxAttempts:7,message:'正在准备运行环境，第一次可能要十几分钟（下载基础镜像，第 2 次尝试）'},
    latestAttempt:{id:'A1',ordinal:1,state:'RUNNING',started_at:Date.now()/1000-60}});
  service.save(job);

  const view=publicJob(job,service.store.users);
  assert.equal(stateWord(view),'准备环境中');
  assert.equal(jobStage(view),2);
  assert.deepEqual(jobProgress(view),{kind:'none',text:'准备环境中'});
  assert.match(trainingReadout(view).description,/正在准备运行环境，第一次可能要十几分钟.*下载基础镜像，第 2 次尝试/);
  assert.match(preparationText(view),/正在准备运行环境，第一次可能要十几分钟/);
  assert.match(jobFeedbackText(view),/正在准备运行环境，第一次可能要十几分钟/);
  assert.doesNotMatch(jobFeedbackText(view),/进度未上报/);
  assert.match(jobFeedbackText(view),/模拟测试（临时）/);
  const k1=feedbackKey(view);

  // gpuctl jobs shows preparation notice instead of 进度未上报.
  const session=join(dir,'session.json');
  await writeFile(session,JSON.stringify({url:origin,token:login.token,principal:login.principal}),{mode:0o600});
  const cli=args=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[new URL('../cli.mjs',import.meta.url).pathname,'--session-file',session,'--url',origin,...args]);
    let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);
    child.on('error',reject);child.on('close',code=>resolve({code,out,err}));
  });
  const runningOut=await cli(['jobs']);
  assert.equal(runningOut.code,0,runningOut.err);
  assert.match(runningOut.out,/正在准备运行环境，第一次可能要十几分钟/);
  assert.doesNotMatch(runningOut.out,/进度未上报/);

  // Preparation failure preserves step and retryability even in compact history view (ahead of generic exit status 125).
  schedulerResult(job,{nodeJobId:'J123456789abc',state:'FAILED',assignedIndices:[],error:'下载基础镜像失败（已重试 6 次），可直接重试。',
    preparation:{state:'FAILED',step:'pull_image',retryable:true,message:'下载基础镜像失败（已重试 6 次），可直接重试。'},
    latestAttempt:{id:'A1',ordinal:1,state:'EXITED_FAILURE',exit_code:125,failure_reason:'command exit status 125',started_at:Date.now()/1000-120,finished_at:Date.now()/1000-5}});
  service.save(job);
  const failedState=service.state(login.principal).jobs.find(item=>item.id===id);
  assert.notEqual(feedbackKey(failedState),k1);
  assert.equal(failedState.preparation.state,'FAILED');
  assert.equal(failedState.preparation.step,'pull_image');
  assert.equal(failedState.preparation.retryable,true);
  assert.match(jobFailure(failedState),/下载基础镜像失败（已重试 6 次），可直接重试/);
  const failedOut=await cli(['jobs']);
  assert.equal(failedOut.code,0,failedOut.err);
  assert.match(failedOut.out,/下载基础镜像失败（已重试 6 次），可直接重试/);
});

test('deleting a member queues .oci cleanup across all nodes, succeeds when offline, and retries on recovery across restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'member-oci-cleanup-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const dbPath=join(dir,'portal.sqlite'),accountsPath=join(dir,'accounts.sqlite'),bootstrap=join(dir,'bootstrap');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const offline=new Set([m2]);
  const calls=[];
  const bridge=async(machine,operation,args)=>{
    calls.push({machine,operation,args});
    if(operation==='members.oci.retire'){
      if(offline.has(machine))throw Object.assign(Error('node offline'),{code:'NODE_CONNECT_FAILED'});
      return {key:args.key,kind:'oci',userId:args.userId,state:machine===m1?'TRASHED':'ABSENT'};
    }
    return {};
  };

  let service=await PortalService.open(dbPath,bootstrap,null,bridge,null,accountsPath,{machines:[MACHINES[0],MACHINES[1]]});
  clearInterval(service.executionTimer);
  const admin=await service.login('admin',password);
  const member=(await service.invoke(admin.token,'users.create',{username:'temp-a',name:'临时成员',password})).result;
  await service.invoke(admin.token,'users.enabled',{userId:member.id,enabled:false});

  // Delete succeeds immediately even though m2 is offline (no refusal check added).
  const deleted=await service.invoke(admin.token,'users.delete',{userId:member.id});
  assert.equal(deleted.result.deleted,true);
  // Wait for immediate best-effort retry tick.
  await new Promise(resolve=>setTimeout(resolve,50));
  await service.retryMemberOciCleanup();

  // m1 settled as TRASHED; m2 stayed pending in SQLite with its original trash key.
  assert.equal(service.pendingMemberOciCleanups(m1).length,0);
  const pending=service.pendingMemberOciCleanups(m2);
  assert.equal(pending.length,1);
  assert.equal(pending[0].userId,member.id);
  const savedKey=pending[0].key;
  const m1Call=calls.find(c=>c.machine===m1&&c.operation==='members.oci.retire');
  assert.equal(m1Call.args.userId,member.id);
  assert.equal(m1Call.args.name,'临时成员');
  assert.equal(m1Call.args.actor.isAdmin,true);

  // Restart Portal while m2 is still offline -> pending cleanup survives restart.
  service.close();
  service=await PortalService.open(dbPath,bootstrap,null,bridge,null,accountsPath,{machines:[MACHINES[0],MACHINES[1]]});
  clearInterval(service.executionTimer);
  assert.equal(service.pendingMemberOciCleanups(m2).length,1);
  assert.equal(service.pendingMemberOciCleanups(m2)[0].key,savedKey);

  // Node m2 recovers -> retry reuses exact saved trash key and settles!
  offline.delete(m2);
  const settled=await service.retryMemberOciCleanup(m2);
  assert.equal(settled.length,1);
  assert.equal(settled[0].key,savedKey);
  assert.equal(settled[0].state,'ABSENT');
  assert.equal(service.pendingMemberOciCleanups().length,0);
  const audits=service.db.prepare("SELECT subject,outcome FROM audit WHERE operation='members.oci.retire' ORDER BY id").all();
  assert.equal(audits.length,2);
  assert.equal(trashLabel({kind:'oci',originalPathDisplay:'.oci/'+member.id+'（临时成员）'}),'成员运行环境 · .oci/'+member.id+'（临时成员）');
  service.close();
});

test('submitter shows own team member display name, falls back to username without name, and keeps other team rules',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'submitter-name-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bootstrap=join(dir,'bootstrap'),statusPath=join(dir,'status.json');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const shared=MACHINES[1].id;
  const {server,service}=await createPortalServer({
    database:join(dir,'home.sqlite'),bootstrap,origin:'http://home.test',secure:false,statusPath,bridge:async()=>({}),
    teams:[{id:'plh',name:'PLH',origin:'http://plh.test',machines:[shared],bridge:async()=>({items:[]})}],
  });
  const [,teamService]=service.portals;
  for(const p of service.portals)clearInterval(p.executionTimer);
  t.after(()=>new Promise(resolve=>server.close(resolve)));

  const homeAdmin=await service.login('admin',password);
  const homeMember=(await service.invoke(homeAdmin.token,'users.create',{username:'home-u',name:'主站成员',password})).result;
  // Team accounts: one with display name, one with no separate display name.
  const teamAdminAccount=teamService.accounts.list().find(u=>u.role==='admin');
  const teamAdminToken=teamService.issueSession({userId:teamAdminAccount.id,username:teamAdminAccount.username,role:'admin'});
  const named=(await teamService.invoke(teamAdminToken,'users.create',{username:'simtest-6aea',name:'模拟测试（临时）',password})).result;
  const plain=(await teamService.invoke(teamAdminToken,'users.create',{username:'plain-user',password})).result;
  await teamService.invoke(teamAdminToken,'policy.save',{userId:named.id,limits:{[shared]:2},total:2});
  await teamService.invoke(teamAdminToken,'policy.save',{userId:plain.id,limits:{[shared]:2},total:2});

  const makeJob=(user,extra={})=>{
    const id=randomUUID();
    return {id,key:randomUUID(),userId:user.id,username:user.username,submitterName:user.name,machine:shared,project:'p',cards:1,name:'job-'+user.username,state:'SUCCEEDED',createdAt:new Date().toISOString(),finishedAt:new Date().toISOString(),spec:{id,userId:user.id,username:user.username,project:'p',cards:1,argv:['true']},...extra};
  };
  const jNamed=makeJob(named),jPlain=makeJob(plain,{submitterName:undefined});
  teamService.store.jobs.push(jNamed,jPlain);teamService.save();

  // Delete named member -> historical job must STILL display their saved display name (not 成员未知).
  await teamService.invoke(teamAdminToken,'users.enabled',{userId:named.id,enabled:false});
  await teamService.invoke(teamAdminToken,'users.delete',{userId:named.id});

  const teamToken=teamService.issueSession({userId:plain.id,username:plain.username,role:'member'});
  const state=teamService.state(teamService.principal(teamToken));
  const rowNamed=state.jobs.find(j=>j.id===jNamed.id),rowPlain=state.jobs.find(j=>j.id===jPlain.id);
  assert.equal(jobSubmitter(rowNamed,state.users),'模拟测试（临时）');
  assert.equal(jobSubmitter(rowPlain,state.users),'plain-user');

  // Shared server: home member's job stays anonymous/hidden to team portal; home admin sees display name.
  await writeFile(statusPath,JSON.stringify({checkedAt:new Date().toISOString(),hosts:MACHINES.map(m=>({
    id:m.id,reachable:true,gpus:[{index:0,uuid:'GPU-0',model:m.model,memoryTotalMiB:24576,memoryUsedMiB:4096,utilization:50,processesAvailable:true,
      processes:[{pid:111,name:'python',owner:'os-home',memoryUsedMiB:4096,scheduling:{jobId:'Jhome12345678',priority:2}}]}],
    gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:[],jobs:[{id:'Jhome12345678',name:'home-run',owner:'portal:'+homeMember.id,state:'RUNNING',assigned_gpu_indices:[0],gpu_count:1}]},
  }))}));
  for(const p of service.portals)await p.refreshGPUQ();
  const teamHost=teamService.state(teamService.principal(teamToken)).gpuq.hosts[0];
  assert.equal(teamHost.gpus[0].processes[0].name,'使用中');
  assert.equal(teamHost.gpus[0].processes[0].owner,null);
  assert.doesNotMatch(JSON.stringify(teamHost),/主站成员|home-u|home-run/);
});
