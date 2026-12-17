import {renderAnnouncement} from '../announcement-notifications.mjs';
import {postForRoute,pageForRoute,returnRoute} from '../dist/navigation.js';
import {createPortalServer} from '../portal-server.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,chmod,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {installCommunity,communityCall} from '../community.mjs';
import {loadDingTalk,installDingTalk} from '../dingtalk.mjs';
import {updateStorageNotices} from '../storage-notices.mjs';
import {runCommunityCommand,formatCommunityResult} from '../community-cli.mjs';

const origin='https://portal.example.org';
const values={origin,events:{announcement:true},accessToken:'x'.repeat(64),secret:'SEC'+'y'.repeat(64)};
async function configFile(t){
  const dir=await mkdtemp(join(tmpdir(),'ding-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'dingtalk.json');
  await writeFile(path,JSON.stringify(values),{mode:0o600});
  return path;
}

test('private config belongs to one origin, missing, malformed, broad, oversized or linked files disable delivery',async t=>{
  const path=await configFile(t);
  const off=async(file,site=origin)=>{
    const result=await loadDingTalk(file,site);
    assert.ok(result.reason);assert.equal(result.send,undefined);
    assert.ok(!result.reason.includes(values.secret));
  };
  await off(path,'https://team.example.org');await off(path+'.missing');await off('relative');
  await symlink(path,path+'.link');await off(path+'.link');
  await chmod(path,0o644);await off(path);await chmod(path,0o600);
  for(const raw of ['{',JSON.stringify({...values,secret:''}),JSON.stringify({...values,accessToken:[]}),
    JSON.stringify({...values,events:undefined}),JSON.stringify({...values,events:[]}),
    JSON.stringify({...values,padding:' '.repeat(4096)})]){
    await writeFile(path,raw);await off(path);
  }
});

test('signed HTTPS POST, only explicit success counts, no echoed errors',async t=>{
  let response,request;
  const api=await loadDingTalk(await configFile(t),origin,{fetchImpl:async(url,options)=>{
    request={url,options};if(response instanceof Error)throw response;return response;
  }});
  for(const [body,code,expected] of [['{"errcode":0}',200,'sent'],['{"errcode":"0"}',200,'unknown'],
    ['{"errcode":0}',503,'unknown'],['{"errcode":310000}',200,'rejected'],['{"errcode":130101}',200,'limited'],
    ['',429,'limited'],['',502,'unknown'],['{"errcode":0}'+' '.repeat(32768),200,'unknown']]){
    response=new Response(body,{status:code});
    assert.equal(await api.send({}),expected);
  }
  const {url,options}=request,query=url.searchParams;
  assert.equal(url.origin+url.pathname,'https://oapi.dingtalk.com/robot/send');
  assert.equal(options.redirect,'error');assert.equal(options.method,'POST');assert.ok(options.signal);
  assert.equal(query.get('access_token'),values.accessToken);
  assert.match(query.get('timestamp'),/^\d{13}$/);
  assert.equal(query.get('sign'),createHmac('sha256',values.secret).update(query.get('timestamp')+'\n'+values.secret).digest('base64'));
  response=Error(url.href);
  assert.equal(await api.send({}),'unknown');
});

function site(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const admin={id:'builtin-admin',userId:'builtin-admin',role:'admin',username:'alice',enabled:true};
  const member={id:'demo-user-1',userId:'demo-user-1',role:'member',username:'bob',enabled:true};
  const messages=[];
  let now=Date.now(),reply='sent';
  const service={db,store:{users:[admin,member],jobs:[]},machines:[{id:'titan'}],audit(){},
    globalMaintenanceActive:()=>false,enqueue:async fn=>fn()};
  installCommunity(service);
  const config={origin,events:{announcement:true},send:async body=>{messages.push(body);return reply;}};
  const install=(target=config,other={})=>installDingTalk(service,target,{announcement:renderAnnouncement,...other},{timer:false,clock:()=>now});
  install();
  const call=(op,args={},who=admin)=>communityCall(service,who,'community.'+op,args);
  const publish=(fields={})=>call('posts.create',{key:randomUUID(),kind:'announcement',title:'通知',body:'提交任务要写明卡数了',...fields}).post;
  const show=id=>call('posts.get',{id}).post;
  const flush=(elapsed=4000)=>{now+=elapsed;return service.dingTalk.flush();};
  return {config,messages,service,install,publish,show,call,member,flush,result:value=>{reply=value;}};
}

test('only a new site-wide human announcement dispatches, once for the original key',async t=>{
  const s=site(t),key=randomUUID();
  s.publish({audience:{type:'users',userIds:[s.member.id]},dingtalk:true});
  s.publish({audience:{type:'role',role:'member'},dingtalk:true});
  s.publish({kind:'feedback',dingtalk:true});s.publish({dingtalk:false});
  updateStorageNotices(s.service,Date.parse('2026-12-01T02:00:00Z'));
  const post=s.publish({key});
  assert.equal(post.dingtalk,'待发送');
  assert.equal(s.publish({key}).id,post.id);
  assert.equal(s.call('posts.list').dingtalk,true);
  const page=s.call('posts.list',{},s.member);
  assert.ok(!Object.hasOwn(page,'dingtalk')&&page.posts.every(p=>!Object.hasOwn(p,'dingtalk')));
  assert.throws(()=>s.call('posts.create',{kind:'announcement',dingtalk:true},s.member),{status:403});
  s.service.globalMaintenanceActive=()=>true;await s.flush();assert.equal(s.messages.length,0);
  s.service.globalMaintenanceActive=()=>false;
  await Promise.all([s.flush(),s.flush()]);
  assert.equal(s.publish({key}).dingtalk,'已发送');
  s.install();await s.flush();
  assert.equal(s.messages.length,1);
  const [msg]=s.messages;
  assert.equal(msg.msgtype,'markdown');assert.equal(msg.markdown.title,post.title);
  assert.ok(msg.markdown.text.includes(post.body)&&msg.markdown.text.includes(origin+'/#community/'+post.id));
  assert.equal(msg.at.isAtAll,false);assert.doesNotMatch(JSON.stringify(msg),/alice|builtin-admin/);
});

test('announcement 273 wording, CLI examples, names and links remain readable in the group',async t=>{
  const s=site(t),title='提交任务要写明卡数了';
  const body='已经在跑的任务不受影响。\n只用 CPU 时请写 -g 0，例子如下。\ngpuctl run -g 0\n10:00 开始，alice 和 bob 在 TITAN 测试。\nhttps://docs.example.org';
  const post=s.publish({title,body});await s.flush();
  assert.equal(s.show(post.id).dingtalk,'已发送');
  assert.ok(s.messages[0].markdown.text.startsWith('### '+title+'\n\n'+body+'\n\n'));
  assert.equal(s.messages[0].at.isAtAll,false);
});

test('escape only the author text, preserving the site link and truncating at a Unicode boundary',async t=>{
  const s=site(t);
  const post=s.publish({title:'**通知**',body:'[查看](https://docs.example.org)\n> 引用\n# 标题\n- 列表\n1. 步骤\n`-g 0` <tag> @所有人'});
  await s.flush();
  const {markdown,at}=s.messages[0];
  assert.ok(markdown.text.includes('### \\*\\*通知\\*\\*\n\n\\[查看\\]\\(https://docs.example.org\\)'));
  assert.ok(markdown.text.includes('\\> 引用\n\\# 标题\n\\- 列表\n1\\. 步骤\n\\`-g 0\\` \\<tag\\> @所有人'));
  assert.ok(markdown.text.endsWith(']('+origin+'/#community/'+post.id+')'));
  assert.deepEqual(at,{isAtAll:false});
  const prefix='字'.repeat(1199)+'🚀';
  s.publish({body:prefix+'后文'.repeat(3000)});await s.flush();
  assert.ok(s.messages[1].markdown.text.includes(prefix+'…\n\n'));
  assert.ok(Buffer.byteLength(JSON.stringify(s.messages[1]))<5000);
});

test('only private and tailnet IPv4 ranges or host:port force a link and an admin explanation',async t=>{
  const s=site(t),ip=(a,b)=>[a,b,1,2].join('.');
  for(const address of [ip(10,0),ip(10,255),ip(172,16),ip(172,31),ip(192,168),ip(100,64),ip(100,127),
    'somehost:8080','https://host.example.org:443/path','192.0.2.1:22','[::1]:8000']){
    const p=s.publish({title:'内部说明',body:'访问'+address+'。'});
    assert.match(p.dingtalk,/待发送.*内网 IP 或主机端口/);
    await s.flush();assert.match(s.show(p.id).dingtalk,/已发送站内链接.*内网 IP 或主机端口/);
    const {markdown}=s.messages.at(-1);
    assert.equal(markdown.title,'STARGATE 平台公告');
    assert.ok(!markdown.text.includes(address)&&!markdown.text.includes('内部说明'));
    assert.ok(markdown.text.includes(origin+'/#community/'+p.id));
  }
  for(const fields of [{title:ip(10,1)},{body:'字'.repeat(1300)+ip(172,20)}]){
    const p=s.publish(fields);await s.flush();assert.match(s.show(p.id).dingtalk,/已发送站内链接/);
  }
  for(const address of [ip(110,0),ip(172,15),ip(172,32),ip(192,169),ip(100,63),ip(100,128),'192.0.2.1','10:00','08:30:00']){
    const p=s.publish({body:address});await s.flush();
    assert.equal(s.show(p.id).dingtalk,'已发送');
    assert.ok(s.messages.at(-1).markdown.text.includes(address));
  }
});

test('editing, retargeting, deletion and revoking config never requeue or publish stale content',async t=>{
  const s=site(t);
  const sent=s.publish();await s.flush();
  const edit=(id,fields)=>s.call('posts.update',{id,...fields}).post;
  assert.match(edit(sent.id,{body:'修改'}).dingtalk,/第 1 版已发送/);
  const pending=s.publish();assert.match(edit(pending.id,{audience:{type:'role',role:'admin'}}).dingtalk,/已取消/);
  edit(pending.id,{audience:{type:'all'}});
  const key=randomUUID(),deleted=s.publish({key});
  s.call('posts.delete',{id:deleted.id});assert.equal(s.publish({key}),null);
  await s.flush();
  const queued=s.publish();
  s.install({reason:'未配置'});assert.equal(s.show(queued.id).dingtalk,'已取消');
  assert.match(s.publish().dingtalk,/未配置/);s.install();await s.flush();
  assert.equal(s.messages.length,1);
});

test('durable unknown while in flight, no automatic replay after interruption or uncertain reply',async t=>{
  const s=site(t);let release;
  s.result(new Promise(resolve=>{release=resolve;}));
  const post=s.publish(),pending=s.flush();await Promise.resolve();
  assert.equal(s.show(post.id).dingtalk,'发送中');
  assert.equal(s.publish({dingtalk:false}).dingtalk,'未同步');
  s.install();assert.match(s.show(post.id).dingtalk,/未知/);await s.flush();
  release('unknown');await pending;await s.flush();
  assert.equal(s.messages.length,1);
});

test('bounded backoff, one request per four seconds, cooldown on rate limit',async t=>{
  const s=site(t);
  const first=s.publish(),second=s.publish();
  s.result('limited');await s.flush();s.install();await s.flush(599999);
  assert.equal(s.messages.length,1);assert.equal(s.show(first.id).dingtalk,'等待重试');
  s.result('rejected');await s.flush(1);await s.flush(3999);
  assert.equal(s.messages.length,2);await s.flush(1);
  assert.equal(s.messages.length,3);await s.flush(60_000);await s.flush(4000);
  assert.equal(s.show(first.id).dingtalk,'发送失败');
  s.result('sent');await s.flush(60_000);
  assert.equal(s.show(second.id).dingtalk,'已发送');assert.equal(s.messages.length,6);
});

test('queue limits, expiration and broken optional storage do not block publication',async t=>{
  const s=site(t);
  for(let i=0;i<100;i++)s.publish();
  assert.match(s.publish().dingtalk,/队列已满/);
  await s.flush(86401_000);assert.match(s.show('1').dingtalk,/过期/);
  s.service.db.exec('DROP TABLE dingtalk_events');
  assert.equal(s.publish().dingtalk,'未知');assert.equal(s.messages.length,0);
});

test('CLI uses the same opt-out, key and admin status as the web form',async t=>{
  const s=site(t);
  const send=(dingtalk,key=randomUUID())=>runCommunityCommand({positionals:['community','post'],
    options:{kind:'announcement',title:'通知',body:'示例',dingtalk,key},onKey:()=>{},
    call:async(op,args)=>({result:s.call(op.slice('community.'.length),args)})});
  const key=randomUUID();
  assert.match(formatCommunityResult(await send('off',key)),/未同步/);
  assert.equal((await send('on',key)).duplicate,true);await s.flush();assert.equal(s.messages.length,0);
  assert.match(formatCommunityResult(await send('on')),/待发送/);
  await assert.rejects(send('typo'),/--dingtalk/);
});


test('site link survives sign-in and only routes numeric post IDs',()=>{
  assert.equal(postForRoute(returnRoute('#community/17')),'17');
  assert.equal(pageForRoute('#community/17'),'community');
  for(const value of ['#community/0','#community/17/foo','#community/abc'])assert.equal(pageForRoute(value),null);
});

test('Portal uses each database directory independently and starts with malformed config',async t=>{
  const path=await configFile(t),root=dirname(path),bootstrap=join(root,'bootstrap');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Independent-Portals-Fixture!'}));
  const options={origin,database:join(root,'portal.sqlite'),bootstrap,
    teams:[{id:'vision',origin:'https://team.example.org',machines:[],bridge:async()=>({})}]};
  for(const state of ['enabled','disabled','invalid']){
    if(state==='disabled')await writeFile(path,JSON.stringify({...values,events:{announcement:false,unregistered:true}}));
    if(state==='invalid')await writeFile(path,'{');
    const {service}=await createPortalServer(options);
    try{
      const [home,team]=service.portals;
      assert.equal(!!home.dingTalkTimer,state==='enabled');
      if(state==='disabled')assert.match(home.dingTalk.setting('announcement'),/未开启/);
      if(state==='invalid')assert.match(home.dingTalk.setting('announcement'),/配置无效/);
      assert.ok(!team.dingTalkTimer);assert.match(team.dingTalk.setting('announcement'),/未配置/);
    }finally{for(const portal of service.portals)portal.close();}
  }
});

test('an in-flight rejection does not revive a superseded announcement',async t=>{
  const s=site(t);let finish;
  s.result(new Promise(resolve=>{finish=resolve;}));
  const post=s.publish(),pending=s.flush();await Promise.resolve();
  s.call('posts.update',{id:post.id,body:'新版',audience:{type:'role',role:'admin'}});
  finish('rejected');await pending;await s.flush(120_000);
  assert.equal(s.messages.length,1);
  assert.match(s.show(post.id).dingtalk,/已取消/);
});

test('lost local success update stays unknown and cannot trigger a second POST',async t=>{
  const s=site(t),key=randomUUID(),post=s.publish({key});
  s.service.db.exec(`CREATE TRIGGER lose_result BEFORE UPDATE ON dingtalk_events
    WHEN NEW.state='sent' BEGIN SELECT RAISE(ABORT,'no write'); END`);
  await s.flush();s.install();await s.flush();
  assert.equal(s.publish({key}).id,post.id);
  assert.match(s.show(post.id).dingtalk,/未知/);assert.equal(s.messages.length,1);
});

test('signed delivery uses only the local transport, never credentials in status, queue, or payload',async t=>{
  const s=site(t),requests=[];
  s.install(await loadDingTalk(await configFile(t),origin,{fetchImpl:async(_url,opts)=>{
    requests.push(opts.body);return Response.json({errcode:0});
  }}));
  const post=s.publish({title:'维护通知',body:'提醒：明天 10:00 开始，暂停 GPU 任务提交。'});
  await s.flush();assert.equal(s.show(post.id).dingtalk,'已发送');
  assert.ok(requests[0].includes(post.body));
  const data=JSON.stringify([requests,s.call('posts.list'),s.service.db.prepare('SELECT * FROM dingtalk_events').all()]);
  for(const value of [values.secret,values.accessToken,'oapi.dingtalk.com'])assert.equal(data.includes(value),false);
});

// A synthetic second producer exercises the channel without adding any event to the portal.
const fixtureRenderer=(_service,key)=>({message:{msgtype:'markdown',markdown:{title:'示例',text:key}}});

test('switches require registration and explicit true, disabling cancels just that type',async t=>{
  const s=site(t),renderers={sample:fixtureRenderer};
  const install=events=>s.install({...s.config,events},renderers);
  install({announcement:true,sample:true,unregistered:true});
  const first=s.publish();
  s.service.dingTalk.capture('sample','one');
  s.service.dingTalk.capture('unregistered','ignored');
  assert.equal(s.service.dingTalk.status('unregistered','ignored'),undefined);
  install({sample:true});
  assert.equal(s.show(first.id).dingtalk,'已取消');
  assert.match(s.call('posts.list').dingtalk,/未开启/);
  assert.match(s.publish({dingtalk:true}).dingtalk,/未开启/);
  await s.flush();assert.deepEqual(s.messages.map(m=>m.markdown.text),['one']);
  install({announcement:true,sample:'true'});
  s.service.dingTalk.capture('sample','two');
  assert.equal(s.service.dingTalk.status('sample','two'),undefined);
  await s.flush();assert.equal(s.messages.length,1);
});

test('same key in two types is independent, each deduplicates across restart and shares the rate limit',async t=>{
  const s=site(t),install=()=>s.install({...s.config,events:{announcement:true,sample:true}},{sample:fixtureRenderer});
  install();
  const first=s.publish(),key=first.id+':1';
  for(let i=0;i<2;i++)s.service.dingTalk.capture('sample',key);
  await s.flush();assert.equal(s.show(first.id).dingtalk,'已发送');
  install();await s.flush(3999);assert.equal(s.messages.length,1);
  s.result('unknown');await s.flush(1);
  assert.equal(s.messages[1].markdown.text,key);
  install();
  for(const type of ['sample','announcement'])s.service.dingTalk.capture(type,key);
  await s.flush();
  assert.equal(s.messages.length,2);
  assert.equal(s.service.dingTalk.status('sample',key).state,'unknown');
  assert.equal(s.service.dingTalk.status('announcement',key).state,'sent');
  s.call('posts.delete',{id:first.id});
  assert.equal(s.service.dingTalk.status('announcement',key),undefined);
  assert.equal(s.service.dingTalk.status('sample',key).state,'unknown');
});

test('one outbox bounds all producers including the reserved retry slot',async t=>{
  const s=site(t);let finish;
  s.install({...s.config,events:{announcement:true,sample:true}},{sample:fixtureRenderer});
  s.result(new Promise(resolve=>{finish=resolve;}));
  const first=s.publish(),pending=s.flush();await Promise.resolve();
  for(let i=0;i<99;i++)s.service.dingTalk.capture('sample',String(i));
  assert.match(s.publish().dingtalk,/队列已满/);
  finish('limited');await pending;
  assert.equal(s.show(first.id).dingtalk,'等待重试');
  await s.flush(599999);assert.equal(s.messages.length,1);
  s.result('sent');await s.flush(1);assert.equal(s.messages[1].markdown.text,'0');
});

test('an unavailable source cannot block unrelated events or leak its error',async t=>{
  const s=site(t);
  const broken=()=>{throw Error('private source failure');};
  s.install({...s.config,events:{announcement:true,sample:true}},{sample:broken});
  s.service.dingTalk.capture('sample','one');
  const post=s.publish();
  await s.flush();await s.flush();
  assert.equal(s.service.dingTalk.status('sample','one').state,'failed');
  assert.equal(s.show(post.id).dingtalk,'已发送');
  assert.equal(s.messages.length,1);
  assert.ok(!JSON.stringify(s.messages).includes('private source failure'));
});
