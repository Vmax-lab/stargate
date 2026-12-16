import {maintenanceFor,restoreMaintenanceControls,disableMaintenanceControls} from './maintenance-state.js';
import {copyHelp} from './copy-help-ui.js';
import {storageBytes} from './storage-usage.js';
import {keepOpen} from './keep-open.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const when=value=>{if(!value)return '时间未知';const date=new Date(typeof value==='number'?value*1000:value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN'):'时间未知';};
const sizeText=row=>!Number.isFinite(row?.size)?'未知':(row.complete===false?'至少 ':'')+storageBytes(row.size);
const stateLabels={PENDING:'准备中',QUEUED:'准备中',RUNNING:'进行中',TAGGING:'记账中',CANCELING:'正在取消',PAUSED:'已暂停',SUCCEEDED:'已完成',READY:'已完成',FAILED:'失败',CANCELED:'已取消',UNKNOWN:'待核对'};
const kindLabel=row=>`${row.sourceKind==='usb'?'U 盘':'入口'}${row.mode==='merge'?'并入':'新建'}`;

export function localImportRows(rows=[]){
  const local=rows.filter(r=>r.sourceKind==='inbox'||r.sourceKind==='usb');
  if(!local.length)return '<li class="dr-local-empty">暂无本机导入记录。</li>';
  return local.map(row=>{
    const stopped=['PAUSED','FAILED','CANCELED','SUCCEEDED','READY'].includes(row.state);
    const active=['PENDING','QUEUED','RUNNING','TAGGING','CANCELING'].includes(row.state);
    const progress=row.sourceKind==='usb'&&Number.isFinite(row.totalBytes)&&row.totalBytes>0&&Number.isFinite(row.bytes)
      ?`<progress max="${row.totalBytes}" value="${Math.min(row.bytes,row.totalBytes)}"></progress>`:'';
    const counts=[];
    if(Number.isFinite(row.bytes))counts.push(storageBytes(row.bytes)+(Number.isFinite(row.totalBytes)?' / '+storageBytes(row.totalBytes):''));
    if(Number.isFinite(row.filesTotal))counts.push(`${row.filesDone??0} / ${row.filesTotal} 个文件`);
    if(row.currentFile&&active)counts.push(row.currentFile);
    const mergeNotes=[];
    if(row.mode==='merge'){
      if(row.skippedDuplicates>0)mergeNotes.push(`跳过重复 ${row.skippedDuplicates} 个${row.sourceKind==='inbox'?'（已入 7 天回收站）':''}`);
      if(row.conflicts?.length)mergeNotes.push(`冲突另存 ${row.conflicts.length} 个`);
    }
    const actor=row.mergedByName||row.actorName||row.mergedBy||row.userId||'';
    const conflicts=Array.isArray(row.conflicts)&&row.conflicts.length
      ?`<details class="dr-local-conflicts" open><summary>冲突文件（${row.conflicts.length} 个已另存，未覆盖已有文件）</summary><ul>${row.conflicts.map(c=>`<li><span class="mono">${esc(c.sourcePath)}</span> → <span class="mono">${esc(c.savedAs)}</span><small>（来源 ${storageBytes(c.sourceSize)}，已有 ${storageBytes(c.existingSize)}）</small></li>`).join('')}</ul></details>`:'';
    return `<li class="dr-local-task" data-local-op="${esc(row.operationId)}">
      <div class="dr-local-task-main">
        <div class="dr-local-task-head"><span class="dr-local-badge">${esc(kindLabel(row))}</span><strong class="mono">${esc(row.path||row.sourceName||'')}</strong><span>→</span><strong class="mono">${esc(row.dataset||'')}</strong></div>
        <p class="dr-local-meta">${esc(stateLabels[row.state]||'待核对')}${counts.length?' · '+esc(counts.join(' · ')):''}${actor?' · 操作人 '+esc(actor):''}</p>
        ${mergeNotes.length?`<p class="dr-local-meta">${esc(mergeNotes.join(' · '))}</p>`:''}
        ${progress}
        ${row.error?`<p class="form-error">${esc(row.error)}</p>`:''}
        ${conflicts}
      </div>
      <div class="dr-local-actions">
        ${stopped&&row.canResume?`<button type="button" class="jr-btn ghost" data-local-resume="${esc(row.operationId)}">继续</button>`:''}
        ${['PENDING','QUEUED','RUNNING','PAUSED'].includes(row.state)?`<button type="button" class="jr-btn ghost" data-local-cancel="${esc(row.operationId)}">取消</button>`:''}
        ${stopped?`<button type="button" class="jr-btn ghost" data-local-discard="${esc(row.operationId)}">清理记录</button>`:''}
      </div>
    </li>`;
  }).join('');
}

export function localImportHTML(){
  return `<div class="dr-local-import" data-local-import>
    <div class="dr-local-top">
      <p class="dr-local-intro">从数据盘「数据集入口」或只读 U 盘导入。${copyHelp('本机导入','到机房请把文件夹放进桌面「数据集入口」快捷方式，或直接插 U 盘。入口新建同盘瞬间移入，U 盘后台复制并逐文件核对大小；并入时不覆盖已有文件，不同大小按 .conflict-1 另存。','/guide/data')}</p>
      <button type="button" class="jr-btn ghost" id="local-import-refresh">刷新来源</button>
    </div>
    <p class="dr-status" id="local-import-status" role="status"></p>
    <section class="dr-local-block" aria-labelledby="local-inbox-title">
      <div class="dr-local-block-head"><h3 id="local-inbox-title">数据集入口</h3><span class="mono dr-local-path" data-local-inbox-path></span></div>
      <div data-local-inbox-list><p class="storage-empty">点击「刷新来源」读取入口目录。</p></div>
    </section>
    <section class="dr-local-block" aria-labelledby="local-usb-title">
      <div class="dr-local-block-head"><h3 id="local-usb-title">U 盘（只读）</h3><span class="dr-local-path">自动挂载位置</span></div>
      <div data-local-usb-list><p class="storage-empty">点击「刷新来源」读取已挂载 U 盘。</p></div>
      <div class="dr-local-usb-browser" data-local-usb-browser hidden>
        <div class="dr-local-browser-head"><strong class="mono" data-local-usb-current></strong><div class="dr-local-actions"><button type="button" class="jr-btn ghost" id="local-usb-up" hidden>← 上一级</button><button type="button" class="jr-btn ghost" id="local-usb-pick-current">选择当前目录</button><button type="button" class="jr-btn ghost" id="local-usb-close">收起</button></div></div>
        <div data-local-usb-entries></div>
      </div>
    </section>
    <form id="local-import-form" class="dr-local-form" hidden>
      <div class="dr-local-picked"><strong data-local-selected-summary></strong><p class="dr-local-warn-line" data-local-copying-warn hidden>该目录最近 2 分钟内有文件变化，可能还在拷贝；确认已拷完后再导入。</p></div>
      <div class="dr-local-fields">
        <label class="field"><span>导入方式</span><select name="local-import-mode"><option value="new">新建数据集</option><option value="merge">并入已有数据集</option></select></label>
        <label class="field" data-local-new-field><span>新数据集名称</span><input class="mono" name="local-import-dataset" required autocomplete="off" spellcheck="false" placeholder="默认使用文件夹名"></label>
        <label class="field" data-local-merge-field hidden><span>目标已有数据集</span><select name="local-import-existing"></select></label>
      </div>
      <p class="jr-hint" data-local-merge-hint hidden>同路径同大小跳过（入口文件入 7 天回收站），不同大小另存为 .conflict-1，不覆盖已有文件，不改原上传人。</p>
      <div class="dr-local-actions"><button type="submit" class="jr-btn primary">确认导入</button><button type="button" class="jr-btn ghost" id="local-import-clear">重选来源</button></div>
    </form>
    <aside id="local-import-pending" class="dr-local-pending" hidden>
      <p>导入结果未知，请按原编号查询，不要重复新建。</p>
      <details><summary>操作编号</summary><code id="local-import-pending-key"></code></details>
      <div class="dr-local-actions"><button type="button" class="jr-btn ghost" id="local-import-check">查询状态</button><button type="button" class="jr-btn primary" id="local-import-retry">用同一请求重试</button></div>
    </aside>
    <section class="dr-local-block" aria-labelledby="local-tasks-title">
      <div class="dr-local-block-head"><h3 id="local-tasks-title">本机导入记录</h3></div>
      <ul id="local-import-list" class="dr-local-tasks"><li class="dr-local-empty">暂无本机导入记录。</li></ul>
    </section>
  </div>`;
}

export function localImportUI(store,section,{getMachine,getDatasets,onImported,toast}){
  let epoch=0,busy=false,timer=null,picked=null,usbBrowse=null;
  const pending=new Map(),knownSucceeded=new Set();
  const $=s=>section.querySelector(s);
  const scope=()=>JSON.stringify([store.principal?.userId,store.authGeneration,getMachine()]);
  const context=()=>JSON.stringify([store.principal?.userId,store.authGeneration,getMachine(),epoch]);
  const report=text=>{const el=$('#local-import-status');if(el)el.textContent=text;};
  const sheet=()=>$('#dr-local-import-sheet');

  function syncMode(){
    const mode=$('[name=local-import-mode]')?.value||'new',merging=mode==='merge';
    const newField=$('[data-local-new-field]'),mergeField=$('[data-local-merge-field]'),hint=$('[data-local-merge-hint]');
    if(newField)newField.hidden=merging;
    if(mergeField)mergeField.hidden=!merging;
    if(hint)hint.hidden=!merging;
    const input=$('[name=local-import-dataset]');if(input)input.required=!merging;
    const select=$('[name=local-import-existing]');if(select)select.required=merging;
  }

  function populateExisting(){
    const select=$('[name=local-import-existing]');if(!select)return;
    const names=getDatasets(getMachine())||[],previous=select.value;
    select.innerHTML=names.length
      ?names.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('')
      :'<option value="">暂无已有数据集</option>';
    if(previous&&names.includes(previous))select.value=previous;
  }

  function controls(){
    const root=$('[data-local-import]');if(!root)return;
    restoreMaintenanceControls(root);
    const owner=store.data?.users?.find(row=>row.id===store.principal?.userId);
    const disabled=busy||!store.production||!store.principal||!getMachine()||owner?.enabled===false;
    const held=pending.get(scope());
    for(const el of root.querySelectorAll('input,button:not([data-copy-help]),select')){
      el.disabled=disabled||(!!held&&el.closest('#local-import-form')!==null);
    }
    disableMaintenanceControls(root,'#local-import-form [type=submit],#local-import-retry,[data-local-resume],[data-local-discard]',maintenanceFor(store.data?.operationalMaintenance,getMachine()));
    $('#local-import-pending').hidden=!held;
    $('#local-import-pending-key').textContent=held?.args.key||'';
    syncMode();
  }

  function reset(forgetPending=true){
    epoch++;clearTimeout(timer);timer=null;busy=false;picked=null;usbBrowse=null;
    if(forgetPending)pending.clear();
    const form=$('#local-import-form');if(form)form.hidden=true;
    const browser=$('[data-local-usb-browser]');if(browser)browser.hidden=true;
    const inbox=$('[data-local-inbox-list]');if(inbox)inbox.innerHTML='<p class="storage-empty">点击「刷新来源」读取入口目录。</p>';
    const usb=$('[data-local-usb-list]');if(usb)usb.innerHTML='<p class="storage-empty">点击「刷新来源」读取已挂载 U 盘。</p>';
    const list=$('#local-import-list');if(list)list.innerHTML='<li class="dr-local-empty">暂无本机导入记录。</li>';
  }

  async function run(fn){
    if(busy||!store.production||!store.principal||!getMachine())return;
    const owner=store.data?.users?.find(row=>row.id===store.principal.userId);
    if(owner?.enabled===false){report('账号已停用，请重新登录或联系管理员。');return;}
    busy=true;controls();
    const expected=context();
    const check=()=>{if(expected!==context())throw Error('账号或服务器已改变。');};
    const call=async(op,args={})=>{check();const result=await store.call(op,args);check();return result;};
    try{await fn(call,check);}
    catch(error){if(expected===context()){report(error.message);toast(error.message);}}
    finally{if(expected===context()){busy=false;controls();}}
  }

  function renderSources(result){
    const inbox=result?.inbox||{},usb=Array.isArray(result?.usb)?result.usb:[];
    const pathEl=$('[data-local-inbox-path]');if(pathEl)pathEl.textContent=inbox.path||'';
    const inboxBox=$('[data-local-inbox-list]');
    if(!inbox.available){
      inboxBox.innerHTML=`<p class="dr-local-unavailable" data-local-inbox-reason>${esc(inbox.reason||'本节点暂不提供数据集入口。')}</p>`;
    }else if(!inbox.items?.length){
      inboxBox.innerHTML='<p class="storage-empty">入口里暂无文件夹。把数据集目录放进桌面「数据集入口」后点刷新。</p>';
    }else{
      inboxBox.innerHTML=`<ul class="dr-local-sources">${inbox.items.map(item=>`<li class="dr-local-source" data-inbox-item="${esc(item.name)}">
        <div class="dr-local-source-main">
          <div class="dr-local-source-title"><strong class="mono">${esc(item.name)}</strong>${item.possiblyCopying?'<span class="dr-local-warn">可能还在拷贝</span>':''}</div>
          <p class="dr-local-meta">${esc(sizeText(item))} · 修改于 ${esc(when(item.modifiedAt))}</p>
        </div>
        <div class="dr-local-actions"><button type="button" class="jr-btn ghost" data-pick-inbox="${esc(item.name)}" data-copying="${item.possiblyCopying?'true':'false'}">导入</button></div>
      </li>`).join('')}</ul>${inbox.complete===false?'<p class="storage-empty">部分目录暂时读不到，列表可能不全。</p>':''}`;
    }
    const usbBox=$('[data-local-usb-list]');
    if(!usb.length){
      usbBox.innerHTML='<p class="storage-empty">未检测到已自动挂载的 U 盘。</p>';
    }else{
      usbBox.innerHTML=`<ul class="dr-local-sources">${usb.map(drive=>`<li class="dr-local-source" data-usb-drive="${esc(drive.mountId)}">
        <div class="dr-local-source-main">
          <div class="dr-local-source-title"><strong class="mono">${esc(drive.name)}</strong></div>
          <p class="dr-local-meta">${Number.isFinite(drive.usedBytes)&&Number.isFinite(drive.totalBytes)?`已用 ${storageBytes(drive.usedBytes)} / ${storageBytes(drive.totalBytes)}`:'只读 U 盘'}</p>
        </div>
        <div class="dr-local-actions"><button type="button" class="jr-btn ghost" data-usb-browse="${esc(drive.mountId)}" data-usb-name="${esc(drive.name)}">浏览目录</button><button type="button" class="jr-btn ghost" data-pick-usb-root="${esc(drive.mountId)}" data-usb-name="${esc(drive.name)}">导入整盘</button></div>
      </li>`).join('')}</ul>`;
    }
  }

  function renderUsbBrowser(listing){
    usbBrowse=listing;
    const box=$('[data-local-usb-browser]');if(!box)return;
    box.hidden=false;
    $('[data-local-usb-current]').textContent=listing.name+(listing.path?' / '+listing.path:'');
    $('#local-usb-up').hidden=!listing.path;
    const entries=Array.isArray(listing.entries)?listing.entries:[];
    $('[data-local-usb-entries]').innerHTML=entries.length
      ?`<ul class="dr-local-usb-list">${entries.map(entry=>entry.type==='directory'
        ?`<li class="dr-local-usb-row"><span class="mono">${esc(entry.name)}/</span><div class="dr-local-actions"><button type="button" class="jr-btn ghost" data-usb-enter="${esc(entry.path)}">打开</button><button type="button" class="jr-btn ghost" data-pick-usb-dir="${esc(entry.path)}" data-usb-dir-name="${esc(entry.name)}">选择</button></div></li>`
        :`<li class="dr-local-usb-row is-file"><span class="mono">${esc(entry.name)}</span><span class="dr-local-meta">${storageBytes(entry.size)}</span></li>`).join('')}</ul>`
      :'<p class="storage-empty">空目录。</p>';
  }

  function chooseSource(source){
    picked=source;
    populateExisting();
    const form=$('#local-import-form');form.hidden=false;
    $('[data-local-selected-summary]').textContent=source.sourceKind==='inbox'
      ?`已选来源：数据集入口 / ${source.sourceName}`
      :`已选来源：U 盘 / ${source.mountName}${source.sourcePath?' / '+source.sourcePath:''}`;
    $('[data-local-copying-warn]').hidden=!source.possiblyCopying;
    $('[name=local-import-mode]').value='new';
    $('[name=local-import-dataset]').value=source.defaultName||'';
    syncMode();controls();
    form.scrollIntoView({block:'nearest'});
  }

  async function refreshTasks(call,{notifyNew=false}={}){
    const result=await call('cloud.import.list',{machine:getMachine()}),rows=result?.imports;
    if(!Array.isArray(rows))throw Error('导入记录未确认，请重新查询。');
    const held=pending.get(scope());
    if(held&&rows.some(r=>r.operationId===held.args.key&&r.state&&r.state!=='UNKNOWN')){
      pending.delete(scope());report('已找到原导入任务，没有重复创建。');
    }
    for(const row of rows){
      if((row.sourceKind==='inbox'||row.sourceKind==='usb')&&row.state==='SUCCEEDED'){
        if(notifyNew&&!knownSucceeded.has(row.operationId)){
          const summary=row.conflicts?.length?`（${row.conflicts.length} 个冲突已另存）`:'';
          toast(`${row.mode==='merge'?'已并入':'已导入'}数据集 ${row.dataset}${summary}`);
          onImported?.(getMachine(),row.dataset,row);
        }
        knownSucceeded.add(row.operationId);
      }
    }
    const list=$('#local-import-list');keepOpen(list,()=>{list.innerHTML=localImportRows(rows);});
    clearTimeout(timer);
    const hasActive=rows.some(r=>(r.sourceKind==='inbox'||r.sourceKind==='usb')&&['PENDING','QUEUED','RUNNING','TAGGING','CANCELING'].includes(r.state));
    if(hasActive&&sheet()?.open){
      timer=setTimeout(()=>{if(!document.hidden&&sheet()?.open)void run(c=>refreshTasks(c,{notifyNew:true}));},2000);
    }
    return rows;
  }

  async function loadAll(call,{keepStatus=false}={}){
    if(!keepStatus)report('读取本机来源中…');
    const [sources]=await Promise.all([
      call('cloud.import.sources',{machine:getMachine()}),
      refreshTasks(call,{notifyNew:false}),
    ]);
    renderSources(sources);
    if(!keepStatus)report('');
  }

  async function submitStart(call,held){
    const key=scope();
    pending.set(key,held);controls();
    try{
      const result=await call('cloud.import.start',held.args);
      if(result?.state&&result.state!=='UNKNOWN'&&pending.get(key)===held)pending.delete(key);
      if(result?.state==='SUCCEEDED'){
        knownSucceeded.add(result.operationId||held.args.key);
        const conflictNote=result.conflicts?.length?`，${result.conflicts.length} 个冲突已另存`:'';
        const message=`${held.args.mode==='merge'?'已并入':'已导入'}数据集 ${held.args.dataset}${conflictNote}。`;
        report(message);toast(message);
        picked=null;$('#local-import-form').hidden=true;
        onImported?.(getMachine(),held.args.dataset,result);
        await loadAll(call,{keepStatus:true});
      }else{
        report(stateLabels[result?.state]||'状态未知，请按原编号查询。');
        if(result?.state==='PENDING'||result?.state==='RUNNING'){
          toast('已开始后台复制，可查看进度');
          picked=null;$('#local-import-form').hidden=true;
        }
        await refreshTasks(call,{notifyNew:false});
      }
    }catch(error){
      if(pending.get(key)===held){
        // Keep the original key for uncertain network failures; clear for definite 4xx validation rejections.
        if(error.status>=400&&error.status<500){pending.delete(key);}
        else{
          try{
            const status=await call('cloud.import.status',{machine:getMachine(),operationId:held.args.key});
            if(status?.state&&status.state!=='UNKNOWN'){pending.delete(key);report(stateLabels[status.state]||status.state);await refreshTasks(call,{notifyNew:true});return;}
          }catch{}
        }
      }
      throw error;
    }
  }

  section.addEventListener('change',event=>{
    if(event.target.name==='local-import-mode')syncMode();
    if(event.target.name==='dataset-machine')reset(false);
  });

  section.addEventListener('submit',event=>{
    if(event.target.id!=='local-import-form')return;
    event.preventDefault();
    void run(async call=>{
      if(pending.has(scope())){await submitStart(call,pending.get(scope()));return;}
      if(!picked)throw Error('请先选择要导入的文件夹。');
      const mode=$('[name=local-import-mode]').value;
      const dataset=(mode==='merge'?$('[name=local-import-existing]').value:$('[name=local-import-dataset]').value).trim();
      if(!dataset)throw Error(mode==='merge'?'请选择要并入的已有数据集。':'请填写数据集名称。');
      const args={
        machine:getMachine(),area:'dataset',dataset,mode,key:crypto.randomUUID(),
        sourceKind:picked.sourceKind,
        ...(picked.sourceKind==='inbox'?{sourceName:picked.sourceName}:{usbMount:picked.usbMount,sourcePath:picked.sourcePath||''}),
      };
      await submitStart(call,{args:Object.freeze(args)});
    });
  });

  section.addEventListener('click',event=>{
    const b=event.target.closest('button');if(!b||b.disabled||!b.closest('[data-local-import]'))return;
    if(b.id==='local-import-refresh')return void run(loadAll);
    if(b.id==='local-import-clear'){picked=null;$('#local-import-form').hidden=true;return;}
    if(b.dataset.pickInbox)return chooseSource({sourceKind:'inbox',sourceName:b.dataset.pickInbox,defaultName:b.dataset.pickInbox,possiblyCopying:b.dataset.copying==='true'});
    if(b.dataset.pickUsbRoot)return chooseSource({sourceKind:'usb',usbMount:b.dataset.pickUsbRoot,mountName:b.dataset.usbName,sourcePath:'',defaultName:b.dataset.usbName,possiblyCopying:false});
    if(b.dataset.usbBrowse)return void run(async call=>{renderUsbBrowser(await call('cloud.import.usb.list',{machine:getMachine(),usbMount:b.dataset.usbBrowse,path:''}));});
    if(b.dataset.usbEnter)return void run(async call=>{if(!usbBrowse)return;renderUsbBrowser(await call('cloud.import.usb.list',{machine:getMachine(),usbMount:usbBrowse.mountId,path:b.dataset.usbEnter}));});
    if(b.id==='local-usb-up')return void run(async call=>{if(!usbBrowse)return;const up=usbBrowse.path.includes('/')?usbBrowse.path.slice(0,usbBrowse.path.lastIndexOf('/')):'';renderUsbBrowser(await call('cloud.import.usb.list',{machine:getMachine(),usbMount:usbBrowse.mountId,path:up}));});
    if(b.id==='local-usb-close'){usbBrowse=null;$('[data-local-usb-browser]').hidden=true;return;}
    if(b.id==='local-usb-pick-current'){if(!usbBrowse)return;const leaf=usbBrowse.path?usbBrowse.path.split('/').pop():usbBrowse.name;return chooseSource({sourceKind:'usb',usbMount:usbBrowse.mountId,mountName:usbBrowse.name,sourcePath:usbBrowse.path,defaultName:leaf,possiblyCopying:false});}
    if(b.dataset.pickUsbDir){if(!usbBrowse)return;return chooseSource({sourceKind:'usb',usbMount:usbBrowse.mountId,mountName:usbBrowse.name,sourcePath:b.dataset.pickUsbDir,defaultName:b.dataset.usbDirName,possiblyCopying:false});}
    if(b.id==='local-import-check')return void run(async call=>{const held=pending.get(scope());if(!held)return;const res=await call('cloud.import.status',{machine:getMachine(),operationId:held.args.key});if(res?.state&&res.state!=='UNKNOWN')pending.delete(scope());report(res?.message||stateLabels[res?.state]||'未知，请按原编号查询。');await refreshTasks(call,{notifyNew:true});});
    if(b.id==='local-import-retry')return void run(async call=>{const held=pending.get(scope());if(!held)return;await submitStart(call,held);});
    if(b.dataset.localResume)return void run(async call=>{await call('cloud.import.resume',{machine:getMachine(),operationId:b.dataset.localResume});report('已请求继续导入。');await refreshTasks(call,{notifyNew:true});});
    if(b.dataset.localCancel)return void run(async call=>{await call('cloud.import.cancel',{machine:getMachine(),operationId:b.dataset.localCancel});report('已请求取消；已复制的文件保留，可随时继续或清理记录。');await refreshTasks(call,{notifyNew:false});});
    if(b.dataset.localDiscard)return void run(async call=>{await call('cloud.import.discard',{machine:getMachine(),operationId:b.dataset.localDiscard});report('已清理导入记录。');await refreshTasks(call,{notifyNew:false});});
  });

  return {
    open(){
      const label=$('[data-local-import-machine]');if(label)label.textContent=String(getMachine()||'').replace(/^amax-/,'');
      populateExisting();
      void run(loadAll);
    },
    reset,
    controls,
  };
}
