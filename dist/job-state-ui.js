// What one task record can honestly say in the tasks room. Pure readings only:
// a state the portal cannot confirm stays unknown and is never drawn as ended,
// and a value that does not apply is "—", not "未知".
import {endedJob} from './workbench-ui.js';

export const QUEUED=['PENDING','QUEUED','SUBMITTING'],LIVE=['RUNNING','STARTING'];
const STOPPED=['CANCELED','PREEMPTED','PREEMPTING'];
const KNOWN=new Set([...QUEUED,...LIVE,'SUCCEEDED','FAILED',...STOPPED]);

export const jobUnknown=job=>!KNOWN.has(job?.state);

// Dot and chip class. Unknown keeps its own hatch; finished is a hollow ring.
export function jobDot(job){
  if(job.cancelRequested&&!endedJob(job))return 'cancel';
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
  if(QUEUED.includes(job.state))return 1;
  if(job.state==='STARTING')return 2;
  if(job.state==='RUNNING')return 3;
  if(jobUnknown(job))return jobTimes(job).startedAt===null?1:3;
  return 4;
}

// GPU and memory readings only apply while a task may hold cards.
export const jobReadoutApplies=job=>!QUEUED.includes(job.state)&&!endedJob(job)&&!STOPPED.includes(job.state);

export function jobFailure(job){
  const text=String(job.error||job.failure?.message||job.reason||'').trim().replace(/[。.]$/,'');
  const code=Number.isInteger(job.exitCode)&&!text.includes(String(job.exitCode))?'退出码 '+job.exitCode:'';
  return [text,code].filter(Boolean).join('，');
}

// The same order the AISpace table uses: the saved submitter first, then the member list.
export function jobSubmitter(job,users=[]){
  const member=Array.isArray(users)?users.find(user=>user.id===job.userId):null;
  return job.submitter?.name||job.submitter?.username||member?.name||member?.username||job.username||'成员未知';
}
