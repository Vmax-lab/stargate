import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {installCommunity} from '../community.mjs';
import {announcementStatus} from '../announcement-notifications.mjs';
import {createPortalServer} from '../portal-server.mjs';
import {readGPUQStatus} from '../gpuq-status.mjs';
import {installMaintenance,maintenanceCall,notifyMaintenance} from '../maintenance.mjs';
import {updateStorageNotices} from '../storage-notices.mjs';
import {installAlerts,forgetStorageAlert} from '../dingtalk-alerts.mjs';
import {createProbe} from '../scripts/dingtalk-probe.mjs';

const origin='https://portal.example.org',control='https://control.example.org';
const machine='lab-4090-8',admin={role:'admin',enabled:true,username:'private-user'};
function fixture(t,events={gpu:true,storage:true,maintenance:true}){
  const db=new DatabaseSync(':memory:'),messages=[];
  t.after(()=>db.close());
  let now=Date.parse('2026-12-01T02:00Z'),reply='sent';
  const service={db,machines:[{id:machine,name:'private-label',cards:1}],enqueue:async fn=>fn(),audit(){},store:{get:()=>admin,users:[]}};
  installCommunity(service);installMaintenance(service);
  const config={events,origin,send:async body=>{messages.push(body);return reply;}};
  const clock=()=>now;
  const restart=()=>installAlerts(service,config,{timer:false,clock,renderers:{announcement:()=>({message:'announcement'})}});
  restart();
  const step=(ms=60000)=>now+=ms;
  const flush=()=>service.dingTalk.flush();
  const set=(scope,enabled,reason='private maintenance')=>maintenanceCall(service,admin,'maintenance.set',{scope,enabled,reason});
  return {service,db,restart,messages,config,clock,step,flush,set,result:value=>{reply=value;}};
}

test('collector failures count even with retained GPUs, but a missing host or stale file cannot signal an outage',async t=>{
  const f=fixture(t),s=f.service;
  const dir=await mkdtemp(join(tmpdir(),'collector-test-')),path=join(dir,'fixture');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const iso=()=>new Date(f.clock()).toISOString();
  const ok={id:machine,reachable:true,gpus:[{index:0}]};
  const failed={id:machine,reachable:false,gpus:[]};
  const retained={...ok,samplingStale:true,hostCommand:{available:false},checkedAt:iso()};
  async function sample(host,elapsed=60000,checkedAt){
    f.step(elapsed);
    await writeFile(path,JSON.stringify({checkedAt:checkedAt||iso(),hosts:host?[host]:[]}));
    s.gpuq=await readGPUQStatus(path,f.clock(),s.gpuq,s.machines);
    updateStorageNotices(s,f.clock());
    await f.flush();
  }
  await sample(ok);await sample(failed);await sample(ok);
  await sample(retained);await sample(retained,0);await sample(retained,0);
  await sample(null);await sample(failed);
  await sample(retained,60000,'2026-11-30T12:00Z');
  await sample(ok);await sample(retained);await sample(failed);
  assert.equal(s.gpuq.hosts[0].reachable,true);
  assert.equal(f.messages.length,0);
  f.restart();await sample(retained);
  assert.equal(f.messages[0].markdown.title,'GPU 服务器 '+machine+' 连续无法连接');
  await sample(retained);await sample(ok);await sample(retained);
  await sample({...ok,checkedAt:retained.checkedAt});await sample(ok);
  assert.equal(f.messages.length,1);
  await sample(ok);await sample(ok);
  assert.equal(f.messages.length,2);
  assert.equal(f.messages[1].markdown.title,'GPU 服务器 '+machine+' 已恢复连接');
  for(const {markdown} of f.messages)assert.ok(markdown.text.startsWith('### '+markdown.title+'\n'));
  assert.match(f.messages[1].markdown.text,/恢复连接.*\n\n北京时间 .* 至 /);
  assert.doesNotMatch(JSON.stringify(f.messages),/private|hostCommand|checkedAt/);
});

test('three rapid samples, gaps and superseded outages cannot generate a stale alert',async t=>{
  const f=fixture(t),s=f.service;
  const sample=(up,ms)=>s.groupAlerts.contact(machine,up,f.step(ms));
  sample(false,0);sample(false,1000);sample(false,1000);
  sample(false,190000);sample(false);await f.flush();assert.equal(f.messages.length,0);
  sample(false);sample(true);sample(true);await f.flush();
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0].markdown.title,/恢复/);
  assert.equal(f.db.prepare("SELECT count(*) n FROM dingtalk_events WHERE type='gpu'").get().n,1);
});

test('storage warnings, reminders and recovery show the machine ID, never the monthly post or disk path',async t=>{
  const f=fixture(t),s=f.service;
  const disk={fs:'/private/data',roles:['workspace'],totalBytes:100,availableBytes:1};
  const sample=async(used,elapsed)=>{
    const now=f.step(elapsed);
    s.gpuq={stale:false,checkedAt:new Date(now).toISOString(),hosts:[
      {id:machine,reachable:true,disks:[{...disk,usedBytes:used}]}]};
    updateStorageNotices(s,now);await f.flush();
  };
  await sample(90);await sample(90,0);assert.deepEqual(f.messages,[]);
  await sample(90);f.restart();await sample(95);await sample(95);
  await sample(98);await sample(98);await sample(99,6*3600000);await sample(99);
  await sample(88);await sample(87);await sample(20);
  const messages=f.messages;
  assert.equal(messages.length,5);
  for(const [i,level] of [90,95,98,98].entries())assert.ok(messages[i].markdown.title.includes(level+'%'));
  assert.match(messages.at(-1).markdown.title,/解除/);
  for(const item of messages){
    assert.ok(item.markdown.title.startsWith('GPU 服务器 '+machine+' 数据盘'));
    assert.ok(item.markdown.text.startsWith('### '+item.markdown.title+'\n'));
    assert.equal(item.at.isAtAll,false);assert.match(item.markdown.text,/#community\/2/);
    assert.doesNotMatch(JSON.stringify(item),/private|每月|fs/);
  }
  const row=f.db.prepare('SELECT * FROM community_posts_v2 WHERE id=2').get();
  assert.equal(announcementStatus(s,row),'存储告警已发送');
  forgetStorageAlert(s,2);
  assert.equal(f.db.prepare("SELECT count(*) n FROM dingtalk_events WHERE type='storage'").get().n,0);
});

test('storage delivery rechecks site audience and records uncertainty instead of replaying',async t=>{
  const f=fixture(t),s=f.service;
  const sample=(used)=>{
    const now=f.step();
    s.gpuq={stale:false,checkedAt:new Date(now).toISOString(),hosts:[
      {id:machine,reachable:true,disks:[{fs:'volume',usedBytes:used,availableBytes:1,totalBytes:100}]}]};
    updateStorageNotices(s,now);
  };
  const row=()=>f.db.prepare('SELECT * FROM community_posts_v2 WHERE id=2').get();
  sample(95);sample(95);f.result('unknown');await f.flush();
  f.restart();f.step();await f.flush();
  assert.match(announcementStatus(s,row()),/未知/);
  sample(99);sample(99);
  f.db.prepare('UPDATE community_posts_v2 SET audience_json=? WHERE id=2').run('{"type":"role","role":"admin"}');
  await f.flush();
  assert.match(announcementStatus(s,row()),/已取消/);
  assert.equal(f.messages.length,1);
});

test('maintenance is effective across sites, omits reasons and delivers while normal messages wait',async t=>{
  const f=fixture(t,{announcement:true,maintenance:true}),other=fixture(t,{maintenance:true});
  other.service.team=true;other.service.machines=[];
  f.service.portals=other.service.portals=[f.service,other.service];
  f.service.dingTalk.capture('announcement','1');
  await f.set('all',true);await f.flush();await other.flush();
  assert.match(f.messages[0].markdown.title,/全站 已进入维护/);
  assert.match(other.messages[0].markdown.title,/全站 已进入维护/);
  await f.set('all',true,'new private reason');f.restart();notifyMaintenance(f.service);f.step();await f.flush();
  assert.equal(f.messages.length,1);
  await f.set(machine,true);await f.flush();assert.equal(f.messages[1].markdown.title,'GPU 服务器 '+machine+' 已进入维护');
  f.step();await f.set('all',false);await f.flush();assert.equal(f.messages[2],'announcement');
  f.step();await f.flush();assert.match(f.messages[3].markdown.title,/全站 已退出维护/);
  f.step();await f.set(machine,false);await f.flush();
  assert.equal(f.messages[4].markdown.title,'GPU 服务器 '+machine+' 已退出维护');
  assert.doesNotMatch(JSON.stringify(f.messages),/private/);
});

test('failed audit rolls back maintenance without sending, failed alert storage cannot roll it back',async t=>{
  const f=fixture(t);
  f.service.audit=()=>{throw Error('audit');};
  await assert.rejects(f.set('all',true),/audit/);await f.flush();
  f.service.audit=()=>{};
  f.db.exec("CREATE TRIGGER fail_alert BEFORE INSERT ON dingtalk_alerts BEGIN SELECT RAISE(ABORT,'busy'); END");
  await f.set('all',true);await f.flush();assert.equal(f.messages.length,0);
  assert.equal(f.service.globalMaintenanceActive(),true);
});

test('queued alerts follow the full machine ID across reordering and skip newly borrowed servers',async t=>{
  const f=fixture(t),s=f.service,id='lab_node_4090-8';
  s.machines.push({id,cards:1});
  for(let i=0;i<3;i++)for(const key of [machine,id])s.groupAlerts.contact(key,false,f.step());
  assert.equal(f.db.prepare("SELECT count(*) n FROM dingtalk_events WHERE state='queued'").get().n,2);
  s.machines.reverse();
  const team=fixture(t).service;
  team.team=true;
  s.portals=team.portals=[s,team];
  await f.flush();f.step();await f.flush();
  assert.equal(f.messages.length,1);
  assert.equal(f.messages[0].markdown.title,'GPU 服务器 '+id+' 连续无法连接');
  assert.ok(f.messages[0].markdown.text.startsWith('### GPU 服务器 lab\\_node\\_4090-8 连续无法连接'));
});

test('no alert crosses a site boundary or a disabled switch',async t=>{
  const f=fixture(t),team=fixture(t,{gpu:false,maintenance:false});
  team.service.team=true;
  f.service.portals=team.service.portals=[f.service,team.service];
  await team.set(machine,true);
  for(let i=0;i<3;i++)f.service.groupAlerts.contact(machine,false,f.step());
  await f.flush();await team.flush();
  assert.deepEqual(f.messages,[]);assert.deepEqual(team.messages,[]);
  assert.equal(team.service.groupAlerts,null);
});

test('Portal wires one signed channel per enabled site, never the external probe',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'alert-config-')),bootstrap=join(dir,'bootstrap');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Site-specific-fixture-Only!'}));
  const teamOrigin='https://team.example.org',directory=join(dir,'teams','lab');
  await mkdir(directory,{recursive:true});
  const values={origin:teamOrigin,events:{maintenance:true,vps:true},accessToken:'x'.repeat(48),secret:'SEC'+'x'.repeat(48)};
  await writeFile(join(directory,'dingtalk.json'),JSON.stringify(values),{mode:0o600});
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push({signed:url.searchParams.has('sign'),message:JSON.parse(options.body)});
    return Response.json({errcode:0});
  });
  const {service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,origin,
    teams:[{id:'lab',origin:teamOrigin,machines:[],bridge:async()=>({})}]});
  t.after(()=>service.portals.forEach(site=>site.close()));
  const [,team]=service.portals;
  assert.equal(service.groupAlerts,null);assert.notEqual(team.dingTalk.setting('vps'),true);
  const user=service.store.users[0];
  await maintenanceCall(service,{...user,userId:user.id},'maintenance.set',{scope:'all',enabled:true,reason:'private'});
  await team.dingTalk.flush();
  assert.equal(requests.length,1);assert.equal(requests[0].signed,true);
  assert.ok(requests[0].message.markdown.text.includes(teamOrigin+'/'));
  assert.doesNotMatch(JSON.stringify(requests),/private|access_token/);
});

function external(t){
  const f=fixture(t,{vps:true});
  let health=false,network=true;
  const request=async(url,options)=>{
    assert.equal(options.redirect,'error');assert.ok(options.signal);
    if(url===control+'/')return new Response(null,{status:network?204:503});
    assert.equal(url,origin+'/healthz');
    if(health==='timeout')throw Error('timeout');
    return Response.json(health?{ok:true,service:'gpuq-console'}:{ok:true,service:'other'});
  };
  const restart=()=>createProbe(f.db,f.config,control,{request,clock:f.clock});
  let probe=restart();
  const sample=async(up,online=true,ms=30000)=>{
    health=up;network=online;f.step(ms);await probe.tick();
  };
  return {...f,sample,reopen:()=>{probe=restart();}};
}

test('external monitor distinguishes loss of its own network, persists debounce and only reports transitions',async t=>{
  const f=external(t);
  await f.sample(true);await f.sample(false);await f.sample(false);
  await f.sample('timeout',false);await f.sample(false);await f.sample('timeout');
  assert.deepEqual(f.messages,[]);
  f.reopen();await f.sample(false);await f.sample(false);await f.sample(true);
  assert.equal(f.messages.length,1);assert.match(f.messages[0].markdown.title,/无法访问主站/);
  f.reopen();await f.sample(true);await f.sample(true);
  assert.equal(f.messages.length,2);assert.match(f.messages[1].markdown.title,/主站恢复访问/);
  assert.throws(()=>createProbe(f.db,f.config,origin));
  assert.throws(()=>createProbe(f.db,{...f.config,events:{}},control));
});

test('external rate budget and indeterminate delivery survive a restart',async t=>{
  const f=external(t);
  f.result('rejected');for(let i=0;i<3;i++)await f.sample(false);
  assert.equal(f.db.prepare('SELECT until_ms FROM dingtalk_pause').get().until_ms,f.clock()+30000);
  f.reopen();await f.sample(false,true,29000);assert.equal(f.messages.length,1);
  f.result('unknown');await f.sample(false,true,1000);f.reopen();await f.sample(false);
  assert.equal(f.messages.length,2);
  assert.equal(f.db.prepare("SELECT state FROM dingtalk_events WHERE type='vps'").get().state,'unknown');
});
