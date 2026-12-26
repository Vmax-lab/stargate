import test from 'node:test';
import assert from 'node:assert/strict';
import {executionCall} from '../execution.mjs';
import {MACHINES} from '../dist/model.js';
const machine=MACHINES[0].id,key='11111111-1111-4111-8111-111111111111',principal={userId:'demo-user-42',role:'member'},calls=[];
const user={id:principal.userId,enabled:true,limits:{[machine]:1}};
const offset=100*1024**3+1;
const service={machines:MACHINES,store:{get:()=>user},bridge:async(machine,operation,args)=>{calls.push({machine,operation,args});return {key,state:'UPLOADING',offset,totalSize:offset+1};}};
test('current workspace uploads accept 4/100 GiB byte sizes without content digests or a read-quota gate',async()=>{
 for(const totalSize of [4*1024**3+1,100*1024**3+1]){
  await executionCall(service,principal,'data.upload.begin',{machine,key,area:'code',project:'test',path:'weights.bin',totalSize,sha256:'ignored'});
  assert.equal(calls.at(-1).args.totalSize,totalSize);assert.equal(calls.at(-1).args.sha256,undefined);
 }
});
test('large offsets remain queryable for campus resume when the Portal refuses the next chunk',async()=>{
 await assert.rejects(executionCall(service,principal,'data.upload.chunk',{machine,key,offset,data:'YQ=='}),e=>e.status===413&&/1 GB/.test(e.message));
 assert.equal(calls.at(-1).operation,'data.upload.status');
 assert.equal((await executionCall(service,principal,'data.upload.status',{machine,key})).offset,offset);
 const count=calls.length;for(const offset of [-1,1.5,Number.MAX_SAFE_INTEGER+1])await assert.rejects(executionCall(service,principal,'data.upload.chunk',{machine,key,offset,data:'YQ=='}),e=>e.status===400);assert.equal(calls.length,count);
});
