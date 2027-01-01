import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PortalService} from '../portal-service.mjs';
import {MACHINES} from '../dist/model.js';
import {seedAccounts} from './fixtures/accounts.mjs';
const DAY=86400000;
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'portal-job-history-')),bootstrap=join(root,'bootstrap');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Synthetic-History-Test-Only!'}));
  const calls=[],service=await PortalService.open(join(root,'db'),bootstrap,undefined,async(machine,operation,args)=>{
    calls.push({machine,operation,args});
    return operation==='files.get'?{size:11,data:Buffer.from('kept output').toString('base64'),eof:true}:operation==='logs'?{text:'kept log'}:
      {state:'PENDING',nodeJobId:'J'+args.job.id.replaceAll('-','').slice(-12),assignedIndices:[]};
  });
  clearInterval(service.executionTimer);service.reconciling=true;
  const member={id:'member',username:'member',name:'Member',role:'member',enabled:true,total:1,limits:{[MACHINES[0].id]:1}};
  seedAccounts(service,member);
  const principal={userId:'builtin-admin',username:'admin',role:'admin'},token=service.issueSession(principal);
  const memberToken=service.issueSession({userId:member.id,username:member.username,role:'member'});
  t.after(async()=>{await service.tail;service.close();await rm(root,{recursive:true,force:true});});
  function add({state='SUCCEEDED',age=31,machine=MACHINES[0].id}={}){
    const id=randomUUID(),row={id,key:randomUUID(),userId:'builtin-admin',ownerId:'builtin-admin',machine,project:'fixture',name:'history fixture',cards:1,state,
      nodeJobId:'J'+id.replaceAll('-','').slice(-12),createdAt:new Date(Date.now()-90*DAY).toISOString(),finishedAt:new Date(Date.now()-age*DAY).toISOString(),
      spec:{id,userId:'builtin-admin',username:'admin',project:'fixture',cards:1,argv:['python','train.py']}};
    service.store.jobs.push(row);service.save(row);return row;
  }
  const collect=now=>{service.nextHistoryCollection=0;return service.collectJobHistory(now);};
  return {service,calls,principal,token,memberToken,add,collect};
}
test('history trash follows server grants, permits team restore and never dispatches work',async t=>{
  const f=await fixture(t),own=f.add(),hidden=f.add({machine:MACHINES[1].id});f.collect(Date.now());
  const list=(await f.service.invoke(f.memberToken,'jobs.history.list')).result;
  assert.deepEqual(list.jobs.map(j=>j.id),[own.id]);assert.equal(list.retentionDays,30);assert.equal(list.trashDays,7);
  await assert.rejects(f.service.invoke(f.memberToken,'jobs.history.list',{machine:hidden.machine}),e=>e.status===403);
  await assert.rejects(f.service.invoke(f.memberToken,'jobs.history.restore',{jobId:hidden.id}),e=>e.status===403);
  const result=(await f.service.invoke(f.memberToken,'jobs.history.restore',{jobId:own.id})).result;
  assert.equal(result.restored,true);assert.equal(f.service.job(own.id).state,'SUCCEEDED');
  assert.deepEqual(f.service.job(own.id).spec,own.spec);assert.equal(f.service.store.jobs.length,0);
  await f.service.invoke(f.memberToken,'jobs.history.restore',{jobId:own.id});
  assert.deepEqual(f.calls,[]);
});
test('expired detail cannot duplicate original submissions and output locations remain available',async t=>{
  const f=await fixture(t),row=f.add(),now=Date.now();f.collect(now);f.collect(now+7*DAY);
  assert.equal(f.service.job(row.id),undefined);
  const result=(await f.service.invoke(f.token,'jobs.submit',{machine:row.machine,project:'fixture',cards:1,key:row.key,argv:['must-not-run']})).result;
  assert.equal(result.id,row.id);assert.equal(result.state,'SUCCEEDED');assert.equal(result.historyExpired,true);
  assert.equal(f.service.db.prepare('SELECT count(*) n FROM portal_jobs').get().n,1);assert.deepEqual(f.calls,[]);
  const keyed=(await f.service.invoke(f.token,'state',{jobKey:row.key})).state.jobs;
  assert.equal(keyed[0].id,row.id);assert.equal(keyed[0].historyExpired,true);
  const located=(await f.service.invoke(f.token,'state',{view:'summary',jobId:row.id})).state.jobs[0];
  assert.equal(located.project,'fixture');assert.equal(located.machine,row.machine);
  const file=(await f.service.invoke(f.memberToken,'files.get',{machine:row.machine,project:'fixture',area:'output',runId:row.id,path:'result'})).result;
  assert.equal(Buffer.from(file.data,'base64').toString(),'kept output');
  await assert.rejects(f.service.invoke(f.token,'jobs.logs',{jobId:row.id}),e=>e.status===410&&e.code==='JOB_HISTORY_EXPIRED');
  assert.ok(f.calls.every(call=>call.operation==='files.get'));
});
test('dependency outcomes and native IDs survive detail expiry',async t=>{
  const f=await fixture(t),parent=f.add(),failed=f.add({state:'FAILED'}),now=Date.now();f.collect(now);f.collect(now+7*DAY);
  const child=(await f.service.invoke(f.token,'jobs.submit',{machine:parent.machine,project:'fixture',cards:1,key:randomUUID(),argv:['true'],after:[parent.id]})).result;
  const canceled=(await f.service.invoke(f.token,'jobs.submit',{machine:parent.machine,project:'fixture',cards:1,key:randomUUID(),argv:['true'],after:[failed.id]})).result;
  f.service.reconciling=false;await f.service.reconcile();
  assert.deepEqual(f.calls.find(call=>call.args.job?.id===child.id).args.job.after,[parent.nodeJobId]);
  assert.equal(f.service.job(canceled.id).state,'CANCELED');
  assert.equal(f.calls.some(call=>call.args.job?.id===canceled.id),false);
});
test('running, pending and unknown records survive retention and maintenance pauses collection',async t=>{
  const f=await fixture(t),rows=['RUNNING','PENDING','UNKNOWN'].map(state=>f.add({state,age:100})),old=f.add();
  await f.service.invoke(f.token,'maintenance.set',{scope:'all',enabled:true,reason:'fixture migration'});
  assert.equal(f.collect(Date.now()),undefined);assert.deepEqual(f.service.job(old.id).spec,old.spec);
  await f.service.invoke(f.token,'maintenance.set',{scope:'all',enabled:false});
  f.collect(Date.now());f.collect(Date.now()+8*DAY);
  for(const row of rows)assert.equal(f.service.job(row.id).state,row.state);
  assert.equal(f.service.job(old.id),undefined);
});

test('jobs.list pages a fixed set of submissions, including ties and backdated inserts',async t=>{
  const f=await fixture(t),{service,token}=f,rows=service.jobRows,template=f.add();
  const submitted=Array.from({length:126},(_,i)=>({...template,id:randomUUID(),key:randomUUID(),
    state:['RUNNING','SUCCEEDED','FAILED','CANCELED'][i%4],
    createdAt:new Date(Date.UTC(2026,4,1,0,0,i%2)).toISOString(),project:i%2?'recent':'early'}));
  for(const row of submitted)rows.put(row);
  const expected=service.db.prepare('SELECT id FROM portal_jobs ORDER BY created_at DESC,ordinal DESC').all().map(row=>row.id);
  const page=async cursor=>(await service.invoke(token,'jobs.list',{cursor})).result;
  service.state=()=>assert.fail('must not build a dashboard');
  let result=await page();
  assert.equal(result.jobs.length,50);
  const ids=result.jobs.map(j=>j.id);
  for(const createdAt of [new Date().toISOString(),submitted[0].createdAt,template.createdAt])
    rows.put({...template,id:randomUUID(),key:randomUUID(),createdAt});
  while(result.nextCursor!==null){
    result=await page(result.nextCursor);
    assert.ok(result.jobs.length>0&&result.jobs.length<=50);
    ids.push(...result.jobs.map(j=>j.id));
    assert.ok(ids.length<=expected.length);
  }
  assert.deepEqual(ids,expected);
  assert.deepEqual(f.calls,[]);
});

test('jobs.list separates submitters from project owners and rechecks grants on every page',async t=>{
  const f=await fixture(t),{service,token,memberToken}=f,admin=f.add(),machine=admin.machine,hidden=MACHINES[1].id;
  const insert=(overrides={})=>service.jobRows.put({...admin,id:randomUUID(),userId:'member',...overrides});
  insert({machine:hidden});
  for(let i=0;i<55;i++)insert();
  const query=async args=>(await service.invoke(memberToken,'jobs.list',args)).result;
  const first=await query({userId:admin.userId,ownerId:'member'});
  assert.equal(first.jobs.length,50);
  assert.ok(first.jobs.every(row=>row.userId==='member'&&row.machine===machine));
  assert.equal((await query({cursor:first.nextCursor})).jobs.length,5);
  assert.deepEqual((await service.invoke(token,'jobs.list')).result.jobs.map(j=>j.id),[admin.id]);
  await assert.rejects(query({machine:hidden}),e=>e.status===403);
  await service.invoke(token,'policy.save',{userId:'member',total:0,limits:{}});
  assert.deepEqual((await query({cursor:first.nextCursor})).jobs,[]);
  assert.deepEqual(f.calls,[]);
});

test('jobs.list returns complete arguments and distinguishes retained, trashed and purged detail',async t=>{
  const f=await fixture(t),{service,token}=f,now=Date.now(),old=f.add({age:50});
  f.collect(now-8*DAY);
  const trash=f.add({age:31}),kept=f.add({age:1});f.collect(now);
  const result=(await service.invoke(token,'jobs.list')).result;
  const find=row=>result.jobs.find(j=>j.id===row.id);
  for(const row of [kept,trash,old]){
    const view=find(row);
    for(const field of ['id','key','machine','project','name','cards','state','createdAt','finishedAt'])
      assert.equal(view[field],row[field],field);
    assert.ok(!('spec' in view)&&!('data' in view));
  }
  assert.deepEqual(find(kept).command,kept.spec.argv);assert.equal(find(kept).historyTrashedAt,undefined);
  assert.deepEqual(find(trash).command,trash.spec.argv);assert.ok(find(trash).historyTrashedAt);
  assert.equal(find(old).historyExpired,true);assert.equal(find(old).command,undefined);
  assert.equal(result.nextCursor,null);
});

test('jobs.list filters submission times inclusively and rejects invalid times and cursors',async t=>{
  const f=await fixture(t),{service,token}=f,row=f.add(),machine=row.machine;
  const query=async args=>(await service.invoke(token,'jobs.list',args)).result;
  const base={...row,project:'chosen',createdAt:'2026-02-28T00:00:00.000Z'};
  for(const extra of [{},{createdAt:'2026-02-28T00:00:00.001Z'},{machine:MACHINES[1].id},{project:'other'}])
    service.jobRows.put({...base,id:randomUUID(),...extra});
  const filters={project:'chosen',machine,since:'2026-02-28T08:00:00+08:00',until:'2026-02-28T00:00:00Z'};
  const {jobs}=await query(filters);
  assert.deepEqual(jobs.map(j=>j.createdAt),[base.createdAt]);
  assert.equal((await query({...filters,until:'2026-02-28'})).jobs.length,2);
  for(const args of [{since:'2026-02-29'},{until:'yesterday'},{since:'2026-04-31T11:00:00Z'},
    {since:'2026-02-28T24:00:00Z'},{since:'2027-01-02',until:'2027-01-01'},{cursor:'bad'},{cursor:'-1'},{cursor:'0.0'},{cursor:1},{cursor:'99.98'}])
    await assert.rejects(query(args),e=>e.status===400&&/[时间日期游标]/u.test(e.message));
});

test('jobs.list respects the serialized byte budget without splitting an argv or skipping its successor',async t=>{
  const f=await fixture(t),{service,token}=f,first=f.add(),argv=['run','长'.repeat(340000),'tail',''];
  for(let i=0;i<5;i++)service.jobRows.put({...first,id:randomUUID(),spec:{...first.spec,argv}});
  let cursor,seen=[];
  do{
    const {result}=await service.invoke(token,'jobs.list',{cursor});
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=2*1024**2);
    assert.ok(result.jobs.length>0);
    for(const job of result.jobs){
      assert.deepEqual(job.command,job.id===first.id?first.spec.argv:argv);
      seen.push(job.id);
    }
    cursor=result.nextCursor;assert.ok(seen.length<=6);
  }while(cursor!==null);
  assert.equal(new Set(seen).size,6);
});

test('original-key lookup returns the full command only to its submitter and never changes state previews',async t=>{
  const f=await fixture(t),{service,token,memberToken}=f,a=f.add({state:'RUNNING'}),argv=['python','x'.repeat(5000),'末尾'];
  a.spec.argv=argv;service.save(a);
  const b={...a,id:randomUUID(),userId:'member',spec:{...a.spec,userId:'member'}};
  service.jobRows.put(b);
  for(const [who,own] of [[token,a],[memberToken,b]]){
    const jobs=(await service.invoke(who,'state',{jobKey:a.key})).state.jobs;
    const mine=jobs.find(j=>j.id===own.id),other=jobs.find(j=>j.id!==own.id);
    assert.deepEqual(mine.command,argv);assert.equal(mine.commandTruncated,false);
    assert.equal(mine.commandLength,argv.join(' ').length);
    assert.equal(other.command.join(' ').length,200);assert.equal(other.commandTruncated,true);
    mine.command[0]='mutated';assert.equal(a.spec.argv[0],'python');
  }
  assert.equal(service.state(f.principal).jobs.find(j=>j.id===a.id).command.join(' ').length,200);
});
