// The line of time over the task list: what is drawn, what is counted instead, and nothing invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import {planHTML} from '../dist/plan-ui.js';

const now=1_790_000_000,at=seconds=>new Date((now+seconds)*1000).toISOString();
const job=(id,state,from,{started,finished,...more}={})=>({id,name:id,userId:'me',state,createdAt:at(from),...(started===undefined?{}:{startedAt:at(started),latestAttempt:{id:'A',ordinal:1,state,startedAt:now+started,finishedAt:finished===undefined?null:now+finished}}),...(finished===undefined?{}:{finishedAt:at(finished)}),...more});
const drawn=html=>[...html.matchAll(/data-plan-job="([^"]+)"/g)].map(match=>match[1]);

test('running and waiting tasks are drawn first and the rest is counted by what it is doing',()=>{
  const ended=Array.from({length:300},(_,index)=>job('done-'+index,'SUCCEEDED',-7200-index*60,{started:-7000-index*60,finished:-3600-index*60}));
  const html=planHTML([...ended,job('running','RUNNING',-5000,{started:-4000}),job('waiting','QUEUED',-300)],{now,me:'me',lanes:7}),seen=drawn(html);
  assert.ok(seen.includes('running')&&seen.includes('waiting'));assert.ok(seen.length<302);
  assert.match(html,new RegExp(`还有 ${302-seen.length} 个没画：已结束 ${302-seen.length}。都在下面的列表里`));
});

test('hundreds of waiting tasks are said to be waiting, and no lane is added for them',()=>{
  const html=planHTML(Array.from({length:200},(_,index)=>job('q'+index,'QUEUED',-60-index)),{now,me:'me',lanes:7});
  assert.equal(drawn(html).length,7);assert.match(html,/data-lanes="7"/);assert.match(html,/还有 193 个没画：排队 193。/);
});

test('a task without an estimate has no way ahead, and one that ended a day ago is not here',()=>{
  const html=planHTML([job('running','RUNNING',-5000,{started:-4000}),job('old','SUCCEEDED',-200000,{started:-199000,finished:-190000})],{now,me:'me'});
  assert.deepEqual(drawn(html),['running']);assert.doesNotMatch(html,/class="ahead"|plan-more/);
});
