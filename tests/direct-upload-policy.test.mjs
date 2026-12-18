import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {homeUploadConnectSources} from '../direct-upload-policy.mjs';

test('missing file preserves the environment, invalid sources never expand connect-src',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'direct-origins-')),file=join(dir,'origins.json');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const origin='https://old.example.test',load=()=>homeUploadConnectSources([origin],file);
  assert.equal(await load(),origin);
  const invalid=['http://example.test','https://*.example.test','https://example.test/path',
    'https://user@example.test','https://example.test?query','https://example.test#hash',origin+'; *'];
  for(const data of ['{','{}',...invalid.map(value=>JSON.stringify([value])),
    JSON.stringify(Array.from({length:32},(_,i)=>'https://host'+i+'.example.test'))]){
    await writeFile(file,data,{mode:0o600});
    await assert.rejects(load(),error=>error.message.includes('direct-upload-origins.json')&&!error.message.includes('example.test'));
  }
});
