import {uploadBrowserFile} from './personal-upload.js';
import {transferBytes} from './data-route.js';
import {copyHelp} from './copy-help-ui.js';
import {closeSheet} from './sheet-ui.js';

export function uploadFields(){
  return `<div class="dr-upload-routes">
    <strong>电脑文件夹 · 校内直传</strong>
    <button type="button" class="jr-btn ghost" data-upload-local>机房硬盘或数据集入口 →</button>
  </div>
  <div class="jr-hint">校园网有线优先，也可用校园无线。校外不支持。${copyHelp('如何上传文件夹','宿舍网、实验室和校园无线都可以尝试。允许浏览器访问本地网络，上传时保持本页打开。断网后在原浏览器选回同一台服务器、相同目标和原文件夹续传。大量小文件或网络不稳时，可把硬盘带到机房。','/guide/data')}</div>
  <div class="dr-drop" data-upload-drop>
    <span data-upload-picked>拖入文件夹或文件</span>
    <span class="dr-drop-or"><button type="button" class="jr-btn ghost" data-pick-folder>选择文件夹</button> <button type="button" class="jr-link" data-pick-files>选择文件</button></span>
    <small data-upload-estimate></small>
  </div>
  <input name="upload-files" type="file" multiple hidden><input name="upload-folder" type="file" webkitdirectory multiple hidden>
  <label>数据集名字<input class="mono" name="upload-dataset" required placeholder="新名字，或已有数据集的名字" spellcheck="false" autocomplete="off"></label>
  <details class="dr-more"><summary>放到数据集里的子目录（可选）</summary><label>子目录<input class="mono" name="upload-directory" value="." spellcheck="false"></label>
    <label class="dr-keep" hidden><input type="checkbox" name="upload-root">保留最外层文件夹</label>
  </details>
  <div class="dr-destination"><span data-upload-preview></span><strong data-upload-overwrite hidden>已有数据集，同路径文件将被替换</strong></div>
  <progress aria-label="上传总进度" hidden></progress>
  <p class="dr-status" data-upload-status role="status"></p>
  <div class="jr-actions"><button type="button" class="jr-btn ghost" data-sheet-close>关闭</button>
    <button type="button" class="jr-btn ghost" data-upload-pause hidden>暂停</button>
    <button type="submit" class="jr-btn primary">开始直传</button>
  </div>`;
}

export function duration(seconds){
  if(seconds<60)return Math.max(1,Math.ceil(seconds))+' 秒';
  if(seconds<3600)return Math.ceil(seconds/60)+' 分钟';
  return (seconds/3600).toFixed(1)+' 小时';
}

// Capture the handles synchronously. A directory reader can return many batches.
export async function droppedFiles(transfer){
  const items=[...transfer.items].filter(item=>item.kind==='file');
  const entries=items.map(item=>item.webkitGetAsEntry?.());
  if(!entries.length||entries.every(entry=>!entry)){
    if(items.some(item=>!item.type))throw Error('浏览器无法展开拖入的目录，请点「选择文件夹」。');
    return [...transfer.files].map(file=>({file,path:file.name}));
  }
  const files=[];
  async function visit(entry,parent){
    if(!entry)throw Error('读取失败，请点「选择文件夹」重试。');
    const path=parent+entry.name;
    if(entry.isFile){
      files.push({file:await new Promise((resolve,reject)=>entry.file(resolve,reject)),path});
      return;
    }
    const reader=entry.createReader();
    for(;;){
      const children=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));
      if(!children.length)return;
      for(const child of children)await visit(child,path+'/');
    }
  }
  for(const entry of entries)await visit(entry,'');
  return files;
}

// Keep a key per file until the whole selection completes. Reopening a completed
// key returns COMPLETE, so a late disconnect doesn't retransmit the first files.
// Use one indexed record per key instead of rewriting a directory-sized JSON map.
async function openKeys(){
  const db=await new Promise((resolve,reject)=>{
    const request=indexedDB.open('dataset-upload',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('keys');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  const transaction=fn=>new Promise((resolve,reject)=>{
    const tx=db.transaction('keys','readwrite');
    const result=fn(tx.objectStore('keys'));
    tx.oncomplete=()=>resolve(result?.result);
    tx.onabort=()=>reject(tx.error);
  });
  return {
    async get(id,original){
      const requestKey=await transaction(store=>{
        const read=store.get(id);
        read.onsuccess=()=>{if(!read.result)store.put(original,id);};
        return read;
      });
      return requestKey||original;
    },
    clear:ids=>transaction(store=>{for(const id of ids)store.delete(id);}),
    close:()=>db.close(),
  };
}

export function datasetUploadUI(form,{store,machine,exists,run,status,showDataset,toast}){
  const q=s=>form.querySelector(s),name=q('[name=upload-dataset]'),folder=q('[name=upload-directory]');
  const keep=q('[name=upload-root]'),progress=q('progress'),submit=q('[type=submit]'),pause=q('[data-upload-pause]');
  const files=q('[name=upload-files]'),directory=q('[name=upload-folder]'),drop=q('[data-upload-drop]');
  let selection=[],root='',automatic='',total=0,controller,reading=false,turn=0;
  const base=()=>folder.value.trim()||'.';
  const cache=()=>['dataset-upload',store.principal.userId,machine(),name.value.trim(),base()].join(':');
  const pathFor=path=>{
    const relative=root&&!keep.checked?path.slice(root.length):path;
    return base()==='.'?relative:base()+'/'+relative;
  };
  function preview(){
    const dataset=name.value.trim(),sample=selection.length?'/'+pathFor(selection[0].path):'';
    q('[data-upload-preview]').textContent='团队共用 · /datasets/'+(dataset||'数据集名')+sample+(selection.length>1?' 等':'');
    q('[data-upload-overwrite]').hidden=!dataset||!exists(dataset);
  }
  function choose(rows){
    selection=rows.sort((a,b)=>a.path.localeCompare(b.path));
    const first=selection[0]?.path||'',prefix=first.slice(0,first.indexOf('/')+1);
    root=prefix&&selection.every(row=>row.path.startsWith(prefix))?prefix:'';
    if(root&&(!name.value||name.value===automatic))name.value=automatic=root.slice(0,-1);
    keep.closest('label').hidden=!root;
    // Existing interrupted uploads used the complete path including the root.
    keep.checked=false;
    if(root)try{keep.checked=!!localStorage.getItem(cache());}catch{}
    total=selection.reduce((sum,row)=>sum+row.file.size,0);
    q('[data-upload-picked]').textContent=rows.length?`${root} · ${rows.length} 个文件 · ${transferBytes(total)}`.replace(/^ · /,''):'拖入文件夹或文件';
    q('[data-upload-estimate]').textContent=total?'按 300 Mbps 估算约 '+duration(total*8/300e6)+'，小文件多会更久':'';
    progress.hidden=true;submit.textContent='开始直传';preview();
  }
  function lock(){
    for(const input of form.querySelectorAll('input,[data-pick-folder],[data-pick-files],[data-upload-local]'))input.disabled=!!controller||reading;
    pause.hidden=!controller;
  }
  function reset(){
    turn++;controller?.abort();controller=null;reading=false;lock();
    files.value=directory.value=name.value=automatic='';folder.value='.';choose([]);
  }
  for(const input of [files,directory])input.addEventListener('change',()=>{
    if(!input.files.length)return;
    (input===files?directory:files).value='';
    choose([...input.files].map(file=>({file,path:file.webkitRelativePath||file.name})));
    status('');
  });
  for(const input of [name,folder,keep])input.addEventListener('input',preview);
  for(const type of ['dragenter','dragover'])drop.addEventListener(type,event=>{
    if(!event.dataTransfer?.types.includes('Files'))return;
    event.preventDefault();if(!controller&&!reading)drop.classList.add('over');
  });
  drop.addEventListener('dragleave',event=>{if(!drop.contains(event.relatedTarget))drop.classList.remove('over');});
  drop.addEventListener('drop',async event=>{
    drop.classList.remove('over');event.preventDefault();
    if(controller||reading||!event.dataTransfer?.files.length)return;
    const token=++turn;
    files.value=directory.value='';reading=true;lock();choose([]);status('正在读取文件夹…');
    try{
      const rows=await droppedFiles(event.dataTransfer);
      if(token!==turn)return;
      choose(rows);status(rows.length?'':'文件夹为空，请选择包含文件的目录。');
    }catch{if(token===turn)status('无法读取拖入的文件，请点「选择文件夹」或「选择文件」。');}
    finally{if(token===turn){reading=false;lock();}}
  });
  pause.addEventListener('click',()=>controller?.abort());
  form.addEventListener('submit',event=>{
    event.preventDefault();
    if(reading||controller)return;
    void run(async current=>{
      const dataset=name.value.trim(),targetMachine=machine();
      if(!selection.length)throw Error('请选择文件或文件夹。');
      if(!dataset)throw Error('请填写数据集名字。');
      const cacheKey=cache(),scope=[store.principal.userId,targetMachine,dataset],ids=[],route={};
      let legacy={};
      try{legacy=JSON.parse(localStorage.getItem(cacheKey)||'{}');}catch{}
      controller=new AbortController();lock();
      const {signal}=controller;
      let keys,done=0,sent=0,start;
      status('正在连接校园网入口…');progress.hidden=true;
      try{
        keys=await openKeys();
        for(const [index,{file,path}] of selection.entries()){
          signal.throwIfAborted();
          const target=pathFor(path),identity=target+'|'+file.size+'|'+file.lastModified;
          const id=[...scope,target,file.size,file.lastModified];
          const key=await keys.get(id,legacy[identity]||crypto.randomUUID());
          ids.push(id);
          let last;
          await uploadBrowserFile(file,{call:(op,args)=>{signal.throwIfAborted();return store.call(op,args,{signal});},
            machine:targetMachine,area:'dataset',dataset,path:target,key,route,signal,overwrite:true,
            onProgress:row=>{
              if(!current()||row.state==='STARTING')return;
              if(row.state==='RECONNECTING'){status('连接中断，正在查询断点并尝试重连…');return;}
              if(!Number.isFinite(row.offset)||['UNKNOWN','DISPATCHING','COMMITTING'].includes(row.state)){
                status('正在核对上传结果…');return;
              }
              start??=performance.now();
              if(last!==undefined)sent+=row.offset-last;
              last=row.offset;
              const elapsed=(performance.now()-start)/1000,rate=elapsed>0?sent/elapsed:0;
              const received=done+last,remaining=total-received;
              progress.hidden=!total;progress.max=total||1;progress.value=received;
              const eta=!remaining?'正在提交':rate?`${(rate*8/1e6).toFixed(1)} Mbps · 还需约 ${duration(remaining/rate)}`:'正在测速';
              status(`${index+1}/${selection.length} · ${target} · ${transferBytes(received)} / ${transferBytes(total)} · ${eta}`);
            }});
          if(!current())return;
          done+=file.size;
          if(legacy[identity]){
            localStorage.removeItem(cacheKey+':'+legacy[identity]+':via');
            delete legacy[identity];
            if(Object.keys(legacy).length)localStorage.setItem(cacheKey,JSON.stringify(legacy));
            else localStorage.removeItem(cacheKey);
          }
        }
        await keys.clear(ids);
        if(!current())return;
        showDataset(dataset);
        const message='上传完成 · 团队可用 /datasets/'+dataset;
        status(message);toast(message);
        files.value=directory.value='';choose([]);closeSheet(form.closest('dialog'));
      }catch(error){
        if(!current())return;
        submit.textContent='继续直传';
        if(signal.aborted){status('已暂停。保持文件不变，点「继续直传」恢复。');return;}
        if(!keys||error.name==='QuotaExceededError')throw Error('无法保存断点，请允许本站存储并检查浏览器空间。');
        if(error instanceof TypeError)throw Error('连接中断，请接入校园网后继续直传。');
        throw error;
      }finally{
        keys?.close();
        if(current()){controller=null;lock();}
      }
    });
  });
  return {reset,preview};
}
