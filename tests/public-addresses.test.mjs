import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import test from 'node:test';
import {findPublicAddressIssues,scanPublicAddresses} from '../scripts/check-public-addresses.mjs';

test('public source leaves deployment addresses in runtime configuration',async()=>{
  const issues=await scanPublicAddresses(resolve(import.meta.dirname,'..'));
  assert.deepEqual(issues,[],'Only file locations and issue categories appear in the check output');
});

test('address checks reject unlisted targets and accept reserved examples',()=>{
  const sampleFile='dist/sample.js';
  const inspect=(text,file=sampleFile)=>findPublicAddressIssues(text,file).map(issue=>issue.category);
  const nonReserved=[8,8,4,4].join('.'),syntheticLan=[192,168,50,7].join('.');
  const internal=['storage','internal'].join('.'),machine=['node','42'].join('-');
  const storageNode=['storage','node'].join('-');
  assert.deepEqual(inspect(`'https://${nonReserved}/'`),['非保留 IPv4']);
  assert.deepEqual(inspect(`'https://${internal}/'`),['内部域名或未批准的站点域名']);
  assert.deepEqual(inspect(`const hint = 'Ask ${internal} for access';`),['内部域名或未批准的站点域名']);
  assert.deepEqual(inspect(`https://${machine}:8443`),['机器名与端口配对']);
  assert.deepEqual(inspect(`https://node-42.example.test:8443 https://${machine}:8443`),['机器名与端口配对']);
  assert.deepEqual(inspect(`{"machine":"${machine}","port":8443}`),['机器名与端口配对']);
  assert.deepEqual(inspect(`{"host":"${storageNode}","port":8443}`),['机器名与端口配对']);
  assert.deepEqual(inspect(`HostName ${machine}\n  Port 8443`),['机器名与端口配对']);
  assert.deepEqual(inspect(syntheticLan),['非保留 IPv4']);
  assert.deepEqual(inspect(syntheticLan,'tests/campus-node-lan.test.js'),[]);
  const property=['obj','local'].join('.');
  assert.deepEqual(inspect(`https://node-42.example.test:8443 203.0.113.10 127.0.0.1 ${property}`),[]);
});
