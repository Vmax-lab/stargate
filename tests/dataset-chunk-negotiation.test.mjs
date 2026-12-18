import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {uploadLocalFile} from '../client-transfers.mjs';
import {uploadPersonalFile} from '../dist/personal-upload.js';
import {createPersonalFileTransport} from '../client-personal-file-campus.mjs';
import {campusNativePersonalFileRequest} from '../client-campus-native.mjs';

const SMALL=1024**2,LARGE=16*SMALL;
function peer(modern,size,key){
 let offset=0,storedChunk;const requests=[],sent=[];
 const grant=args=>{
  requests.push({...args});const requested=args.maxChunkBytes||SMALL;
  if(args.action==='put')storedChunk=modern?requested:(storedChunk||requested);
  const chunk=args.action==='put'?storedChunk:requested;
  return {available:true,grantId:args.action==='put'?key:randomUUID(),endpoint:'https://campus.example',certificateSha256:'a'.repeat(64),
   ticket:'fixture-ticket-for-negotiation',expiresAt:Date.now()/1000+300,chunkBytes:chunk,...(modern?{maxChunkBytes:chunk}:{}),file:{size}};
 };
 const call=async(operation,args)=>{
  if(operation==='files.direct-ticket')return {result:grant(args)};
  if(operation==='data.upload.begin'||operation==='data.upload.status')return {result:{key,state:'UPLOADING',offset,totalSize:size}};
  if(operation==='data.upload.finish'){assert.equal(offset,size);return {result:{key,state:'COMPLETE',offset,totalSize:size}};}
  assert.fail('direct upload must not send file bytes through Portal: '+operation);
 };
 const agent={async request(header,bytes){
  const bound=header.grant.chunkBytes;assert.ok(bound===SMALL||bound===LARGE);
  if(bound===LARGE)assert.equal(header.grant.maxChunkBytes,LARGE);
  if(header.op==='put'){
   assert.ok(bytes.length<=bound);assert.equal(header.offset,offset);sent.push(bytes.length);offset+=bytes.length;
   return {value:{result:{key,state:'UPLOADING',offset,totalSize:size}},raw:Buffer.alloc(0)};
  }
  const length=Math.min(bound,size-header.offset);sent.push(length);
  return {value:{metadata:{offset:header.offset,nextOffset:header.offset+length,size,totalSize:size,eof:header.offset+length===size}},raw:Buffer.alloc(length,7)};
 },async destroy(){}};
 return {call,grant,agent,requests,sent};
}

for(const modernClient of [false,true])for(const modernNode of [false,true]){
 test(`dataset upload client=${modernClient?'new':'old'} node=${modernNode?'new':'old'}`,async()=>{
  const size=2*LARGE+19,key=randomUUID(),server=peer(modernNode,size,key),context={area:'dataset',dataset:'shared'},base={machine:'node-a',...context,path:'sample.bin',action:'put',uploadId:key,totalSize:size};
  const initial=server.grant(base);let result;
  if(modernClient){
   const info={size:BigInt(size),dev:1n,ino:2n,mode:0o100600,isFile:()=>true,isSymbolicLink:()=>false};
   result=await uploadLocalFile(server.call,{machine:'node-a',context,path:'sample.bin',local:'fixture',key,via:'direct',route:{via:'direct',grant:initial},
    lstatFile:async()=>info,openFile:async()=>({stat:async()=>info,read:async(buffer,_offset,length)=>{buffer.fill(7);return {bytesRead:length};},close:async()=>{}}),
    transportFactory:(call,options)=>createPersonalFileTransport(call,{...options,agentFactory:()=>server.agent,send:campusNativePersonalFileRequest})});
  }else{
   // The released CLI used the same upload loop with 512 KiB reads and v1 grants.
   result=await uploadPersonalFile({call:async(operation,args)=>operation==='data.upload.chunk'
    ?campusNativePersonalFileRequest(initial,server.agent,'put',{offset:args.offset,bytes:Buffer.from(args.data,'base64'),final:false}): (await server.call(operation,args)).result,
    machine:'node-a',...context,path:'sample.bin',size,key,chunkBytes:512*1024,read:async(_offset,length)=>Buffer.alloc(length,7)});
  }
  assert.equal(result.state,'COMPLETE');assert.equal(result.offset,size);
  const expected=modernClient&&modernNode?LARGE:modernClient?SMALL:512*1024;
  assert.equal(server.sent[0],expected);assert.ok(server.sent.every(length=>length<=expected));
  assert.ok(server.requests.every(request=>request.uploadId===key));
 });
 test(`dataset download client=${modernClient?'new':'old'} node=${modernNode?'new':'old'}`,async()=>{
  const size=LARGE+31,key=randomUUID(),server=peer(modernNode,size,key),scope={machine:'node-a',area:'dataset',dataset:'shared',path:'sample.bin',action:'get'},initial=server.grant(scope);
  const transport=modernClient?await createPersonalFileTransport(server.call,{machine:'node-a',context:{area:'dataset',dataset:'shared'},path:'sample.bin',action:'get',initialGrant:initial,agentFactory:()=>server.agent,send:campusNativePersonalFileRequest}):null;
  let offset=0;
  while(offset<size){
   const result=transport?await transport.request({offset}):await campusNativePersonalFileRequest(initial,server.agent,'get',{offset});
   const bytes=Buffer.from(result.data,'base64');assert.ok(bytes.every(value=>value===7));offset+=bytes.length;
  }
  await transport?.close();assert.equal(offset,size);
  assert.equal(server.sent[0],modernClient&&modernNode?LARGE:SMALL);
  if(modernClient&&!modernNode)assert.equal(server.requests.at(-1).maxChunkBytes,SMALL);
 });
}

const windowOptions={machine:'node-a',area:'dataset',dataset:'shared',path:'sample.bin',
 size:2*LARGE,chunkBytes:LARGE,uploadWindow:2,rawChunks:true,read:async(_,length)=>({length})};

for(const failed of [false,true])test('second block rejected ahead of first, failed sync='+failed,{timeout:4000},async()=>{
 const key=randomUUID(),second=Promise.withResolvers(),sent=[],progress=[];
 let durable=0,queries=0,finished=false;
 const work=uploadPersonalFile({...windowOptions,key,onProgress:r=>progress.push(r.offset),call:async(op,args)=>{
  assert.equal(args.key,key);
  if(op==='data.upload.begin')return {state:'UPLOADING',offset:0};
  if(op==='data.upload.status'){queries++;assert.equal(durable,LARGE);return {state:'UPLOADING',offset:durable};}
  if(op==='data.upload.finish'){finished=true;assert.equal(durable,2*LARGE);return {state:'COMPLETE',offset:durable};}
  assert.equal(op,'data.upload.chunk');
  sent.push([args.lane,args.offset]);
  if(!args.offset){
   await second.promise;
   if(failed)throw Error('sync failed');
  }else if(!durable){
   second.resolve();
   throw Object.assign(Error('gap'),{reasonCode:'UPLOAD_OFFSET_OUT_OF_ORDER'});
  }
  assert.equal(args.offset,durable);
  durable+=args.data.length;
  return {state:'UPLOADING',offset:durable};
 }});
 if(failed){
  await assert.rejects(work,/sync failed/);
  assert.equal(finished,false);assert.equal(Math.max(...progress),0);assert.equal(queries,0);
 }else{
  assert.equal((await work).state,'COMPLETE');
  assert.equal(queries,1);assert.deepEqual(sent,[[0,0],[1,LARGE],[0,LARGE]]);
 }
});

test('a gap repairs one block alone then resumes two in flight on the original key',{timeout:4000},async()=>{
 const key=randomUUID(),rejected=Promise.withResolvers(),paired=Promise.withResolvers();
 const sent=[],size=4*LARGE;
 let queries=0,active=0;
 const result=await uploadPersonalFile({...windowOptions,key,size,call:async(op,args)=>{
  assert.equal(args.key,key);
  if(op==='data.upload.begin')return {state:'UPLOADING',offset:0};
  if(op==='data.upload.status'){
   assert.equal(active,0);queries++;
   return {state:'UPLOADING',offset:LARGE};
  }
  if(op==='data.upload.finish'){assert.equal(active,0);return {state:'COMPLETE',offset:size};}
  assert.equal(op,'data.upload.chunk');
  const at=args.offset;
  sent.push(at);active++;
  try{
   assert.ok(active<=2);
   if(at===0)await rejected.promise;
   if(at===LARGE&&!queries){
    rejected.resolve();
    throw Object.assign(Error('gap'),{reasonCode:'UPLOAD_OFFSET_OUT_OF_ORDER'});
   }
   if(at===LARGE){
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(active,1);assert.equal(sent.length,3);
   }
   if(at===2*LARGE)await paired.promise;
   if(at===3*LARGE){assert.equal(active,2);paired.resolve();}
   return {state:'UPLOADING',offset:at+args.data.length};
  }finally{active--;}
 }});
 assert.equal(result.state,'COMPLETE');assert.equal(queries,1);
 assert.deepEqual(sent,[0,LARGE,LARGE,2*LARGE,3*LARGE]);
});

test('repeated rejections at one offset stop after two status checks without finishing',async()=>{
 let queries=0,sends=0;
 await assert.rejects(uploadPersonalFile({...windowOptions,call:async(op,args)=>{
  if(op==='data.upload.chunk'){
   sends++;assert.equal(args.offset,0);
   throw Object.assign(Error('gap'),{reasonCode:'UPLOAD_OFFSET_OUT_OF_ORDER'});
  }
  if(op==='data.upload.status')queries++;
  else assert.equal(op,'data.upload.begin');
  return {state:'UPLOADING',offset:0};
 }}),{reasonCode:'UPLOAD_OFFSET_OUT_OF_ORDER'});
 assert.equal(queries,2);assert.equal(sends,3);
});

test('CLI gives each negotiated request its own transport and recovers a partial write by original key',async()=>{
 const key=randomUUID(),server=peer(true,2*LARGE,key),agents=[],offsets=[];
 const initialGrant={...server.grant({action:'put',maxChunkBytes:LARGE}),uploadWindow:2};
 const t=await createPersonalFileTransport(async(op,args)=>{
  assert.equal(op,'data.upload.status');assert.equal(args.key,key);
  return {result:{state:'UPLOADING',offset:LARGE+1}};
 },{machine:'node-a',context:{area:'dataset',dataset:'shared'},action:'put',path:'sample.bin',
  identity:{uploadId:key,totalSize:2*LARGE},initialGrant,retry:{sleep:async()=>{}},
  agentFactory:()=>{const agent={destroy(){this.closed=true;}};agents.push(agent);return agent;},
  send:async(_,agent,action,args)=>{
   offsets.push([agents.indexOf(agent),args.offset,args.bytes.length]);
   if(args.offset===LARGE)throw Object.assign(Error('lost'),{code:'ECONNRESET'});
   return {offset:args.offset+args.bytes.length};
  }});
 assert.equal(t.uploadWindow,2);
 await Promise.all([0,1].map(i=>t.request({offset:i*LARGE,bytes:Buffer.alloc(2)},i)));
 await t.close();
 assert.deepEqual(offsets,[[0,0,2],[1,LARGE,2],[2,LARGE+1,1]]);
 assert.ok(agents.every(a=>a.closed));
});

test('a larger or missing advertised window never enables parallel posts',async()=>{
 for(const uploadWindow of [undefined,3,99]){
  let offset=0;
  await uploadPersonalFile({...windowOptions,uploadWindow,call:async(op,args)=>{
   assert.equal(args.lane,undefined);
   if(op==='data.upload.chunk'){assert.equal(args.offset,offset);offset+=args.data.length;}
   return {state:op==='data.upload.finish'?'COMPLETE':'UPLOADING',offset};
  }});
  assert.equal(offset,2*LARGE);
 }
});
