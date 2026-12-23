import {normalizeAttempt,normalizeProgress,jobTiming,releaseObservation} from './dist/job-progress.js';
const states=new Set(['PENDING','STARTING','RUNNING','PREEMPTING','SUCCEEDED','FAILED','CANCELED','LOST']);
const terminal=new Set(['SUCCEEDED','FAILED','CANCELED']);
export function confirmedUndispatched(job,result){
 return result?.notSubmitted===true&&['FAILED','CANCELED'].includes(result.state)&&
  !job.nodeJobId&&!result.nodeJobId&&!job.latestAttempt&&!result.latestAttempt;
}
export function unavailableObservation(reason='UNAVAILABLE'){
 return {readOnly:true,status:'UNKNOWN',retryDetected:false,manualRecovery:{required:true,reason},message:'节点暂未响应，请按原任务编号稍后查询；不会重新提交。'};
}
export function terminalNativeObservation(job,result){
 if(confirmedUndispatched(job,result))return {readOnly:true,status:'CONFIRMED',notSubmitted:true,state:result.state,
  nodeJobId:null,latestAttempt:null,observedAt:null,retryDetected:false,manualRecovery:{required:false,reason:null},
  message:'任务未派发，未运行训练。'};
 if(result?.notSubmitted===true||!states.has(result?.state))return unavailableObservation();
 const latestAttempt=normalizeAttempt(result.latestAttempt),gpuRelease=releaseObservation(job,result);
 return {readOnly:true,status:'CONFIRMED',nodeJobId:result.nodeJobId??job.nodeJobId??null,state:result.state,
  observedAt:Date.now()/1000,latestAttempt,...(gpuRelease?{gpuRelease}:{}),progress:normalizeProgress(result.progress),retryDetected:(latestAttempt?.ordinal??1)>1,
  manualRecovery:{required:false,reason:null},message:'节点当前状态。'};
}
export const portalTerminalSnapshot=job=>({state:job.state,cancelRequested:job.cancelRequested===true,...(job.gpuRelease?{gpuRelease:job.gpuRelease}:{}),...jobTiming(job)});
export function jobCompletion(job,result){
 if(!result&&confirmedUndispatched(job,job))result=job;
 const nativeObservation=terminalNativeObservation(job,result),completed=terminal.has(nativeObservation.state);
 const notSubmitted=nativeObservation.notSubmitted===true;
 return {readOnly:true,jobId:job.id,machine:job.machine,userId:job.userId,nodeJobId:result?.nodeJobId??job.nodeJobId??null,
  project:job.spec?.project??job.project??null,submission:{key:job.key??null},portalHistory:portalTerminalSnapshot(job),
  completed,state:nativeObservation.state??'UNKNOWN',nativeObservation,...(notSubmitted?{notSubmitted:true,
   failureCode:result.failureCode??null,error:result.error??null}:{}),
  ...(completed?{completedAttempt:nativeObservation.latestAttempt,observedAt:nativeObservation.observedAt}:{}),
  message:notSubmitted?nativeObservation.message:completed?'训练已结束。':'任务尚未结束或节点暂未响应，请按原编号查询。'};
}
export function nativeObservationText(value){
 if(!value)return '';
 if(value.status!=='CONFIRMED')return '节点状态未知，请按原任务编号稍后查询。';
 if(value.notSubmitted)return value.message;
 return `节点当前状态：${value.state}${value.latestAttempt?.ordinal?` · 第 ${value.latestAttempt.ordinal} 次运行`:''}`;
}
