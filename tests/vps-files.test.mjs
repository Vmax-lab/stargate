import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile,mkdir,truncate,open} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setImmediate as tick} from 'node:timers/promises';
import {PortalService} from '../portal-service.mjs';
import {MACHINES} from '../dist/model.js';
import * as policy from '../dist/personal-upload.js';
import {uploadLocalFile,uploadLocalTree} from '../client-transfers.mjs';
import {downloadResultFile} from '../client-result-download.mjs';
import {downloadBrowserPath} from '../dist/file-transfer-ui.js';

const MB=1024**2,limit=1024*MB,machine=MACHINES[0].id,context={area:'code',project:'fixture'};
const file={machine,...context,path:'source',offset:0};
const blocked=error=>error.status===413&&/1 GB.*校园网/.test(error.message)&&!error.message.includes('VPN');
async function temporary(t){
  const root=await mkdtemp(join(tmpdir(),'relay-limit-'));
  t.after(()=>rm(root,{recursive:true,force:true}));return root;
}
async function fixture(t,bridge){
  const root=await temporary(t),bootstrap=join(root,'bootstrap');
  await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Synthetic-Relay-Fixture-Only!'}));
  const service=await PortalService.open(join(root,'db'),bootstrap,undefined,(_,op,args)=>bridge(op,args));
  clearInterval(service.executionTimer);service.reconciling=true;
  const userId='builtin-admin',principal={userId,username:'admin',role:'admin'},token=service.issueSession(principal);
  const jobId=randomUUID(),row={id:jobId,key:randomUUID(),userId,ownerId:userId,machine,project:'fixture',name:'fixture',cards:1,state:'SUCCEEDED',
    nodeJobId:'J000000000001',createdAt:new Date().toISOString(),spec:{id:jobId,userId,username:'admin',project:'fixture',cards:1,argv:['true']}};
  service.store.jobs.push(row);service.save(row);
  t.after(async()=>{await service.tail;service.close();});
  return {call:(op,args)=>service.invoke(token,op,args),service,jobId,principal};
}
test('old upload stops on the next chunk using the stored size and keeps its upload key and offset',async t=>{
  const key=randomUUID(),offset=limit-1,calls=[];
  const {call}=await fixture(t,async(op,args)=>{
    calls.push(op);assert.equal(args.key,key);
    return {state:'UPLOADING',offset,totalSize:limit+1};
  });
  await assert.rejects(call('data.upload.chunk',{machine,key,offset,data:'YQ==',totalSize:1}),blocked);
  assert.deepEqual(calls,['data.upload.status']);
  assert.equal((await call('data.upload.status',{machine,key})).result.offset,offset);
});
test('workspace and output use the full node size even for a one-byte read on an old node',async t=>{
  const {call,jobId}=await fixture(t,async(op,args)=>op==='logs'&&!args.download?{text:'tail'}:{size:limit+1,data:'YQ=='});
  for(const scope of [file,{...file,area:'output',runId:jobId}]){
    await assert.rejects(call('files.get',{...scope,offset:limit,portalMaxBytes:limit+10}),blocked);
  }
  assert.equal((await call('jobs.logs',{jobId,download:true,offset:limit})).result.data,'YQ==');
  assert.equal((await call('jobs.logs',{jobId})).result.text,'tail');
});
test('large log chunks run one at a time, preserve offsets, share usage and show a wait time',async t=>{
  const entered=[],gate=Promise.withResolvers();
  const {call,jobId,service,principal}=await fixture(t,async(op,args)=>{
    if(op==='logs'&&!args.download)return {text:'tail'};
    if(op==='logs'){entered.push(args.offset);await gate.promise;}
    return {data:'YQ==',size:op==='logs'?limit+4:1};
  });
  const log=offset=>call('jobs.logs',{jobId,download:true,offset});
  const reads=Promise.all([log(limit),log(limit+1)]);
  try{
    await tick();assert.deepEqual(entered,[limit]);
    assert.equal((await call('files.get',file)).result.data,'YQ==');
  }finally{gate.resolve();await reads;}
  assert.deepEqual(entered,[limit,limit+1]);
  service.db.prepare('INSERT INTO portal_file_usage(member,at,bytes) VALUES(?,?,?)').run(principal.userId,Date.now()-3300000,3*limit-3);
  await assert.rejects(log(limit+2),/3 GB.*5 分钟/);
  assert.equal((await call('jobs.logs',{jobId})).result.text,'tail');
});
test('dataset metadata stays available but a bare key cannot relay dataset content',async t=>{
  const key=randomUUID(),calls=[];
  const {call}=await fixture(t,async op=>{calls.push(op);return {dataset:'shared',state:'UPLOADING',offset:2,totalSize:3};});
  await assert.rejects(call('data.upload.chunk',{machine,key,offset:2,data:'YQ=='}),/数据集只走校园网直连/);
  await assert.rejects(call('files.get',{machine,area:'dataset',dataset:'shared',path:'part'}),/数据集只走校园网直连/);
  assert.equal((await call('data.upload.status',{machine,key})).result.offset,2);
  assert.deepEqual(calls,['data.upload.status','data.upload.status']);
});
test('a known directory over the limit is rejected before sending its first small file',async t=>{
  let requests=0;
  const {call}=await fixture(t,async()=>{requests++;return {size:1,data:'YQ=='};});
  await assert.rejects(call('files.get',{...file,directoryBytes:limit+1}),blocked);
  await assert.rejects(call('data.upload.chunk',{machine,key:randomUUID(),offset:0,data:'YQ==',directoryBytes:limit+1}),blocked);
  assert.equal(requests,0);
});
test('inclusive size boundary, combined rolling usage across sessions, and expired usage',async t=>{
  const {call,service,principal}=await fixture(t,async op=>{
    if(op==='data.upload.status')return {state:'UPLOADING',totalSize:limit,offset:0};
    if(op==='data.upload.chunk')return {offset:1};
    return {size:limit,data:'YQ=='};
  });
  const now=Date.now(),second=service.issueSession(principal);
  service.db.prepare('INSERT INTO portal_file_usage(member,at,bytes) VALUES(?,?,?)').run(principal.userId,now,3*limit-2);
  assert.equal((await call('data.upload.chunk',{machine,key:randomUUID(),data:'YQ==',offset:0})).result.offset,1);
  assert.equal((await service.invoke(second,'files.get',file)).result.data,'YQ==');
  await assert.rejects(call('files.get',file),error=>error.status===413&&/3 GB/.test(error.message));
  service.db.prepare('UPDATE portal_file_usage SET at=?').run(now-3600001);
  assert.equal((await call('files.get',file)).result.data,'YQ==');
});
test('two transfers run, the rest wait in order and a failed request releases its place',async t=>{
  const entered=[],gates=Array.from({length:4},()=>Promise.withResolvers());
  const {call}=await fixture(t,async(_,args)=>{
    const size=args.path==='small'?20*MB:20*MB+1;
    if(args.portalMaxBytes<size)return {size};
    if(args.path!=='small'){entered.push(args.path);await gates[Number(args.path)].promise;}
    return {size,data:'YQ=='};
  });
  const reads=gates.map((_,i)=>call('files.get',{...file,path:String(i)}));
  const position=async path=>(await call('files.queue.status',{...file,path})).result.ahead;
  const results=Promise.allSettled(reads);
  try{
    await tick();assert.deepEqual(entered,['0','1']);
    assert.equal(await position('2'),2);assert.equal(await position('3'),3);
    assert.equal((await call('files.get',{...file,path:'small'})).result.data,'YQ==');
    gates[1].reject(Object.assign(Error('stopped'),{status:400}));await tick();assert.deepEqual(entered,['0','1','2']);
    assert.equal(await position('3'),2);
    gates[0].resolve();await tick();assert.deepEqual(entered,['0','1','2','3']);
  }finally{for(const gate of gates)gate.resolve();await results;}
  assert.deepEqual((await results).map(r=>r.status),['fulfilled','rejected','fulfilled','fulfilled']);
});
test('a zero limit blocks even empty transfers and never advertises a size exception',()=>{
  for(const size of [0,1,limit]){
    const message=policy.portalFileError(size,0);
    assert.match(message,/校园网/);assert.doesNotMatch(message,/超过|MB|VPN/);
  }
  assert.equal(policy.portalFileError(limit),'');
});
test('a queued large upload shows the number ahead while a small upload passes immediately',async t=>{
  const small=randomUUID(),gate=Promise.withResolvers(),writes=[],messages=[];
  const {call}=await fixture(t,async(op,args)=>{
    if(op==='data.upload.status')return {totalSize:args.key===small?20*MB:limit,offset:0};
    assert.equal(op,'data.upload.chunk');writes.push(args.key);
    if(args.key!==small)await gate.promise;
    return {offset:1};
  });
  const request=key=>({machine,key,offset:0,data:'YQ=='});
  const first=randomUUID(),second=randomUUID(),last=randomUUID();
  const pending=[first,second].map(key=>call('data.upload.chunk',request(key)));
  try{
    await tick();assert.deepEqual(writes,[first,second]);
    pending.push(policy.portalChunk(call,'data.upload.chunk',request(last),{},message=>messages.push(message),limit));
    const immediate=call('data.upload.chunk',request(small));pending.push(immediate);
    await tick();assert.deepEqual(writes,[first,second,small]);
    await new Promise(resolve=>setTimeout(resolve,900));
    assert.deepEqual(messages,['正在排队，前面还有 2 个传输。']);
  }finally{gate.resolve();await Promise.all(pending);}
  assert.deepEqual(writes,[first,second,small,last]);
});
test('browser preflights a nested directory before attempting any fallback',async()=>{
  const call=async(op,args)=>{
    if(op==='files.list')return {entries:[{type:'file',name:'part',size:limit/2+1},...(args.path==='.'?[{type:'directory',name:'sub'}]:[])]};
    if(op==='files.direct-ticket')throw Object.assign(Error('offline'),{code:'TCP_TIMEOUT'});
    assert.fail(op);
  };
  await assert.rejects(downloadBrowserPath(call,{machine,...context},'.',{directory:true,retry:{timeoutMs:0},onRoute:()=>assert.fail('VPS')}),blocked);
});
test('a browser directory cannot fall back on its first small upload',async()=>{
  const call=async op=>{
    if(op==='files.direct-ticket')throw Object.assign(Error('offline'),{code:'TCP_TIMEOUT'});
    if(op==='data.upload.begin'||op==='data.upload.status')return {state:'UPLOADING',offset:0};
    assert.fail(op);
  };
  await assert.rejects(policy.uploadBrowserFile(new Blob(['a']),{machine,...context,path:'part',call,route:{directoryBytes:limit+1},retry:{timeoutMs:0}}),blocked);
});
test('quota interruption restores automatic direct download on the original partial file',async t=>{
  const root=await temporary(t),destination=join(root,'download');
  const options={machine,context,path:'source',destination};
  const call=async(op,args)=>{
    if(args.offset===0)return {result:{offset:0,size:2,data:'YQ=='}};
    throw Object.assign(Error('3 GB'),{status:413});
  };
  const offline=async()=>{throw Object.assign(Error('offline'),{code:'TCP_TIMEOUT'});};
  await assert.rejects(downloadResultFile(call,options,{transportFactory:offline,notify:()=>{}}),/3 GB/);
  const transportFactory=async()=>({request:async({offset})=>{assert.equal(offset,1);return {offset,size:2,data:'Yg=='};},close:async()=>{}});
  const result=await downloadResultFile(()=>assert.fail('VPS'),options,{transportFactory});
  assert.equal(result.resumed,true);assert.equal(result.bytes,2);
});
test('a large download paused before the policy change resumes direct from its local receipt',async t=>{
  const root=await temporary(t),destination=join(root,'out'),size=limit+1,options={machine,context,path:'source',destination};
  await writeFile(destination+'.gpuctl-route.json',JSON.stringify({via:'portal'}));
  await writeFile(destination+'.gpuctl-download.json',JSON.stringify({identity:{machine,...context,path:'source'},size,offset:0}));
  await writeFile(destination+'.gpuctl-partial','');await truncate(destination+'.gpuctl-partial',limit);
  const transportFactory=async()=>({request:async({offset})=>{assert.equal(offset,limit);return {offset,size,data:'Yg=='};},close:async()=>{}});
  const result=await downloadResultFile(()=>assert.fail('VPS'),options,{transportFactory});
  assert.equal(result.resumed,true);assert.equal(result.bytes,size);
});
test('simultaneous reads cannot both spend the last byte',async t=>{
  const {call,service,principal}=await fixture(t,async()=>{await tick();return {size:1,data:'YQ=='};});
  service.db.prepare('INSERT INTO portal_file_usage(member,at,bytes) VALUES(?,?,?)').run(principal.userId,Date.now(),3*limit-1);
  const results=await Promise.allSettled([call('files.get',file),call('files.get',file)]);
  assert.deepEqual(results.map(r=>r.status==='fulfilled'?200:r.reason.status).sort(),[200,413]);
});
test('CLI rejects forcing either direction of a large directory through the VPS before any bytes',async t=>{
  const root=await temporary(t),local=join(root,'input');await mkdir(local);
  for(const name of ['a','b']){await writeFile(join(local,name),'');await truncate(join(local,name),limit/2+1);}
  const call=async op=>{
    if(op==='files.list')return {result:{entries:['a','b'].map(name=>({name,size:limit/2+1,type:'file'}))}};
    assert.fail(op);
  };
  await assert.rejects(uploadLocalTree(call,{machine,context,local,via:'relay'}),blocked);
  await assert.rejects(downloadResultFile(call,{machine,context,path:'.',destination:join(root,'out'),via:'portal'}),blocked);
});
test('an automatic retry leaves an old VPS route, resumes direct on the same key and preserves every byte',async t=>{
  const root=await temporary(t),key=randomUUID(),local=join(root,'source'),bytes=Buffer.from('aabb');
  await writeFile(local,bytes);await truncate(local,limit+1);
  const fd=await open(local,'r+');await fd.write(bytes,0,4,limit-3);await fd.close();
  await writeFile(join(root,key+'.route.json'),JSON.stringify({via:'relay'}));
  let offset=limit-3;const stored=[];
  const call=async(op,args)=>{
    assert.equal(args.key,key);
    if(op==='data.upload.begin'||op==='data.upload.status')return {result:{state:'UPLOADING',offset}};
    if(op==='data.upload.finish')return {result:{state:'COMPLETE',offset}};
    assert.fail(op);
  };
  const options={machine,context,local,path:'source',key,stateDirectory:root};
  await assert.rejects(uploadLocalFile(call,{...options,via:'relay'}),blocked);
  const transportFactory=async(_,scope)=>{
    assert.equal(scope.identity.uploadId,key);
    return {request:async part=>{assert.equal(part.offset,offset);stored.push(part.bytes);offset+=part.bytes.length;return {offset};},close:async()=>{}};
  };
  await uploadLocalFile(call,{...options,transportFactory});
  assert.deepEqual(Buffer.concat(stored),bytes);
});
