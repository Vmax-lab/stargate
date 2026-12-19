import test from 'node:test';
import assert from 'node:assert/strict';
import {jobDot,jobStage,jobTimes,jobDuration,jobUnknown,jobReadoutApplies,jobFailure,jobSubmitter,jobProgress,jobCounts,ago} from '../dist/job-state-ui.js';

test('an unconfirmed task keeps its own mark and is never drawn as finished',()=>{
  assert.equal(jobDot({state:'UNKNOWN'}),'unknown');
  assert.equal(jobDot({state:'SOMETHING_NEW'}),'unknown');
  assert.equal(jobDot({state:'SUCCEEDED'}),'done');
  assert.equal(jobDot({state:'CANCELED'}),'cancel');
  assert.equal(jobDot({state:'PREEMPTED'}),'cancel');
  assert.equal(jobDot({state:'FAILED'}),'fail');
  assert.equal(jobDot({state:'RUNNING'}),'run');
  assert.equal(jobDot({state:'QUEUED'}),'queue');
  assert.equal(jobDot({state:'RUNNING',cancelRequested:true}),'cancel');
  assert.ok(jobUnknown({state:'UNKNOWN'}));assert.ok(!jobUnknown({state:'FAILED'}));
});

test('checking a dispatch is distinct from a real queue or a rejected submission',()=>{
  const checking={state:'SUBMITTING',dispatchPending:false,submissionState:'CHECKING'};
  const rejected={state:'FAILED',notSubmitted:true};
  assert.equal(jobDot(checking),'unknown');assert.equal(jobStage(checking),0);
  assert.equal(jobDot(rejected),'fail');assert.equal(jobStage(rejected),0);
  assert.equal(jobDot({state:'SUBMITTING',dispatchPending:true,queueReason:'等待依赖'}),'queue');
  assert.equal(jobCounts([checking,rejected,{state:'PENDING'}]).queue,1);
});

test('the timeline of an unconfirmed task stops at the last stage its record proves',()=>{
  assert.equal(jobStage({state:'UNKNOWN'}),1);
  assert.equal(jobStage({state:'UNKNOWN',latestAttempt:{startedAt:1700000000}}),3);
  assert.equal(jobStage({state:'UNKNOWN',startedAt:'2026-12-15T13:57:00Z'}),3);
  assert.equal(jobStage({state:'QUEUED'}),1);
  assert.equal(jobStage({state:'STARTING'}),2);
  assert.equal(jobStage({state:'RUNNING'}),3);
  for(const state of ['SUCCEEDED','FAILED','CANCELED'])assert.equal(jobStage({state}),4);
});

test('ended tasks in the compact view keep their start, end and duration',()=>{
  const job={state:'FAILED',startedAt:'2026-12-15T13:57:00Z',finishedAt:'2026-12-15T14:47:30Z',latestAttempt:null};
  const times=jobTimes(job);
  assert.equal(times.startedAt,Date.parse('2026-12-15T13:57:00Z')/1000);
  assert.equal(times.finishedAt,Date.parse('2026-12-15T14:47:30Z')/1000);
  assert.equal(jobDuration(job),'50:30');
  assert.equal(jobDuration({state:'SUCCEEDED',latestAttempt:{startedAt:1000,finishedAt:1000+3725}}),'1:02:05');
  assert.equal(jobDuration({state:'RUNNING',startedAt:1000}),null);
  assert.equal(jobDuration({state:'FAILED',startedAt:2000,finishedAt:1000}),null);
  assert.deepEqual(jobTimes({state:'QUEUED'}),{startedAt:null,finishedAt:null});
});

test('the failure reason the server kept is shown with its exit code',()=>{
  assert.equal(jobFailure({state:'FAILED',reason:'进程被内存上限结束（OOM），退出码 137',exitCode:137}),'进程被内存上限结束（OOM），退出码 137');
  assert.equal(jobFailure({state:'FAILED',reason:'进程退出。',exitCode:2}),'进程退出，退出码 2');
  assert.equal(jobFailure({state:'FAILED',error:'镜像拉取失败'}),'镜像拉取失败');
  assert.equal(jobFailure({state:'FAILED',failure:{message:'节点断开'}}),'节点断开');
  assert.equal(jobFailure({state:'FAILED'}),'');
});

test('gauges only claim "unknown" while a task may hold cards',()=>{
  assert.equal(jobReadoutApplies({state:'RUNNING'}),true);
  assert.equal(jobReadoutApplies({state:'UNKNOWN'}),true);
  for(const state of ['QUEUED','SUCCEEDED','FAILED','CANCELED','PREEMPTED'])assert.equal(jobReadoutApplies({state}),false);
});

test('the submitter shows the saved display name before account names',()=>{
  const users=[{id:'u1',name:'成员乙',username:'peer'}];
  assert.equal(jobSubmitter({submitter:{name:'成员甲',username:'member'},username:null,userId:'u1'},users),'成员甲');
  assert.equal(jobSubmitter({submitter:{name:null,username:'member'},userId:'u1'},users),'member');
  assert.equal(jobSubmitter({submitter:null,userId:'u1',username:'peer'},users),'成员乙');
  assert.equal(jobSubmitter({userId:'gone',username:'job-account'},users),'job-account');
  assert.equal(jobSubmitter({userId:'gone'},undefined),'成员未知');
});

const reported=(snapshot,extra={})=>({state:'RUNNING',progress:{reported:true,stale:false,error:null,snapshot:{phase:'train',epochsCompleted:null,epochsTotal:null,stepsCompleted:null,stepsTotal:null,metrics:{},etaSeconds:null,updatedAt:1000,...snapshot},...extra}});

test('the progress column shows the reported count, greys stopped progress with the time it last advanced, never invents one',()=>{
  assert.deepEqual(jobProgress(reported({epochsCompleted:12,epochsTotal:50})),{kind:'fresh',percent:24,count:'epoch 12 / 50'});
  assert.deepEqual(jobProgress(reported({stepsCompleted:42000,stepsTotal:100000,epochsCompleted:1,epochsTotal:3})),{kind:'fresh',percent:42,count:'step 42,000 / 100,000'});
  // A hung loop whose reporter still beats: updated_at is the last heartbeat (5 s ago), but progress last
  // advanced 1805 s ago. The stopped time and age come from the advance, not from the heartbeat.
  const hung={stale:true,heartbeatAgeSeconds:5,progressAgeSeconds:1805};
  assert.deepEqual(jobProgress(reported({stepsCompleted:1800,stepsTotal:6000,updatedAt:10000},hung)),{kind:'stale',checked:false,percent:30,count:'step 1,800 / 6,000',at:8200,age:1805});
  // Without the report time or either age it is not drawn as stopped progress, only described.
  for(const missing of [{updatedAt:null},{}])assert.deepEqual(jobProgress(reported({epochsCompleted:3,epochsTotal:10,...missing},{stale:true})),{kind:'none',text:'进度停滞'});
  assert.deepEqual(jobProgress(reported({epochsCompleted:3,epochsTotal:10},{...hung,heartbeatAgeSeconds:null})),{kind:'none',text:'进度停滞'});
  assert.deepEqual(jobProgress(reported({epochsCompleted:3,epochsTotal:10},{...hung,progressAgeSeconds:null})),{kind:'none',text:'进度停滞'});
  assert.deepEqual(jobProgress(reported({epochsCompleted:3,epochsTotal:10,updatedAt:null},hung)),{kind:'none',text:'进度停滞'});
  // The Portal's last check is 5 minutes old: whether progress still advances is unknown, so it is timed from
  // the check, never called stopped, even when the node had also reported a stall (both set stale).
  const expired=(extra,observation={checkedAt:new Date(9000*1000).toISOString(),ageSeconds:300})=>({...reported({stepsCompleted:1800,stepsTotal:6000,updatedAt:10000},{stale:true,observationStale:true,heartbeatAgeSeconds:305,progressAgeSeconds:310,...extra}),progressObservation:observation});
  assert.deepEqual(jobProgress(expired()),{kind:'stale',checked:true,percent:30,count:'step 1,800 / 6,000',at:9000,age:300});
  assert.deepEqual(jobProgress(expired({progressAgeSeconds:2105})),{kind:'stale',checked:true,percent:30,count:'step 1,800 / 6,000',at:9000,age:300});
  for(const observation of [null,{checkedAt:null,ageSeconds:300},{checkedAt:new Date(9000*1000).toISOString(),ageSeconds:null}])
    assert.deepEqual(jobProgress(expired({},observation)),{kind:'none',text:'进度快照已过期'});
  assert.deepEqual(jobProgress({...expired(),progress:{...expired().progress,snapshot:{...expired().progress.snapshot,stepsTotal:null}}}),{kind:'none',text:'进度快照已过期'});
  assert.deepEqual(jobProgress({state:'RUNNING'}),{kind:'none',text:'未上报'});
  assert.deepEqual(jobProgress({state:'RUNNING',progress:{reported:false,error:'invalid progress snapshot'}}),{kind:'none',text:'进度上报无效'});
  // Unconfirmed is unknown, never 0 %; queued, ended and stopping tasks have no progress to show.
  assert.deepEqual(jobProgress({state:'UNKNOWN',progress:reported({epochsCompleted:0,epochsTotal:5}).progress}),{kind:'unknown'});
  for(const job of [{state:'QUEUED'},{state:'SUCCEEDED'},{state:'FAILED'},{state:'STARTING'},{...reported({epochsCompleted:1,epochsTotal:2}),cancelRequested:true}])assert.deepEqual(jobProgress(job),{kind:'na'});
});

test('the count band counts each state mark once, unconfirmed tasks on their own',()=>{
  const jobs=[{state:'RUNNING'},{state:'STARTING'},{state:'QUEUED'},{state:'UNKNOWN'},{state:'SOMETHING_NEW'},{state:'FAILED'},{state:'SUCCEEDED'},{state:'PREEMPTED'},{state:'RUNNING',cancelRequested:true}];
  assert.deepEqual(jobCounts(jobs),{run:2,queue:1,unknown:2,fail:1,done:1,cancel:2});
  assert.deepEqual(jobCounts([]),{run:0,queue:0,unknown:0,fail:0,done:0,cancel:0});
  assert.equal(ago(12),'12 秒前');assert.equal(ago(1800),'30 分前');assert.equal(ago(7300),'2 小时前');assert.equal(ago(3*86400),'3 天前');
});
