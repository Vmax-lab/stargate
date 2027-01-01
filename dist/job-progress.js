// The training report is advisory. Scheduler state alone determines completion.
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const clean=(value,max)=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').slice(0,max):null;
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const age=value=>finite(value)&&value>=0?value:null;
const pair=(completed,total)=>completed===null&&total===null||Number.isSafeInteger(completed)&&Number.isSafeInteger(total)&&total>0&&completed>=0&&completed<=total;
export const JOB_TERMINAL=new Set(['SUCCEEDED','FAILED','CANCELED']);

export function normalizeProgress(value){
  if(value===undefined||value===null)return null;
  if(!object(value))return {reported:false,stale:false,error:'invalid progress snapshot',snapshot:null};
  const base={reported:value.reported===true,stale:value.stale===true,error:value.error?'invalid progress snapshot':null,
    heartbeatAgeSeconds:age(value.heartbeat_age_seconds),progressAgeSeconds:age(value.progress_age_seconds),snapshot:null};
  if(!base.reported)return base;
  const s=value.snapshot;
  if(!object(s)||!Number.isSafeInteger(s.sequence)||s.sequence<0||!clean(s.phase,64)||
    !pair(s.epochs_completed,s.epochs_total)||!pair(s.steps_completed,s.steps_total)||
    !object(s.metrics)||
    !['info','warning','error'].includes(s.severity)||s.eta_seconds!==null&&(!finite(s.eta_seconds)||s.eta_seconds<0))
    return {...base,reported:false,error:'invalid progress snapshot'};
  return {...base,source:'training-self-report',snapshot:{sequence:s.sequence,phase:clean(s.phase,64),
    epochsCompleted:s.epochs_completed,epochsTotal:s.epochs_total,stepsCompleted:s.steps_completed,stepsTotal:s.steps_total,
    metrics:Object.fromEntries(Object.entries(s.metrics).filter(([,value])=>finite(value))),etaSeconds:s.eta_seconds,severity:s.severity,
    message:s.severity==='info'?null:clean(s.message,512),updatedAt:age(s.updated_at)}};
}

export function normalizeAttempt(value){
  if(!object(value))return null;
  return {id:clean(value.id,256),ordinal:Number.isSafeInteger(value.ordinal)&&value.ordinal>0?value.ordinal:null,
    state:clean(value.state,40),exitCode:Number.isInteger(value.exit_code)?value.exit_code:null,
    failureReason:clean(value.failure_reason,512),startedAt:age(value.started_at),finishedAt:age(value.finished_at),
    // A borrowed GPU terminal whose cards the owning team took back; the terminal stays open.
    ...(value.gpus_returned===true?{gpusReturned:true}:{})};
}

// A release is irreversible within one attempt. Missing fields in an older
// observation cannot put its GPUs back. A queued retry starts a new request.
export function releaseObservation(job,result){
  if(['PENDING','QUEUED','SUBMITTING'].includes(result.state))return null;
  const row=result.gpuRelease,attempt=result.latestAttempt,previous=job.gpuRelease;
  if(previous&&(!attempt?.id||previous.attemptId===attempt.id))return previous;
  if(row?.reason!=='idle'||!row.attempt_id||row.attempt_id!==attempt?.id||!finite(row.released_at))return null;
  return {attemptId:attempt.id,ordinal:attempt.ordinal,reason:'idle',releasedAt:row.released_at,gpuCount:row.gpu_count};
}

export const PREPARE_NOTICE='正在准备运行环境，第一次可能要十几分钟';
export function normalizePreparation(value){
  if(!object(value)||!['PREPARING','FAILED'].includes(value.state))return null;
  const step=clean(value.step,40),message=clean(value.message,400);
  if(!step&&!message)return null;
  return {state:value.state,step,message,
    ...(typeof value.retryable==='boolean'?{retryable:value.retryable}:{}),
    ...(Number.isSafeInteger(value.attempt)&&value.attempt>0?{attempt:value.attempt}:{}),
    ...(Number.isSafeInteger(value.maxAttempts)&&value.maxAttempts>0?{maxAttempts:value.maxAttempts}:{}),
    ...(age(value.startedAt)!==null?{startedAt:age(value.startedAt)}:{}),
    ...(age(value.updatedAt)!==null?{updatedAt:age(value.updatedAt)}:{})};
}
export function preparationText(job){
  const p=job?.preparation;
  if(!p)return '';
  if(p.state==='PREPARING'&&['STARTING','RUNNING'].includes(job.state)&&!job.cancelRequested){
    const detail=p.step==='load_image'?'导入基础镜像':p.step==='pull_image'?(p.attempt>1?`下载基础镜像，第 ${p.attempt} 次尝试`:'下载基础镜像'):p.step==='create_container'?'创建运行环境':p.step==='wait'?'等待同项目运行环境准备':'';
    return `${PREPARE_NOTICE}${detail?'（'+detail+'）':''}`;
  }
  if(p.state==='FAILED'&&job.state==='FAILED')return p.message||'准备运行环境失败，请查看日志后重试。';
  return '';
}

export function applyJobFeedback(job,result){
  const release=releaseObservation(job,result);
  if(release){
    job.gpuRelease=release;
    job.assignedIndices=[];job.actualCards=0;job.gpuMetrics=null;job.backfillFor=null;
  }else delete job.gpuRelease;
  job.progress=normalizeProgress(result.progress);
  job.latestAttempt=normalizeAttempt(result.latestAttempt)??(release?job.latestAttempt:null);
  const preparation=normalizePreparation(result.preparation);
  if(preparation&&(preparation.state==='FAILED'&&job.state==='FAILED'||preparation.state==='PREPARING'&&['STARTING','RUNNING'].includes(job.state)))
    job.preparation=preparation;
  else delete job.preparation;
}

// A cached native report is not a new observation. Age only the public view;
// failed control queries must not refresh its timestamp or lifecycle.
export function projectProgress(job,now=Date.now()){
  if(!job.progress)return {};
  const checkedAt=job.progressCheckedAt??job.schedulerCheckedAt;
  const checked=Date.parse(checkedAt),elapsed=(now-checked)/1000;
  const ageSeconds=Number.isFinite(elapsed)&&elapsed>=-30?Math.max(0,elapsed):null;
  const observationStale=ageSeconds===null||ageSeconds>60;
  const aged=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&ageSeconds!==null?value+ageSeconds:value;
  return {progressObservation:{checkedAt:Number.isFinite(checked)?new Date(checked).toISOString():null,ageSeconds,stale:observationStale},
    progress:{...job.progress,stale:job.progress.stale===true||observationStale,observationStale,
      heartbeatAgeSeconds:aged(job.progress.heartbeatAgeSeconds),progressAgeSeconds:aged(job.progress.progressAgeSeconds)}};
}

const EXITED_ATTEMPTS=new Set(['EXITED_SUCCESS','EXITED_FAILURE','CANCELED','PREEMPTED']);
function isoTime(value,seconds=false){
  if(seconds?!finite(value)||value<=0:typeof value!=='string'||!value)return null;
  const date=new Date(seconds?value*1000:value);
  return Number.isFinite(date.getTime())?date.toISOString():null;
}
export function jobTiming(job){
  const attempt=job.latestAttempt,started=isoTime(attempt?.startedAt,true);
  const exited=EXITED_ATTEMPTS.has(attempt?.state)&&started&&finite(attempt?.finishedAt)
    &&attempt.finishedAt>=attempt.startedAt?isoTime(attempt.finishedAt,true):null;
  return {workerStartedAt:started,workerFinishedAt:exited,
    workerTimeSource:started?'scheduler-attempt':null,
    terminalObservedAt:JOB_TERMINAL.has(job.state)?isoTime(job.terminalObservedAt??job.finishedAt):null};
}
export function jobTimingText(job){
  if(!JOB_TERMINAL.has(job.state))return '';
  const timing=jobTiming(job),portal='门户确认终态：'+(timing.terminalObservedAt||'未记录');
  return job.notSubmitted?portal:'服务器运行结束：'+(timing.workerFinishedAt||'未确认')+' · '+portal;
}

function progressCounts(s){
  return {completed:s.stepsTotal?s.stepsCompleted:s.epochsCompleted,total:s.stepsTotal||s.epochsTotal};
}

export function progressPercent(progress){
  const s=progress?.snapshot;if(!progress?.reported||!s)return null;
  const {completed,total}=progressCounts(s);
  return Number.isFinite(total)&&total>0?Math.floor(100*completed/total):null;
}

export function remainingTime(job){
  const progress=job.progress,s=progress?.snapshot;
  if(progress?.reported!==true||progress.error||progress.stale===true||JOB_TERMINAL.has(job.state)||!s)return null;
  if(finite(s.etaSeconds)&&s.etaSeconds>=0)return {seconds:s.etaSeconds,source:'reported'};
  const {completed,total}=progressCounts(s),startedAt=job.latestAttempt?.startedAt,updatedAt=s.updatedAt;
  if(!(total>0&&completed>0&&completed<total)||job.latestAttempt?.ordinal!==1||
    !finite(startedAt)||!finite(updatedAt)||updatedAt<=startedAt)return null;
  return {seconds:(updatedAt-startedAt)*(total-completed)/completed,source:'estimated'};
}

export function remainingText(value){
  if(!value)return '剩余时间未知';
  const {seconds,source}=value;
  let text;
  if(seconds<60)text='预计不到 1 分钟';
  else if(seconds<3600)text=`预计剩余 ${Math.ceil(seconds/60)} 分钟`;
  else{
    const minutes=Math.ceil(seconds/60),hours=Math.floor(minutes/60),rest=minutes%60;
    text=`预计剩余 ${hours} 小时${rest?` ${rest} 分钟`:''}`;
  }
  return text+(source==='estimated'?'（按已用时间估算）':'');
}

export function progressText(progress){
  if(!progress)return '进度未上报';
  if(progress.error)return '进度上报无效';
  if(!progress.reported||!progress.snapshot)return '进度未上报';
  const s=progress.snapshot,parts=[s.phase];
  if(s.epochsTotal)parts.push(`轮次 ${s.epochsCompleted}/${s.epochsTotal}`);
  if(s.stepsTotal)parts.push(`步数 ${s.stepsCompleted}/${s.stepsTotal}`);
  const percent=progressPercent(progress);if(percent!==null)parts.push(percent+'%');
  if(s.etaSeconds!==null)parts.push('预计剩余 '+Math.ceil(s.etaSeconds/60)+' 分钟');
  if(progress.stale)parts.push(progress.observationStale?'进度快照已过期（服务器核验未更新）':'进度停滞（训练上报超时）');
  if(s.severity!=='info')parts.push(s.severity==='error'?'训练报告异常':'训练报告警告');
  if(s.message)parts.push(s.message);
  return parts.join(' · ');
}

export const backfillText=job=>job.backfillFor&&['STARTING','RUNNING','PREEMPTING'].includes(job.state)?'临时借用空卡，前序任务凑齐后按约定让位':'';

export function feedbackKey(job){
  return JSON.stringify([job.state,job.cancelRequested===true,job.error,job.queueReason,job.backfillFor,job.preparation,job.latestAttempt,job.progress?.stale,job.progress?.error,job.progress?.snapshot]);
}

export function submissionText(job){
  if(job.notSubmitted)return '未派发，未运行训练。'+(clean(job.error||job.reason,512)||'');
  return job.state==='SUBMITTING'&&job.submissionState?clean(job.error,512)||'正在核对派发状态。':'';
}
export function jobFeedbackText(job){
  const submission=submissionText(job),prep=preparationText(job);
  const who=clean(job.submitter?.name||job.username,32)||'-';
  const parts=[`${clean(job.name,64)||'train'} · ${who} · ${clean(job.id,256)||'-'}`,
    `${clean(job.machine,128)||'待选服务器'} · ${clean(job.state,40)||'UNKNOWN'} · ${submission||(job.preparation?.state==='PREPARING'&&prep)||progressText(job.progress)}`];
  if(!submission&&['PENDING','QUEUED','SUBMITTING','PREPARING_DATA'].includes(job.state)&&job.queueReason)parts.push('排队原因：'+clean(job.queueReason,400));
  if(backfillText(job))parts.push(backfillText(job));
  if(!submission&&job.error)parts.push(clean(job.error,512));
  else if(!submission&&prep&&job.preparation?.state==='FAILED')parts.push(clean(prep,512));
  const attempt=job.latestAttempt;
  if(attempt?.exitCode!==null&&attempt?.exitCode!==undefined)parts.push('退出码 '+attempt.exitCode);
  if(attempt?.failureReason)parts.push(attempt.failureReason);
  const timing=jobTimingText(job);if(timing)parts.push(timing);
  return parts.join('\n');
}

export const watchExitCode=job=>job.state==='SUCCEEDED'?0:job.state==='CANCELED'?130:job.state==='FAILED'?1:3;
