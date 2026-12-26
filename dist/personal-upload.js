const CHUNK=1024*1024,MAX_CHUNK=16*CHUNK;
// Set to zero to keep all project files and outputs on the campus connection.
export const PORTAL_FILE_BYTES=1024**3,PORTAL_HOUR_BYTES=3*1024**3,PORTAL_SMALL_BYTES=20*CHUNK;
export function portalFileError(size,limit=PORTAL_FILE_BYTES){
  if(limit>0&&size<=limit)return '';
  const reason=limit?'这个文件或目录超过 '+limit/1024**3+' GB，只能在校园网里直传。':'项目文件和任务输出只能在校园网里直传。';
  return reason+'请连上校园网后重试，已传的部分会接着传。';
}
export function requirePortalFile(size,directoryBytes=0){
  const message=portalFileError(Math.max(size,directoryBytes));
  if(message)throw Object.assign(Error(message),{status:413});
}
export async function portalChunk(call,operation,args,route,notify,size){
  const {directoryBytes}=route;
  const request={...args};
  if(directoryBytes!==undefined)request.directoryBytes=directoryBytes;
  if(size>PORTAL_SMALL_BYTES)request.largeFile=true;
  let timer,done=false,previous;
  const poll=async()=>{
    const {machine,project,runId,path,key,jobId,offset}=args;
    try{
      const reply=await call('files.queue.status',{machine,project,runId,path,key,jobId,offset});
      const ahead=(reply.result??reply).ahead;
      if(!done&&ahead>0&&ahead!==previous){notify('正在排队，前面还有 '+ahead+' 个传输。');previous=ahead;}
    }catch{} // A failed progress query must never replay a write.
    if(!done)timer=setTimeout(poll,2000);
  };
  if(notify&&(size===undefined||size>PORTAL_SMALL_BYTES))timer=setTimeout(poll,800);
  try{return await call(operation,request);}
  catch(error){
    // A previous fallback must not pin the next automatic retry to the VPS.
    if(error.status===413){route.via='direct';await route.save?.('direct');}
    throw error;
  }finally{done=true;clearTimeout(timer);}
}
export function datasetDirectorySkip(error,path){
  const link=error?.datasetLink;
  if(error?.code!=='DATASET_DIRECTORY_LINK'||typeof link?.path!=='string'||!path.startsWith(link.path+'/')||typeof link.target!=='string')return;
  return link;
}
export const datasetSkipMessage=link=>`已跳过 ${link.path}：服务器上已改为数据集 ${link.target}，本机这份可以删除`;

export const DATASET_DIRECT_HELP='数据集只走校园网直连，避免挤占 VPS 带宽。请连上校园网后用原命令重试，原 key 会续传。';
// The web pages keep upload keys themselves, so their advice is to try the same files again.
export const BROWSER_DATASET_HELP='数据集只走校园网直连，校外不支持。请接入校园网，允许浏览器访问本地网络后重试，或带硬盘到机房。';
const BROWSER_RESUME_HINT='重新上传同一个文件会从断点继续。';
export const CAMPUS_CONNECTION_HELP='校园直连暂时不可用，请用原命令重试，原 key 和偏移已保留。';
export const campusRetryable=error=>error?.name!=='AbortError'&&![401,403,404].includes(error?.status)&&!['EACCES','EPERM','ENOENT','ENOTDIR'].includes(error?.code)&&(
  error instanceof TypeError||error?.name==='TimeoutError'||error?.code==='READ_UNAVAILABLE'||/暂时无法读取/.test(error?.message??'')||['DNS_FAILED','TCP_TIMEOUT','TCP_REFUSED','CAMPUS_UNAVAILABLE','PHYSICAL_CONNECT_FAILED','PHYSICAL_ROUTE_UNAVAILABLE','NETWORK_CHANGED','ROUTE_UNCONFIRMED','CAMPUS_ADDRESS_REQUIRED','PHYSICAL_BIND_DENIED','NATIVE_START_FAILED','NATIVE_EXITED','ACK_UNCONFIRMED','RESPONSE_INTERRUPTED','CONNECTION_FAILED','CONNECTION_REFUSED','NETWORK_UNREACHABLE','TIMEOUT','ETIMEDOUT','ECONNRESET','EPIPE','ECONNREFUSED','ENOTFOUND','EAI_AGAIN','HANDSHAKE_TIMEOUT','HANDSHAKE_EOF'].includes(error?.code)||[429,502,503,504].includes(error?.status));
export async function retryCampusRequest(send,{signal,now=()=>performance.now(),timeoutMs=60000,sleep=(ms)=>new Promise((resolve,reject)=>{const timer=setTimeout(done,ms);function done(){signal?.removeEventListener('abort',abort);resolve();}function abort(){clearTimeout(timer);reject(signal.reason);}signal?.addEventListener('abort',abort,{once:true});})}={}){
  const deadline=now()+timeoutMs;let first,delay=1000;
  for(;;){signal?.throwIfAborted();try{return await send();}catch(failure){
    const error=failure?.name==='TimeoutError'?Object.assign(Error(failure.message,{cause:failure}),{code:'TIMEOUT',receiptChecked:failure.receiptChecked}):failure;
    first??=error;if(error.receiptChecked||!campusRetryable(error))throw error;
    const remaining=deadline-now();if(remaining<=0)throw first;
    signal?.throwIfAborted();await sleep(Math.min(delay,remaining));signal?.throwIfAborted();if(now()>=deadline)throw first;delay=Math.min(16000,delay*2);
  }}
}
export const isCampusTicketMessage=message=>message==='传输凭据已到期，请重新获取。'||message==='登录已失效，请重新登录。';
export async function retryCampusFileChunk(send,refresh,options){
  let renewed=false;
  return retryCampusRequest(async()=>{
    try{return await send();}
    catch(error){
      // These node replies are sent before reading or writing the file body.
      if(renewed||error?.status!==403
        ||(error.reasonCode!=='FILE_TICKET_EXPIRED'&&!isCampusTicketMessage(error.nodeError)))throw error;
      await refresh();
      renewed=true;
      return send();
    }
  },options);
}
const encode=bytes=>{let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(text);};
// One file, one original key, offset resume, atomic finish on the node.
export async function uploadPersonalFile({call,machine,area='code',project,ownerId,dataset,transferId,ownerExecutable,path,size,read,overwrite=false,key=crypto.randomUUID(),chunkBytes=CHUNK,rawChunks=false,uploadWindow=1,signal,onProgress=()=>{},timeoutMs=7200000,wait=()=>new Promise(resolve=>setTimeout(resolve,1000)),resumeHint}){
  const scope={machine,area,...(project?{project}:{}),...(ownerId?{ownerId}:{}),...(dataset?{dataset}:{}),path,key,...(transferId?{transferId}:{})};
  const check=()=>signal?.throwIfAborted();
  const request=async(action,args={})=>{check();const value=await call('data.upload.'+action,{...scope,...args});check();return value;};
  const until=Date.now()+timeoutMs;
  const pending=async result=>{while(['UNKNOWN','DISPATCHING','COMMITTING'].includes(result.state)){if(Date.now()>=until)throw Error('结果未知，请按原上传编号查询或续传。');onProgress({...result,key,path,totalSize:size});await wait();result=await request('status');}return result;};
  try{
    onProgress({key,path,totalSize:size,offset:0,state:'STARTING'});
    let result=await pending(await request('begin',{totalSize:size,overwrite}));
    if(result.state==='COMPLETE'&&typeof ownerExecutable!=='boolean')return result;
    let offset=result.state==='COMPLETE'?size:result.offset;
    if(!Number.isSafeInteger(offset)||offset<0||offset>size)throw Error('上传偏移超出文件大小，请按原编号查询。');
    onProgress({...result,key,path,totalSize:size});
    const parallel=area==='dataset'&&rawChunks&&chunkBytes===MAX_CHUNK&&uploadWindow===2;
    // Only the head of the queue advances progress. Always drain both writes
    // before checking a gap, closing a transport or attempting final commit.
    let next=offset,lane=0,gaps=0,spacing=60,width=parallel?2:1;
    const flight=[];
    async function send(at,slot){
      check();
      const length=Math.min(chunkBytes,size-at),bytes=await read(at,length);
      check();
      if(bytes.length!==length)throw Error('本地文件大小改变，原断点已保留。');
      return pending(await request('chunk',{offset:at,data:rawChunks?bytes:encode(bytes),...(parallel?{lane:slot}:{})}));
    }
    try{
      while(offset<size){
        while(next<size&&flight.length<width){
          const ahead=flight[0];
          // A short final body would overtake its predecessor. Space the two
          // connections by part of an observed round trip, including disk I/O.
          if(ahead){
            if(next+chunkBytes>size||ahead.done)break;
            const delay=spacing-(performance.now()-ahead.started);
            if(delay>0)await Promise.race([ahead.work,new Promise(resolve=>setTimeout(resolve,delay))]);
            if(ahead.done)break;
          }
          const at=next;
          next+=Math.min(chunkBytes,size-at);
          const entry={started:performance.now(),end:next};
          entry.work=send(at,lane).then(row=>({row}),error=>({error})).then(reply=>{
            entry.done=true;
            spacing=Math.min(250,(performance.now()-entry.started)*0.35);
            return reply;
          });
          flight.push(entry);
          lane=1-lane;
        }
        const {work,end}=flight.shift(),{row,error}=await work;
        if(error){
          if(!parallel||error.reasonCode!=='UPLOAD_OFFSET_OUT_OF_ORDER'||++gaps>2)throw error;
          await Promise.all(flight.splice(0).map(entry=>entry.work));
          const status=await request('status');
          if(status?.state!=='UPLOADING'||!Number.isSafeInteger(status.offset)||status.offset<offset||status.offset>next)
            throw Error('上传进度未知，请按原编号续传。');
          // Repair one missing block alone. Its ACK reopens the negotiated window.
          offset=next=status.offset;lane=0;width=1;
          onProgress({...status,key,path,totalSize:size});
          continue;
        }
        if(row.offset!==undefined&&row.offset!==end)throw Error('上传偏移不对，请按原编号查询。');
        offset=end;gaps=0;
        if(parallel)width=2;
        onProgress({...row,key,path,totalSize:size,offset});
      }
    }finally{await Promise.all(flight.map(entry=>entry.work));}
    result=await pending(await request('finish',{...(typeof ownerExecutable==='boolean'?{executable:ownerExecutable}:{})}));
    if(result.state!=='COMPLETE')throw Error('上传尚未完成，请按原编号查询或续传。');
    onProgress({...result,key,path,totalSize:size,offset:size});return result;
  }catch(error){error.key=key;if(!(error instanceof DOMException))error.message+='\n'+(resumeHint??'上传编号：'+key+'；续传请沿用原编号。');throw error;}
}
export async function selectBrowserTransferRoute(call,args,{route,signal}){
  if(route.via&&route.via!=='auto'&&(args.area!=='dataset'||route.via==='direct'))return;
  if(args.area!=='dataset'){route.via='direct';route.save?.('direct');return;}
  const grant=await call('files.direct-ticket',args);
  try{
    const response=await fetch(new URL('/capabilities',grant.endpoint),{
      mode:'cors',redirect:'error',cache:'no-store',
      signal:signal?AbortSignal.any([signal,AbortSignal.timeout(1500)]):AbortSignal.timeout(1500),
    });
    if(response.ok===false)throw Error('校园入口未就绪。');
  }
  catch(error){signal?.throwIfAborted();throw Error(BROWSER_DATASET_HELP,{cause:error});}
  route.via='direct';route.save?.('direct');return grant;
}
export async function uploadBrowserFile(file,options){
  const {call,signal,route={},onRoute=message=>console.warn(message),key=crypto.randomUUID()}=options;
  const scope={machine:options.machine,area:options.area||'code',...(options.project?{project:options.project}:{}),...(options.ownerId?{ownerId:options.ownerId}:{}),...(options.dataset?{dataset:options.dataset}:{}),path:options.path};
  const dataset=scope.area==='dataset';
  if(!dataset&&portalFileError(Math.max(file.size,route.directoryBytes??0)))route.via='direct';
  const ticket={...scope,action:'put',uploadId:key,totalSize:file.size,
    ...(dataset?{maxChunkBytes:MAX_CHUNK,overwrite:!!options.overwrite}:{})};
  let grant;
  const refresh=async()=>{grant=await call('files.direct-ticket',ticket);};
  try{
    grant=await selectBrowserTransferRoute(call,ticket,{route,signal});
    // A directory shares the probe, but each file needs its own negotiated limit.
    if(dataset&&!grant)await refresh();
  }catch(error){error.key=key;throw error;}
  const bound=()=>grant?.chunkBytes===MAX_CHUNK&&grant.maxChunkBytes===MAX_CHUNK?MAX_CHUNK:CHUNK;
  return uploadPersonalFile({...options,key,resumeHint:BROWSER_RESUME_HINT,size:file.size,
    ...(dataset?{chunkBytes:bound(),rawChunks:true,uploadWindow:grant?.uploadWindow,timeoutMs:60000}:{}),
    read:async(offset,length)=>new Uint8Array(await file.slice(offset,offset+length).arrayBuffer()),
    call:async(operation,args)=>{
      if(operation!=='data.upload.chunk')return call(operation,args);
      if(!dataset&&route.via==='relay')return portalChunk(call,operation,args,route,onRoute,file.size);
      const bytes=dataset?args.data:Uint8Array.from(atob(args.data),c=>c.charCodeAt(0));
      const end=args.offset+bytes.length;
      let offset=args.offset,uncertain=false;
      const status=async()=>{
        let row=await call('data.upload.status',{...scope,key});
        if(grant?.uploadWindow===2&&row?.state==='UPLOADING'&&Number.isSafeInteger(row.offset)){
          if(row.offset>=0&&row.offset<offset)
            throw Object.assign(Error('请核对前一块的写入进度。'),{reasonCode:'UPLOAD_OFFSET_OUT_OF_ORDER'});
          if(row.offset>end&&row.offset<=file.size)row={...row,offset:end};
        }
        if(!Number.isSafeInteger(row?.offset)||row.offset<offset||row.offset>end
          ||['UNKNOWN','DISPATCHING','ABSENT','CANCELED'].includes(row.state)){
          throw Error('上传进度未知，请恢复连接后重试。');
        }
        offset=row.offset;
        uncertain=false;
        return row;
      };
      const send=async()=>{
        // A failed status query must only retry the read, never replay a blind write.
        if(uncertain){
          const row=await status();
          if(offset===end)return row;
        }
        while(offset<end){
          if(!grant||grant.expiresAt*1000<=Date.now()+5000)await refresh();
          const url=new URL('/v1/files/'+encodeURIComponent(grant.grantId)+'/put',grant.endpoint);
          if(url.protocol!=='https:')throw Error('校园直连需要 HTTPS 地址。');
          url.searchParams.set('offset',offset);
          url.searchParams.set('final','false');
          // A renewed ticket may have fallen back to the smaller chunk size.
          const next=Math.min(end,offset+bound());
          const body=bytes.subarray(offset-args.offset,next-args.offset);
          const timeout=AbortSignal.timeout(body.length>CHUNK?90000:30000);
          try{
            const response=await fetch(url,{method:'POST',redirect:'error',
              headers:{Authorization:'Bearer '+grant.ticket,'Content-Type':'application/octet-stream'},
              body,signal:signal?AbortSignal.any([signal,timeout]):timeout});
            const value=await response.json();
            if(!response.ok)throw Object.assign(Error(value.error||'上传连接中断，请沿用原编号续传。'),{
              status:response.status,reasonCode:value.code,nodeError:value.error,
              code:value.error==='传输中断，请按原编号和偏移续传。'?'RESPONSE_INTERRUPTED':value.code,
            });
            if(value.result?.offset!==next)throw Object.assign(Error('上传进度未知。'),{code:'ACK_UNCONFIRMED'});
            offset=next;
            if(offset===end)return value.result;
          }catch(error){
            signal?.throwIfAborted();
            if(error instanceof SyntaxError)error.code='RESPONSE_INTERRUPTED';
            if(campusRetryable(error)){
              uncertain=true;
              if(dataset)options.onProgress?.({state:'RECONNECTING',key,path:scope.path,offset,totalSize:file.size});
              const row=await status();
              if(offset===end)return row;
            }
            throw error;
          }
        }
      };
      try{return await retryCampusFileChunk(send,refresh,{...options.retry,signal});}
      catch(error){
        signal?.throwIfAborted();
        if(dataset||!campusRetryable(error)){
          if(campusRetryable(error))throw Error(BROWSER_DATASET_HELP,{cause:error});
          throw error;
        }
        const row=await status();if(offset===end)return row;
        requirePortalFile(file.size,route.directoryBytes);
        route.via='relay';route.save?.('relay');onRoute('校园直连失败，改经 VPS 继续');
        return portalChunk(call,operation,{...args,offset,data:encode(bytes.subarray(offset-args.offset))},route,onRoute,file.size);
      }
    },
  });
}
