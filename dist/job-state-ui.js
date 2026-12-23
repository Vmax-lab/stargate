// What one task record can honestly say in the tasks room. Pure readings only:
// a state the portal cannot confirm stays unknown and is never drawn as ended,
// and a value that does not apply is "—", not "未知".
import {endedJob} from './workbench-ui.js';

export const QUEUED=['PENDING','QUEUED','SUBMITTING'],LIVE=['RUNNING','STARTING'];
const STOPPED=['CANCELED','PREEMPTED','PREEMPTING'];
const KNOWN=new Set([...QUEUED,...LIVE,'SUCCEEDED','FAILED',...STOPPED]);

export const jobUnknown=job=>!KNOWN.has(job?.state)||job.state==='SUBMITTING'&&job.dispatchPending!==true&&!job.nodeJobId;

// Dot and chip class. Unknown keeps its own hatch; finished is a hollow ring.
export function jobDot(job){
  if(job.cancelRequested&&!endedJob(job))return 'cancel';
  if(jobUnknown(job))return 'unknown';
  if(LIVE.includes(job.state))return 'run';
  if(QUEUED.includes(job.state))return 'queue';
  if(job.state==='FAILED')return 'fail';
  if(job.state==='SUCCEEDED')return 'done';
  if(STOPPED.includes(job.state))return 'cancel';
  return 'unknown';
}

const seconds=value=>typeof value==='number'?value:typeof value==='string'&&value?Date.parse(value)/1000:NaN;
const positive=value=>Number.isFinite(value)&&value>0?value:null;

// Ended tasks arrive in a compact view without latestAttempt; read their own times then.
export function jobTimes(job){
  const attempt=job.latestAttempt||{};
  return {startedAt:positive(seconds(attempt.startedAt??job.startedAt)),finishedAt:positive(seconds(attempt.finishedAt??job.finishedAt))};
}

export function jobDuration(job){
  if(!endedJob(job))return null;
  const {startedAt,finishedAt}=jobTimes(job);if(startedAt===null||finishedAt===null||finishedAt<startedAt)return null;
  const total=Math.floor(finishedAt-startedAt),hours=Math.floor(total/3600),minutes=Math.floor(total/60)%60;
  return (hours?hours+':':'')+String(minutes).padStart(2,'0')+':'+String(total%60).padStart(2,'0');
}

// Index into 提交 · 排队 · 启动 · 运行 · 结束. Unknown stops at the last stage the record proves.
export function jobStage(job){
  if(job.notSubmitted||job.state==='SUBMITTING')return 0;
  if(QUEUED.includes(job.state))return 1;
  if(job.state==='STARTING'||(job.state==='RUNNING'&&!job.cancelRequested&&job.preparation?.state==='PREPARING'))return 2;
  if(job.state==='RUNNING')return 3;
  if(jobUnknown(job))return jobTimes(job).startedAt===null?1:3;
  return 4;
}

// GPU and memory readings only apply while a task may hold cards.
export const jobReadoutApplies=job=>!QUEUED.includes(job.state)&&!endedJob(job)&&!STOPPED.includes(job.state);

export function jobFailure(job){
  const prep=job.preparation?.state==='FAILED'?job.preparation.message:'';
  const text=String(prep||job.error||job.failure?.message||job.reason||'').trim().replace(/[。.]$/,'');
  const code=Number.isInteger(job.exitCode)&&!text.includes(String(job.exitCode))?'退出码 '+job.exitCode:'';
  return [text,code].filter(Boolean).join('，');
}

// The same order the AISpace table uses: the saved submitter first, then the member list.
export function jobSubmitter(job,users=[]){
  const member=Array.isArray(users)?users.find(user=>user.id===job.userId):null;
  return job.submitter?.name||job.submitter?.username||member?.name||member?.username||job.username||'成员未知';
}

// The count band: one number per mark, so the band and the dots in the list agree.
export const JOB_COUNTS=[['run','运行中'],['queue','排队中'],['unknown','待核对'],['fail','失败'],['done','已完成'],['cancel','取消 · 让位']];
export function jobCounts(jobs){
  const count=Object.fromEntries(JOB_COUNTS.map(([key])=>[key,0]));
  for(const job of jobs)count[jobDot(job)]++;
  return count;
}

// How long ago, in the words the readouts use.
export function ago(secondsAgo){
  const s=Math.max(0,Math.floor(secondsAgo));
  return s<60?s+' 秒前':s<3600?Math.floor(s/60)+' 分前':s<86400?Math.floor(s/3600)+' 小时前':Math.floor(s/86400)+' 天前';
}

// The progress a running task reported. Old progress keeps its last value, greyed, with the time
// of that report from the node; without that time it is not drawn as old, only described.
export function jobProgress(job){
  if(jobUnknown(job))return {kind:'unknown'};
  if(['STARTING','RUNNING'].includes(job.state)&&!job.cancelRequested&&job.preparation?.state==='PREPARING')
    return {kind:'none',text:'准备环境中'};
  if(job.state!=='RUNNING'||job.cancelRequested)return {kind:'na'};
  const p=job.progress,s=p?.snapshot;
  if(!p||p.error||p.reported!==true||!s)return {kind:'none',text:p?.error?'进度上报无效':'未上报'};
  const steps=Number.isSafeInteger(s.stepsTotal)&&s.stepsTotal>0,total=steps?s.stepsTotal:s.epochsTotal,done=steps?s.stepsCompleted:s.epochsCompleted;
  if(!(Number.isSafeInteger(total)&&total>0&&Number.isSafeInteger(done)))return {kind:'none',text:p.stale?(p.observationStale===true?'进度快照已过期':'进度停滞'):s.phase||'未上报'};
  const number=value=>value.toLocaleString('en-US'),percent=Math.max(0,Math.min(100,Math.floor(100*done/total))),count=`${steps?'step':'epoch'} ${number(done)} / ${number(total)}`;
  if(!p.stale)return {kind:'fresh',percent,count};
  const known=value=>Number.isFinite(value)&&value>=0;
  // The Portal's last check is old: whether training still advances is unknown, even if the node had also
  // seen a stall, so time it from that check (checked:true).
  if(p.observationStale===true){
    const seen=job.progressObservation,at=Date.parse(seen?.checkedAt)/1000,age=seen?.ageSeconds;
    return known(at)&&at>0&&known(age)?{kind:'stale',checked:true,percent,count,at,age}:{kind:'none',text:'进度快照已过期'};
  }
  // The node saw a stall. updated_at moves with every heartbeat; progress stopped at the last advance.
  // Both ages share the server's clock, so the advance time is exact and the age needs no browser clock.
  const at=s.updatedAt,beat=p.heartbeatAgeSeconds,age=p.progressAgeSeconds;
  return known(at)&&at>0&&known(beat)&&known(age)?{kind:'stale',checked:false,percent,count,at:at+beat-age,age}:{kind:'none',text:'进度停滞'};
}
