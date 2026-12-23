import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {PortalService} from '../portal-service.mjs';
import {MACHINES} from '../dist/model.js';
import {credential} from '../dist/service.js';

const allowed=MACHINES[0].id,blocked=MACHINES[1].id;

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'local-import-portal-')),bootstrap=join(dir,'bootstrap.json'),statusPath=join(dir,'status.json');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Admin-LocalImport-2026!'}));
  await writeFile(statusPath,JSON.stringify({checkedAt:new Date().toISOString(),hosts:MACHINES.map(m=>({id:m.id,reachable:true,gpus:[],gpuq:{connected:true,jobs:[]}}))}));
  const calls=[];let handler=()=>({});
  const service=await PortalService.open(join(dir,'portal.sqlite'),bootstrap,statusPath,async(machine,op,args)=>{
    calls.push({machine,op,args});return handler(machine,op,args);
  });
  t.after(()=>service.close());
  clearInterval(service.executionTimer);
  const member={id:'member-local',username:'member',name:'成员甲',role:'member',enabled:true,total:4,limits:{[allowed]:4,[blocked]:0}};
  service.store.users.push(member);
  service.accounts.insert(member,await credential('Member-LocalImport-2026!',600000));
  service.refreshAccounts();service.save();
  const admin=await service.login('admin','Admin-LocalImport-2026!');
  const user=await service.login('member','Member-LocalImport-2026!');
  return {service,calls,admin,user,member,
    setHandler(fn){handler=fn;},
    call:(op,args,token=user.token)=>service.invoke(token,op,args).then(r=>r.result)};
}

test('ungranted members receive 403 on all local import endpoints before reaching nodes',async t=>{
  const f=await fixture(t),key=randomUUID();
  const blockedCalls=[
    ['cloud.import.sources',{machine:blocked}],
    ['cloud.import.usb.list',{machine:blocked,usbMount:'media:USB',path:''}],
    ['cloud.import.start',{machine:blocked,area:'dataset',dataset:'d1',mode:'new',key,sourceKind:'inbox',sourceName:'d1'}],
    ['cloud.import.start',{machine:blocked,area:'dataset',dataset:'d2',mode:'new',key:randomUUID(),sourceKind:'usb',usbMount:'media:USB',sourcePath:'sub'}],
    ['cloud.import.status',{machine:blocked,operationId:key}],
    ['cloud.import.list',{machine:blocked}],
    ['cloud.import.cancel',{machine:blocked,operationId:key}],
    ['cloud.import.discard',{machine:blocked,operationId:key}],
  ];
  for(const [op,args] of blockedCalls){
    await assert.rejects(f.call(op,args,f.user.token),err=>err.status===403,op);
  }
  assert.equal(f.calls.length,0);
  // Admin can access every server.
  f.setHandler(()=>({inbox:{available:true,path:'/data/数据集入口',items:[]},usb:[]}));
  const adminRes=await f.call('cloud.import.sources',{machine:blocked},f.admin.token);
  assert.equal(adminRes.inbox.available,true);
  assert.equal(f.calls.length,1);
});

test('local inbox and USB imports record portal audit entries, reject project targets, and handle resume/unknown status',async t=>{
  const f=await fixture(t),inboxKey=randomUUID(),mergeKey=randomUUID(),usbKey=randomUUID();
  f.setHandler((_m,op,args)=>{
    if(op==='datasets.import.sources')return {inbox:{available:true,path:'/data1/数据集入口',items:[{name:'tiles',size:123,complete:true,modifiedAt:1700000000,possiblyCopying:false}]},usb:[{mountId:'media:USB1',name:'USB1'}]};
    if(op==='datasets.import.usb.list')return {mountId:args.usbMount,name:'USB1',path:args.path,entries:[{name:'sub',path:'sub',type:'directory',size:null}]};
    if(op==='datasets.import.start'&&args.sourceKind==='inbox')return {operationId:args.key,state:'SUCCEEDED',sourceKind:'inbox',mode:args.mode,dataset:args.dataset,userId:args.userId,...(args.mode==='merge'?{mergedBy:args.userId,conflicts:[{sourcePath:'a.bin',savedAs:'a.conflict-1.bin',sourceSize:9,existingSize:4}]}:{})};
    if(op==='datasets.import.start'&&args.sourceKind==='usb')return {operationId:args.key,state:'PENDING',sourceKind:'usb',mode:args.mode,dataset:args.dataset,userId:args.userId,canResume:false};
    if(op==='datasets.import.resume')return {operationId:args.operationId,state:'PENDING',sourceKind:'usb',mode:'new',dataset:'usb_ds',userId:args.userId};
    if(op==='datasets.import.status')throw Object.assign(Error('节点暂未连接'),{status:503});
    return {};
  });

  // Project target rejected.
  await assert.rejects(f.call('cloud.import.start',{machine:allowed,area:'dataset',dataset:'d1',project:'demo',key:randomUUID(),sourceKind:'inbox',sourceName:'tiles'}),/数据集/);

  // Sources and USB browse work for granted member.
  const sources=await f.call('cloud.import.sources',{machine:allowed});
  assert.equal(sources.inbox.items[0].name,'tiles');
  const browsed=await f.call('cloud.import.usb.list',{machine:allowed,usbMount:'media:USB1',path:''});
  assert.equal(browsed.entries[0].name,'sub');

  // Inbox new dataset.
  const moved=await f.call('cloud.import.start',{machine:allowed,area:'dataset',dataset:'tiles',mode:'new',key:inboxKey,sourceKind:'inbox',sourceName:'tiles'});
  assert.equal(moved.state,'SUCCEEDED');
  assert.equal(moved.actorName,'成员甲');

  // Inbox merge dataset.
  const merged=await f.call('cloud.import.start',{machine:allowed,area:'dataset',dataset:'tiles',mode:'merge',key:mergeKey,sourceKind:'inbox',sourceName:'tiles2'});
  assert.equal(merged.state,'SUCCEEDED');
  assert.equal(merged.mergedByName,'成员甲');
  assert.equal(merged.conflicts[0].savedAs,'a.conflict-1.bin');

  // USB copy start & resume (rejects URL replacement on local import).
  const copied=await f.call('cloud.import.start',{machine:allowed,area:'dataset',dataset:'usb_ds',mode:'new',key:usbKey,sourceKind:'usb',usbMount:'media:USB1',sourcePath:'sub'});
  assert.equal(copied.state,'PENDING');
  await assert.rejects(f.call('cloud.import.resume',{machine:allowed,operationId:usbKey,url:'https://example.invalid/x'}),/下载链接/);
  const resumed=await f.call('cloud.import.resume',{machine:allowed,operationId:usbKey});
  assert.equal(resumed.state,'PENDING');

  // Status when node is unreachable answers UNKNOWN with plain guidance.
  const unknown=await f.call('cloud.import.status',{machine:allowed,operationId:usbKey});
  assert.equal(unknown.state,'UNKNOWN');
  assert.match(unknown.message,/未知，请按原编号查询/);

  // Verify audit records captured who imported/merged what.
  const audits=f.service.db.prepare("SELECT actor,operation,subject,outcome FROM audit WHERE operation IN ('cloud.import.start','cloud.import.resume') ORDER BY id").all();
  assert.equal(audits.length,4);
  const outcomes=audits.map(r=>JSON.parse(r.outcome));
  assert.equal(audits[0].actor,'member');
  assert.deepEqual({sourceKind:outcomes[0].sourceKind,mode:outcomes[0].mode,dataset:outcomes[0].dataset,sourceName:outcomes[0].sourceName},{sourceKind:'inbox',mode:'new',dataset:'tiles',sourceName:'tiles'});
  assert.deepEqual({sourceKind:outcomes[1].sourceKind,mode:outcomes[1].mode,dataset:outcomes[1].dataset,sourceName:outcomes[1].sourceName},{sourceKind:'inbox',mode:'merge',dataset:'tiles',sourceName:'tiles2'});
  assert.deepEqual({sourceKind:outcomes[2].sourceKind,mode:outcomes[2].mode,dataset:outcomes[2].dataset,usbMount:outcomes[2].usbMount,sourcePath:outcomes[2].sourcePath},{sourceKind:'usb',mode:'new',dataset:'usb_ds',usbMount:'media:USB1',sourcePath:'sub'});
});

test('maintenance mode allows reading local sources and canceling but blocks starting local imports',async t=>{
  const f=await fixture(t);
  f.setHandler(()=>({inbox:{available:true,path:'/data1/数据集入口',items:[]},usb:[]}));
  await f.call('maintenance.set',{scope:allowed,enabled:true,reason:'磁盘检修'},f.admin.token);
  const sources=await f.call('cloud.import.sources',{machine:allowed});
  assert.equal(sources.inbox.available,true);
  await assert.rejects(f.call('cloud.import.start',{machine:allowed,area:'dataset',dataset:'d1',mode:'new',key:randomUUID(),sourceKind:'inbox',sourceName:'d1'}),err=>err.status===503&&err.code==='MAINTENANCE_ACTIVE');
});

test('portal accepts console-user usbMount IDs and rejects malformed user prefixes',async t=>{
  const f=await fixture(t),key=randomUUID();
  f.setHandler((_m,op,args)=>{
    if(op==='datasets.import.usb.list')return {mountId:args.usbMount,name:'SANDISK',path:args.path,entries:[]};
    if(op==='datasets.import.start')return {operationId:args.key,state:'PENDING',sourceKind:'usb',mode:args.mode,dataset:args.dataset,userId:args.userId,usbMount:args.usbMount};
    return {};
  });
  const listed=await f.call('cloud.import.usb.list',{machine:allowed,usbMount:'media@amax:SANDISK',path:''});
  assert.equal(listed.mountId,'media@amax:SANDISK');
  const started=await f.call('cloud.import.start',{machine:allowed,area:'dataset',dataset:'usb_amax',mode:'new',key,sourceKind:'usb',usbMount:'run@amax:DATA:1',sourcePath:'sub'});
  assert.equal(started.usbMount,'run@amax:DATA:1');
  for(const bad of ['media@:USB','media@..:USB','media@a/b:USB','other@amax:USB','media@amax:../etc','media@amax:.hidden']){
    await assert.rejects(f.call('cloud.import.usb.list',{machine:allowed,usbMount:bad,path:''}),err=>err.status===400,bad);
  }
});
