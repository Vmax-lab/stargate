import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createCipheriv,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm,stat,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {PortalService} from '../portal-service.mjs';
import {installAlerts} from '../dingtalk-alerts.mjs';
import {renderTask} from '../dingtalk-tasks.mjs';
import {nativeJobSpec} from '../native-task-metadata.mjs';
import {platformCall} from '../dist/workshop-platform.js';
import {seedAccounts} from './fixtures/accounts.mjs';

const phone='+12025550123',other='+12025550124';
const password='Example-Private-Test-Only-Account!';
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'task-notify-')),bootstrap=join(dir,'bootstrap'),db=join(dir,'portal.sqlite');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  let service,now=Date.now(),reply='sent';
  const messages=[];
  const config={origin:'https://portal.example.org',events:{task:true},send:async m=>{messages.push(m);return reply;}};
  const install=()=>installAlerts(service,config,{renderers:{task:renderTask},timer:false,clock:()=>now});
  async function open(){
    service=await PortalService.open(db,bootstrap,undefined,async()=>{throw Error('unexpected bridge call');});
    clearInterval(service.executionTimer);service.reconciling=true;
    install();
  }
  t.after(async()=>{service?.close();await rm(dir,{recursive:true,force:true});});
  await open();
  const admin=service.store.users[0],machine=service.machines[0].id;
  const member={...admin,id:'demo-user-1',role:'member',username:'login-private',name:'王小明',total:4,limits:{[machine]:4}};
  seedAccounts(service,member);
  const token=user=>service.issueSession({userId:user.id,username:user.username,role:user.role});
  const call=async(operation,args={},who=member)=>(await service.invoke(token(who),operation,args)).result;
  const contact=(action,args={},who)=>call('notifications.dingtalk.'+action,args,who);
  const submit=(args={})=>call('jobs.submit',{key:randomUUID(),machine,project:'sample',cards:1,
    name:'secret-name',argv:['cat','/private/test'],...args});
  const finish=(id,state='SUCCEEDED')=>{
    const job=service.job(id);
    Object.assign(job,{state,finishedAt:new Date(now).toISOString(),error:'secret-log 192.0.2.1'});
    service.save(job);return job;
  };
  const flush=()=>{now+=60000;return service.dingTalk.flush();};
  return {base:db+'.accounts.sqlite.dingtalk-contacts',get service(){return service;},messages,admin,member,call,contact,submit,finish,flush,config,install,
    respond:value=>{reply=value;},restart:async()=>{service.close();await open();}};
}

test('opt-in is per original submission, never per owner, name, machine or retry',async t=>{
  const f=await fixture(t);
  await f.contact('set',{mobile:phone});
  await f.contact('set',{mobile:other},f.admin);
  for(const state of ['SUCCEEDED','FAILED','CANCELED']){
    const key=randomUUID(),plain=await f.submit({key});
    assert.equal((await f.submit({key,dingtalk:true})).dingtalk,false);
    f.finish(plain.id,state);await f.flush();
  }
  const wrong=await f.submit({dingtalk:'true'});f.finish(wrong.id,'FAILED');await f.flush();
  assert.deepEqual(f.messages,[]);
  const key=randomUUID(),job=await f.submit({key,dingtalk:true,ownerId:f.admin.id});
  assert.equal(job.dingtalk,true);
  assert.equal((await f.submit({key,dingtalk:false})).id,job.id);
  const active=f.service.job(job.id);
  assert.equal(nativeJobSpec(active).dingtalk,undefined);
  assert.ok(!JSON.stringify(active).includes(phone));
  active.state='PENDING';active.latestAttempt={state:'PREEMPTED'};f.service.save(active);
  await f.flush();assert.equal(f.messages.length,0);
  const final=f.finish(job.id);
  assert.ok(!f.service.store.jobs.includes(final));
  await f.restart();await f.flush();
  f.service.save(f.service.job(job.id));await f.flush();
  assert.equal(f.messages.length,1);
  const [message]=f.messages;
  assert.deepEqual(message.at,{isAtAll:false,atMobiles:[phone]});
  assert.equal(message.text.content,'@'+phone+' 你提交的任务已成功结束。');
  assert.doesNotMatch(JSON.stringify(message.text),/login-private|secret|private|192\.0|sample/);
  assert.equal(f.service.dingTalk.status('task',job.id).state,'sent');
});

test('idle GPU release keeps its own notification and does not end an opted-in task',async t=>{
  const f=await fixture(t),s=f.service,{id}=await f.submit({dingtalk:true});
  const released=[];
  s.notifyGpuRelease=job=>released.push(job.id);
  const job=s.job(id);
  Object.assign(job,{state:'RUNNING',gpuRelease:{reason:'idle',attemptId:'attempt-1',ordinal:1}});
  s.save(job);s.save(job);await f.flush();
  assert.deepEqual(f.messages,[]);
  f.finish(id);await f.flush();
  assert.deepEqual(released,[id]);
  assert.equal(s.db.prepare("SELECT count(*) n FROM audit WHERE operation='jobs.gpu-release' AND subject=?").get(id).n,1);
  assert.equal(f.messages.length,1);
  assert.match(f.messages[0].text.content,/成功/);
});

test('all three terminal outcomes send once, including stop before dispatch, without a phone',async t=>{
  const f=await fixture(t);
  for(const [state,label] of [['SUCCEEDED',/成功/],['FAILED',/失败/],['CANCELED',/停止/]]){
    const {id}=await f.submit({dingtalk:true});
    if(state==='CANCELED'){
      await f.call('jobs.cancel',{jobId:id});await f.flush();
      assert.equal(f.messages.length,2); // Cancellation requested, not yet confirmed.
    }
    f.finish(id,state);
    await f.flush();
    const m=f.messages.at(-1);
    assert.deepEqual(m.at,{isAtAll:false});assert.match(m.text.content,label);assert.match(m.text.content,/王小明/);
  }
  assert.equal(f.messages.length,3);
});

test('phone is encrypted, self-only, masked and absent from shared state, audit, tasks and queue',async t=>{
  const f=await fixture(t),{service,admin,member}=f;
  assert.deepEqual(await f.contact('get'),{available:true,masked:null});
  await assert.rejects(service.invoke('not-a-session','notifications.dingtalk.export',{}));
  await assert.rejects(f.contact('set',{mobile:'not-a-number'}),/手机号/);
  assert.deepEqual(await f.contact('set',{mobile:phone,userId:admin.id}),{available:true,masked:'•••• 0123'});
  for(const action of ['get','export','delete'])assert.ok(!JSON.stringify(await f.contact(action,{userId:member.id},admin)).includes('0123'));
  assert.deepEqual(await f.contact('export'),{mobile:phone});
  const {id}=await f.submit({dingtalk:true});f.finish(id);
  const contacts=new DatabaseSync(f.base+'.sqlite');
  const stored=contacts.prepare('SELECT mobile FROM contacts WHERE identity_id=?').get(member.id);
  contacts.close();
  assert.ok(!Buffer.from(stored.mobile).includes(phone));
  for(const table of ['audit','portal_jobs','dingtalk_events','portal_state_v2'])
    assert.ok(!JSON.stringify(service.db.prepare('SELECT * FROM '+table).all()).includes(phone));
  for(const who of [admin,member])assert.ok(!JSON.stringify(service.state({userId:who.id,role:who.role})).includes(phone));
  assert.ok(!JSON.stringify(service.export()).includes(phone));
  await f.restart();assert.deepEqual(await f.contact('export'),{mobile:phone});
  await f.contact('set',{mobile:other});assert.deepEqual(await f.contact('export'),{mobile:other});
  await f.contact('delete');assert.equal((await f.contact('export')).mobile,null);
  await f.flush();assert.deepEqual(f.messages[0].at,{isAtAll:false});
});

test('retry resolves the current phone again and an unknown result is never replayed',async t=>{
  const f=await fixture(t);
  await f.contact('set',{mobile:phone});
  const {id}=await f.submit({dingtalk:true});f.finish(id,'FAILED');f.respond('rejected');
  await f.flush();assert.deepEqual(f.messages[0].at.atMobiles,[phone]);
  await f.contact('delete');f.respond('unknown');await f.flush();await f.restart();await f.flush();
  assert.equal(f.messages.length,2);assert.deepEqual(f.messages[1].at,{isAtAll:false});
  assert.equal(f.messages[0].text.content,'@'+phone+' 你提交的任务运行失败。');
  assert.ok(!f.messages[1].text.content.includes(phone));
  assert.equal(f.service.dingTalk.status('task',id).state,'unknown');
});

test('an account reset, deactivation or shared operator cannot expose a contact',async t=>{
  const f=await fixture(t),userId=f.member.id;
  await f.contact('set',{mobile:phone});
  await f.call('users.reset',{userId,password:'A-New-Synthetic-Password-2026!'},f.admin);
  assert.equal((await f.contact('export')).mobile,null);
  await f.contact('set',{mobile:phone});
  f.service.operatorId=userId;
  await assert.rejects(f.contact('export'),{status:403});delete f.service.operatorId;
  await f.call('users.enabled',{userId,enabled:false},f.admin);
  assert.equal(f.service.dingContacts.read(userId),null);
});

test('site opt-out prevents registration and unsafe display names fall back to a neutral label',async t=>{
  const f=await fixture(t);
  f.config.events.task=false;f.install();
  await assert.rejects(f.contact('set',{mobile:phone}),{status:409});
  const ignored=await f.submit({dingtalk:true});assert.equal(ignored.dingtalk,false);
  f.config.events.task=true;f.install();f.finish(ignored.id);await f.flush();assert.deepEqual(f.messages,[]);
  await f.call('profile.update',{name:f.member.username});
  const job=await f.submit({dingtalk:true});f.finish(job.id,'FAILED');await f.flush();
  assert.equal(f.messages.at(-1).text.content,f.member.username+' 提交的任务运行失败。');
  for(const name of ['成员 '+f.member.username,'/home/demo','192.0.2.1','@everyone',phone,'成员 202 555 0123']){
    await f.call('profile.update',{name});
    const {id}=await f.submit({dingtalk:true});f.finish(id);await f.flush();
    assert.match(f.messages.at(-1).text.content,/一位成员/);
  }
});

test('stale central identities cannot reveal names or numbers at dispatch',async t=>{
  const f=await fixture(t);
  await f.contact('set',{mobile:phone});
  const {id}=await f.submit({dingtalk:true});f.finish(id);
  f.service.accounts.central=true;
  f.service.accounts.sessions.identityAccess=()=>{throw Error('stale');};
  await f.flush();
  assert.deepEqual(f.messages[0].at,{isAtAll:false});
  assert.match(f.messages[0].text.content,/一位成员.*成功/);
});

test('a workshop cannot request a mention or read a phone',async()=>{
  const store={call:async(_,args)=>args};
  const result=await platformCall(store,'platform.write',{operation:'jobs.submit',args:{dingtalk:true}});
  assert.notEqual(result.dingtalk,true);
  await assert.rejects(platformCall(store,'platform.read',{operation:'notifications.dingtalk.export'}));
});

test('gpuctl run passes --dingtalk only when requested, independent of training argv',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cli-ding-')),session=join(dir,'session'),mock=join(dir,'local.mjs');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const url='https://portal.example.org';
  await writeFile(session,JSON.stringify({url,token:'synthetic',principal:{userId:'user'},machine:'fixture'}),{mode:0o600});
  await writeFile(mock,`globalThis.fetch=async(_,options)=>{
    const {operation,args}=JSON.parse(options.body);
    if(operation==='community.announcements.pending')return Response.json({result:{posts:[]}});
    if(operation==='jobs.submit')return Response.json({result:{...args,id:'22222222-2222-4222-8222-222222222222',state:'SUBMITTING'}});
    throw Error('unexpected operation '+operation);
  }`);
  for(const selected of [false,true]){
    const {stdout}=await promisify(execFile)(process.execPath,['--import',mock,'cli.mjs','--session-file',session,'--url',url,
      '--json','run','fixture','-g','0',...(selected?['--dingtalk']:[]),'--','python','--dingtalk']);
    const result=JSON.parse(stdout).data;
    assert.equal(result.dingtalk,selected?true:undefined);
    assert.deepEqual(result.argv,['python','--dingtalk']);
  }
});

test('rollback cannot leave a sendable event and restoring task history does not resend',async t=>{
  const f=await fixture(t),s=f.service,{id}=await f.submit({dingtalk:true});
  const active=structuredClone(s.job(id));
  s.db.exec('BEGIN');
  f.finish(id);
  assert.equal(s.dingTalk.status('task',id).state,'queued');
  s.db.exec('ROLLBACK');
  Object.assign(s.job(id),active);
  await f.flush();assert.deepEqual(f.messages,[]);
  f.finish(id);await f.flush();assert.equal(f.messages.length,1);
  const day=86400000,now=Date.now();
  s.collectJobHistory(now+31*day);s.jobRows.restore(id,now+32*day);
  await f.restart();await f.flush();assert.equal(f.messages.length,1);
  f.service.collectJobHistory(now+65*day);f.service.collectJobHistory(now+73*day);
  assert.equal(f.service.dingTalk.status('task',id),undefined);
});

test('a replaced encrypted contact cannot be read under another identity, and a disabled site still allows erasure',async t=>{
  const f=await fixture(t);
  await f.contact('set',{mobile:phone});
  const db=new DatabaseSync(f.base+'.sqlite');
  db.prepare('UPDATE contacts SET identity_id=?').run(f.admin.id);db.close();
  await assert.rejects(f.contact('export',{},f.admin),e=>e.status===503&&!e.message.includes(phone));
  f.config.events.task=false;f.install();
  assert.deepEqual(await f.contact('delete',{},f.admin),{available:false,masked:null});
});

test('shared AES-GCM vector matches Mission, including the identity binding',async()=>{
  const {seal,unseal}=await import('../dingtalk-contacts.mjs');
  const key=Buffer.from([...Array(32).keys()]),nonce=key.subarray(0,12);
  const bytes=Buffer.from('000102030405060708090a0b6c32e62bf5d5f22bbd71a7ba9c493f12f576588d9989c54fd33a09f7','hex');
  assert.deepEqual(seal(key,'member','+00000000001',nonce),bytes);
  assert.equal(unseal(key,'member',bytes),'+00000000001');
  assert.throws(()=>unseal(key,'other',bytes));
});

function legacy(f,number){
  const {db,inviteKey}=f.service,id=f.member.id;
  db.exec('CREATE TABLE IF NOT EXISTS dingtalk_contacts(user_id TEXT PRIMARY KEY,mobile BLOB NOT NULL)');
  const nonce=Buffer.alloc(12),cipher=createCipheriv('aes-256-gcm',inviteKey,nonce);
  cipher.setAAD(Buffer.from('dingtalk-mobile-v1:'+id));
  const data=Buffer.concat([cipher.update(number),cipher.final()]);
  db.prepare('INSERT INTO dingtalk_contacts VALUES(?,?)').run(id,Buffer.concat([nonce,cipher.getAuthTag(),data]));
}

test('migration commits before erasure and cannot undo a newer edit or deletion',async t=>{
  const f=await fixture(t);
  for(const expected of [phone,other,null]){
    legacy(f,phone);
    await f.restart();
    assert.equal((await f.contact('export')).mobile,expected);
    assert.equal(f.service.db.prepare('SELECT count(*) n FROM dingtalk_contacts').get().n,0);
    if(expected===phone)await f.contact('set',{mobile:other});
    else await f.contact('delete');
  }
});

test('lost key and damaged store keep notices working without mentions and preserve pending migration',async t=>{
  const f=await fixture(t);
  await f.contact('set',{mobile:phone});
  for(const suffix of ['.sqlite','.key'])assert.equal((await stat(f.base+suffix)).mode&0o777,0o660);
  const {id}=await f.submit({dingtalk:true});f.finish(id);
  await unlink(f.base+'.key');
  legacy(f,other);
  await f.restart();
  assert.equal(f.service.db.prepare('SELECT count(*) n FROM dingtalk_contacts').get().n,1);
  await assert.rejects(f.contact('set',{mobile:other}),{status:503});
  await assert.rejects(stat(f.base+'.key'),{code:'ENOENT'});
  await writeFile(f.base+'.sqlite','broken');
  await assert.rejects(f.contact('get'),e=>e.status===503&&e.message.includes('稍后'));
  await f.flush();
  assert.deepEqual(f.messages[0].at,{isAtAll:false});
});

test('only a fresh nonempty global directory may prune shared contacts',async t=>{
  const {installContacts}=await import('../dingtalk-tasks.mjs');
  const f=await fixture(t),s=f.service;
  s.accounts.central=true;
  s.accounts.sessions.assertIdentityFresh=()=>{};
  const run=()=>{clearInterval(s.dingContactTimer);installContacts(s);};
  run();
  s.dingContacts.write('other-app',phone);
  s.accounts.sessions.assertIdentityFresh=()=>{throw Error('stale');};
  run();
  assert.equal(s.dingContacts.read('other-app'),phone);
  s.accounts.sessions.assertIdentityFresh=()=>{};
  const list=s.accounts.list.bind(s.accounts);
  s.accounts.list=()=>[];
  run();
  assert.equal(s.dingContacts.read('other-app'),phone);
  s.accounts.list=list;
  run();
  assert.equal(s.dingContacts.read('other-app'),null);
});

test('two independent central clients share contacts, isolated accounts do not',async t=>{
  const {contactStore}=await import('../dingtalk-contacts.mjs');
  const dir=await mkdtemp(join(tmpdir(),'contact-clients-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const client=central=>contactStore({central,db:{location:()=>join(dir,'identity.sqlite')}});
  const a=client(true),b=client(true),isolated=client(false);
  a.write('member',phone);
  assert.equal(b.read('member'),phone);
  assert.equal(isolated.read('member'),null);
  b.write('member',other);
  assert.equal(a.read('member'),other);
  a.remove('member');
  assert.equal(b.read('member'),null);
  await unlink(join(dir,'dingtalk-contacts.key'));
  assert.throws(()=>b.write('member',phone));
});

test('a pending write does not block the last committed number',async t=>{
  const f=await fixture(t);
  await f.contact('set',{mobile:phone});
  const db=new DatabaseSync(f.base+'.sqlite');
  try{
    db.exec('BEGIN IMMEDIATE; UPDATE contacts SET mobile=NULL');
    assert.equal((await f.contact('export')).mobile,phone);
    db.exec('COMMIT');
    assert.equal((await f.contact('export')).mobile,null);
  }finally{db.close();}
});
