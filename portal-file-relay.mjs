import {PORTAL_FILE_BYTES,PORTAL_HOUR_BYTES,PORTAL_SMALL_BYTES,requirePortalFile,DATASET_DIRECT_HELP} from './dist/personal-upload.js';
export const NEEDS_SLOT=Symbol('large file');

const HOUR=3600000;
export function installFileRelay(service){
  service.db.exec(`CREATE TABLE IF NOT EXISTS portal_file_usage(member TEXT NOT NULL,at INTEGER NOT NULL,bytes INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS portal_file_member_time ON portal_file_usage(member,at);
    CREATE INDEX IF NOT EXISTS portal_file_expiry ON portal_file_usage(at);`);
}

// All team portals run in one process. A waiting log never occupies the second slot.
const waiting=[];
let active=0,logging=false;
function queueKey(member,{machine,project,runId,path,key,jobId,offset}){
  return JSON.stringify([member,machine,project,runId,path,key,jobId,offset]);
}
export function fileAhead(service,member,args){
  const key=queueKey(member,args),index=waiting.findIndex(row=>row.service===service&&row.key===key);
  return index<0?0:active+index;
}
function admit(){
  while(active<2){
    const next=waiting.findIndex(row=>!row.log||!logging);
    if(next<0)return;
    const [row]=waiting.splice(next,1);active++;
    if(row.log)logging=true;
    row.start();
  }
}
export async function fileSlot({log=false,response,service,member,args={}},run){
  const key=queueKey(member,args);
  await new Promise(start=>{waiting.push({log,start,service,key});admit();});
  const release=()=>{active--;if(log)logging=false;admit();};
  try{
    if(response?.destroyed)throw Object.assign(Error('传输连接已关闭。'),{status:499});
    return await run();
  }finally{
    // Do not start the next read while the previous response is still draining.
    if(response&&!response.destroyed&&!response.writableFinished){
      const done=()=>{response.off('finish',done);response.off('close',done);release();};
      response.once('finish',done);response.once('close',done);
    }else release();
  }
}

// Synchronous check and debit. Sessions, keys, machines and directions share one window.
export function fileBudget(service,member,bytes=0){
  const {db}=service,now=Date.now(),cutoff=now-HOUR;
  const used=db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM portal_file_usage WHERE member=? AND at>?').get(member,cutoff).n;
  let excess=used+Math.max(1,bytes)-PORTAL_HOUR_BYTES;
  if(excess>0){
    let wait=HOUR;
    for(const row of db.prepare('SELECT at,bytes FROM portal_file_usage WHERE member=? AND at>? ORDER BY at').iterate(member,cutoff)){
      excess-=row.bytes;
      if(excess<=0){wait=row.at-cutoff;break;}
    }
    throw Object.assign(Error('经 VPS 上传和下载每小时合计最多 '+PORTAL_HOUR_BYTES/1024**3+' GB。请等 '+Math.ceil(wait/60000)+' 分钟后重试，已传的部分会接着传。'),{status:413});
  }
  if(bytes){
    db.prepare('DELETE FROM portal_file_usage WHERE at<=?').run(cutoff);
    db.prepare('INSERT INTO portal_file_usage(member,at,bytes) VALUES(?,?,?)').run(member,now,bytes);
  }
  return PORTAL_HOUR_BYTES-used-bytes;
}

export function checkRelayScope(dataset,directoryBytes){
  if(dataset)throw Object.assign(Error(DATASET_DIRECT_HELP),{status:403,code:'CAMPUS_DATA_PLANE_REQUIRED'});
  requirePortalFile(0,directoryBytes);
}
export function checkRelaySize(size){
  if(!Number.isSafeInteger(size)||size<0)throw Object.assign(Error('文件大小未知，请按原编号查询后重试。'),{status:409});
  requirePortalFile(size);
}
export async function relayDownload(service,member,read,{log=false,large=false}={}){
  const portalRemainingBytes=fileBudget(service,member);
  const portalMaxBytes=large?PORTAL_FILE_BYTES:Math.min(PORTAL_SMALL_BYTES,PORTAL_FILE_BYTES);
  const result=await read({portalRemainingBytes,...(log?{}:{portalMaxBytes})});
  // Older nodes may already have returned a chunk. Never forward it on size alone from a client.
  if(!log){
    const size=result.size??result.totalSize;
    checkRelaySize(size);
    if(!large&&size>PORTAL_SMALL_BYTES)return NEEDS_SLOT;
  }
  if(result.data)fileBudget(service,member,Buffer.byteLength(result.data,'base64'));
  return result;
}
