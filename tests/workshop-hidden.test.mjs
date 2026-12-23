// The workshop's browser entries are switched off by one constant; switching it back restores them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,copyFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {WORKSHOP_ENABLED} from '../dist/workshop-flag.js';
import {roomOrder,pageForRoute} from '../dist/navigation.js';
import {chapters,guideTarget} from '../guide.mjs';
import {WORKSHOP_ON} from './workshop-flag.mjs';

const dist=fileURLToPath(new URL('../dist/',import.meta.url));

test('switched off: no workshop room, an old #workshop link lands on 算力, the guide has no chapter',()=>{
  assert.equal(WORKSHOP_ENABLED,false);
  assert.deepEqual(roomOrder,['resources','work','jobs','datasets','community']);
  assert.equal(pageForRoute('#workshop'),'resources');assert.equal(pageForRoute('workshop'),'resources');
  assert.equal(pageForRoute('#jobs'),'jobs');
  assert.equal(chapters.some(chapter=>chapter.id==='workshop'),false);
  assert.deepEqual(guideTarget('/guide/workshop'),{redirect:'/guide'});
});

test('switched back on: the room and its address come back unchanged',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'workshop-flag-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  await copyFile(join(dist,'navigation.js'),join(dir,'navigation.js'));await writeFile(join(dir,'workshop-flag.js'),WORKSHOP_ON);
  const on=await import(pathToFileURL(join(dir,'navigation.js')).href);
  assert.deepEqual(on.roomOrder,['resources','work','jobs','datasets','community','workshop']);
  assert.equal(on.pageForRoute('#workshop'),'workshop');
});
