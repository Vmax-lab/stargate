import test from 'node:test';
import assert from 'node:assert/strict';
import {apiPost} from '../client-http.mjs';
const CLI_IDENTITY={name:'gpuctl',protocol:2};
import {createWindowsControlFetch,finishPlatformControlTransport} from '../client-windows-control.mjs';

// The current Go helper forwards the one approved CLI marker.
// Exercise the HTTP serializer through the Windows adapter, including writes,
// so a metadata change cannot be hidden by an unrestricted fetch mock.
for(const operation of ['state','community.posts.list','files.direct-ticket','data.upload.status','jobs.submit']){
  test(`${operation}: forwards the current control request without strict field rejection`,async()=>{
    const args=operation==='state'?{view:'summary'}:{key:'11111111-1111-4111-8111-111111111111'};
    const body={operation,args},calls=[];
    const transport=createWindowsControlFetch('https://portal.example',{agentFactory:()=>({
      request:async(header,bytes)=>{
        assert.equal(header.op,'control');assert.equal(header.control.path,'/api/call');
        const sent=JSON.parse(bytes);calls.push(sent);
        assert.deepEqual(Object.keys(sent).sort(),['args','client','operation']);
        assert.deepEqual(sent,{...body,client:CLI_IDENTITY});
        return {value:{status:200},raw:Buffer.from('{"ok":true}')};
      },destroy:async()=>{}
    })});
    try{
      assert.deepEqual(await apiPost('https://portal.example','call',body,{
        client:CLI_IDENTITY,fetchImpl:transport.fetchImpl,
        sleep:()=>assert.fail('a local protocol mismatch must not be masked by read retries')
      }),{ok:true});
      assert.equal(calls.length,1);
      assert.deepEqual(body,{operation,args});
    }finally{await finishPlatformControlTransport(transport);}
  });
}

test('a team portal under a path reaches only its own four API paths through the Windows control channel',async()=>{
  const headers=[];
  const transport=createWindowsControlFetch('https://portal.example/vision',{agentFactory:()=>({
    request:async header=>{headers.push(header.control);return {value:{status:200},raw:Buffer.from('{"ok":true}')};},destroy:async()=>{}
  })});
  try{
    assert.deepEqual(await apiPost('https://portal.example/vision','call',{operation:'state',args:{}},{fetchImpl:transport.fetchImpl}),{ok:true});
    assert.deepEqual(headers,[{origin:'https://portal.example',path:'/vision/api/call'}]);
    const send=path=>transport.fetchImpl('https://portal.example'+path,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:'{}'});
    for(const path of ['/api/call','/other/api/call','/visionx/api/call','/vision/api/files/direct-check','/vision/vision/api/call'])
      await assert.rejects(send(path),error=>error.code==='INVALID_CONTROL_REQUEST',path);
    assert.equal(headers.length,1);
  }finally{await finishPlatformControlTransport(transport);}
  for(const base of ['https://portal.example/a/b','https://portal.example/Vision','https://portal.example/vision?x=1'])
    assert.throws(()=>createWindowsControlFetch(base),error=>error.code==='INVALID_CONTROL_ORIGIN',base);
});
