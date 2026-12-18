import test from 'node:test';
import assert from 'node:assert/strict';
import {droppedFiles,duration} from '../dist/dataset-upload-ui.js';

test('dragging folders drains every directory batch and keeps paths, even for duplicate leaf names',async()=>{
  const file=name=>({name,isFile:true,file:ok=>ok({name})});
  const folder=(name,...batches)=>({name,createReader:()=>({readEntries:ok=>ok(batches.shift()||[])})});
  const root=folder('images',[folder('train',[file('1.jpg')])],[folder('val',[file('1.jpg')])]);
  const rows=await droppedFiles({items:[{kind:'file',webkitGetAsEntry:()=>root}]});
  assert.deepEqual(rows.map(row=>row.path),['images/train/1.jpg','images/val/1.jpg']);
  assert.equal(duration(10e9*8/300e6),'5 分钟');
});

test('an unreadable folder never becomes a fake zero-byte file',async()=>{
  await assert.rejects(droppedFiles({items:[{kind:'file',type:''}],files:[{name:'images',size:0}]}),/选择文件夹/);
});
