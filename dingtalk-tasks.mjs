import {contactStore,migrateContacts} from './dingtalk-contacts.mjs';
import {JOB_TERMINAL} from './dist/job-progress.js';

const fail=(message,status=400)=>{throw Object.assign(Error(message),{status});};
export const taskChannel=service=>service.dingTalk?.setting('task')===true;

export function installContacts(service){
  service.dingContacts=contactStore(service.accounts);
  function maintain(){
    try{migrateContacts(service);}
    catch{console.warn('钉钉联系方式暂时无法迁移。');}
    try{service.dingContacts.prune();}
    catch{console.warn('钉钉联系方式暂时无法清理。');}
  }
  maintain();
  if(service.accounts.central)service.dingContactTimer=setInterval(maintain,60000).unref();
}

export function contactRequest(service,principal,operation,args){
  const {userId}=principal,contacts=service.dingContacts;
  if(userId===service.operatorId)fail('团队共用管理身份不能设置个人手机号。',403);
  if(!contacts)fail('联系方式存储暂不可用，请稍后再试。',503);
  const available=taskChannel(service);
  // Never select by an ID supplied by the caller, even for administrators.
  if(operation==='notifications.dingtalk.set'){
    if(!available)fail('本站尚未启用钉钉群任务通知。',409);
    if(typeof args.mobile!=='string'||!/^\+?\d{6,15}$/.test(args.mobile.trim()))fail('请填写钉钉绑定的手机号。');
  }
  try{
    switch(operation){
      case 'notifications.dingtalk.get':break;
      case 'notifications.dingtalk.set':contacts.write(userId,args.mobile.trim());break;
      case 'notifications.dingtalk.delete':contacts.remove(userId);break;
      case 'notifications.dingtalk.export':return {mobile:contacts.read(userId)};
      default:fail('未知的通知设置操作。');
    }
    const mobile=contacts.read(userId);
    return {available,masked:mobile?'•••• '+mobile.slice(-4):null};
  }catch(error){
    if(error.status)throw error;
    fail('手机号暂时无法读写，请稍后再试。',503);
  }
}

export function captureTask(service,job){
  if(job.dingtalk===true&&JOB_TERMINAL.has(job.state))service.dingTalk?.capture('task',job.id);
}

export function renderTask(service,id){
  const job=service.job(id);
  if(job?.dingtalk!==true||!JOB_TERMINAL.has(job.state))return null;
  let user;
  try{
    if(service.accounts.central)service.accounts.sessions.identityAccess(job.userId);
    user=service.accounts.get(job.userId);
  }catch{/* A stale account projection must not authorize disclosure. */}
  const active=user?.enabled&&user.id!==service.operatorId;
  const name=active?user.name?.trim():'';
  // Never substitute login names, task metadata or text supplied by a node.
  const safe=name&&/^[\p{L}\p{M}0-9 ·'-]+$/u.test(name)&&/\p{L}/u.test(name)&&
    name.replace(/\D/g,'').length<6&&(name===user.username||
      !name.toLowerCase().split(/[ ·]/).includes(user.username?.toLowerCase()));
  const result={SUCCEEDED:'已成功结束',FAILED:'运行失败',CANCELED:'已被停止'}[job.state];
  let mobile;
  if(active)try{mobile=service.dingContacts?.read(job.userId);}catch{/* A missing key must not leak a number or suppress the notice. */}
  const content=(mobile?'@'+mobile+' 你':(safe?name:'一位成员')+' ')+'提交的任务'+result+'。';
  return {message:{msgtype:'text',text:{content},at:{isAtAll:false,...(mobile?{atMobiles:[mobile]}:{})}}};
}
