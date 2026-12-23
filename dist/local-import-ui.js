import {maintenanceFor,restoreMaintenanceControls,disableMaintenanceControls} from './maintenance-state.js';
import {copyHelp} from './copy-help-ui.js';
import {storageBytes} from './storage-usage.js';
import {duration} from './dataset-upload-ui.js';
import {patch} from './patch-ui.js';
import {arm} from './flow-ui.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const when=value=>{if(!value)return '时间未知';const date=new Date(typeof value==='number'?value*1000:value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN'):'时间未知';};
const sizeText=row=>!Number.isFinite(row?.size)?'未知':(row.complete===false?'至少 ':'')+storageBytes(row.size);
const stateLabels={PENDING:'准备中',QUEUED:'准备中',RUNNING:'进行中',TAGGING:'记账中',CANCELING:'正在取消',PAUSED:'已暂停',SUCCEEDED:'已完成',READY:'已完成',FAILED:'失败',CANCELED:'已取消',UNKNOWN:'待核对'};
const activeStates=['PENDING','QUEUED','RUNNING','TAGGING','CANCELING'];
const success=row=>['SUCCEEDED','READY'].includes(row.state);
const eject='确认盘上所有任务完成后，在机房系统安全弹出再拔盘。';
const kindLabel=row=>`${row.sourceKind==='usb'?'硬盘':'入口'}${row.mode==='merge'?'并入':'新建'}`;

export function localImportRows(rows=[],estimates=new Map()){
  const local=rows.filter(r=>r.sourceKind==='inbox'||r.sourceKind==='usb');
  if(!local.length)return '<li class="dr-local-empty">暂无机房导入记录。</li>';
  return local.map(row=>{
    const stopped=['PAUSED','FAILED','CANCELED','SUCCEEDED','READY'].includes(row.state);
    const active=activeStates.includes(row.state);
    const progress=row.sourceKind==='usb'&&Number.isFinite(row.totalBytes)&&row.totalBytes>0&&Number.isFinite(row.bytes)
      ?`<progress max="${row.totalBytes}" value="${Math.min(row.bytes,row.totalBytes)}"></progress>`:'';
    const counts=[];
    const usb=row.sourceKind==='usb';
    const hint=success(row)?'/datasets/'+row.dataset+' · 团队可用'+(usb?'。'+eject:'')
      :usb&&active?'正在逐文件复制并核对大小，请勿拔盘。'
      :usb&&row.canResume?'请接回原盘，确认文件未改动后点「继续」。':'';
    if(Number.isFinite(row.bytes))counts.push(storageBytes(row.bytes)+(Number.isFinite(row.totalBytes)?' / '+storageBytes(row.totalBytes):''));
    if(Number.isFinite(row.filesTotal))counts.push(`${row.filesDone??'未知'} / ${row.filesTotal} 个文件`);
    if(active&&estimates.has(row.operationId))counts.push(estimates.get(row.operationId));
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
        ${hint?`<p class="dr-local-meta">${esc(hint)}</p>`:''}
        ${row.error?`<p class="form-error">${esc(row.error)}</p>`:''}
        ${conflicts}
      </div>
      <div class="dr-local-actions">
        ${row.canResume?`<button type="button" class="jr-btn ghost" data-local-resume="${esc(row.operationId)}">继续</button>`:''}
        ${['PENDING','QUEUED','RUNNING','PAUSED'].includes(row.state)?`<button type="button" class="jr-btn ghost" data-local-cancel="${esc(row.operationId)}">取消</button>`:''}
        ${stopped?`<button type="button" class="jr-btn ghost" data-local-discard="${esc(row.operationId)}">清理记录</button>`:''}
      </div>
    </li>`;
  }).join('');
}

export function localImportHTML(){
  return `<div class="dr-local-import" data-local-import>
    <div class="dr-local-top">
      <p class="dr-local-intro">插盘到这台服务器，等桌面识别后刷新。${copyHelp('机房硬盘导入','可用移动硬盘或 U 盘。插在服务器上，在桌面文件管理器中打开盘符，再刷新来源。只读复制并逐文件核对大小。也可把整个目录拷到桌面「数据集入口」。找不到快捷方式就复制入口路径，在这台服务器的文件管理器里按 Ctrl+L 粘贴打开。若没有权限，请管理员核对桌面账号。拷完再导入，同盘移入。两种方式都能新建或并入团队数据集。','/guide/data')}</p>
      <button type="button" class="jr-btn ghost" id="local-import-refresh">刷新来源</button>
    </div>
    <p class="dr-status" id="local-import-status" role="status"></p>
    <section class="dr-local-block" aria-labelledby="local-inbox-title">
      <div class="dr-local-block-head"><h3 id="local-inbox-title">数据集入口 · 拷完后移入</h3><span class="mono dr-local-path" data-local-inbox-path></span>
        <button type="button" class="jr-btn ghost" data-copy-inbox hidden>复制入口路径</button></div>
      <div data-local-inbox-list><p class="storage-empty">点击「刷新来源」读取入口目录。</p></div>
    </section>
    <section class="dr-local-block" aria-labelledby="local-usb-title">
      <div class="dr-local-block-head"><h3 id="local-usb-title">移动硬盘 / U 盘</h3><span class="dr-local-path">只读复制 · 先选目录</span></div>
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
      <p class="jr-hint" data-local-target></p>
      <p class="jr-hint" data-local-merge-hint hidden>同路径同大小跳过（入口文件入 7 天回收站），不同大小另存为 .conflict-1，不覆盖已有文件，不改原上传人。</p>
      <div class="dr-local-actions"><button type="submit" class="jr-btn primary">确认导入</button><button type="button" class="jr-btn ghost" id="local-import-clear">重选来源</button></div>
    </form>
    <aside id="local-import-pending" class="dr-local-pending" hidden>
      <p>导入结果未知，请按原编号查询，不要重复新建。</p>
      <details><summary>操作编号</summary><code id="local-import-pending-key"></code></details>
      <div class="dr-local-actions"><button type="button" class="jr-btn ghost" id="local-import-check">查询状态</button><button type="button" class="jr-btn primary" id="local-import-retry">用同一请求重试</button></div>
    </aside>
    <section class="dr-local-block" aria-labelledby="local-tasks-title">
      <div class="dr-local-block-head"><h3 id="local-tasks-title">机房导入记录</h3></div>
      <ul id="local-import-list" class="dr-local-tasks"><li class="dr-local-empty">暂无机房导入记录。</li></ul>
    </section>
  </div>`;
}

export function localImportUI(store,section,{getMachine,getDatasets,onImported,toast}){
  let epoch=0,busy=false,timer=null,picked=null,usbBrowse=null;
  const pending=new Map(),watching=new Map(),samples=new Map(),estimates=new Map();
  let restored='',polling=false,version=0;
  const $=s=>section.querySelector(s);
  const scope=()=>JSON.stringify([store.principal?.userId,store.authGeneration,getMachine()]);
  const context=()=>JSON.stringify([store.principal?.userId,store.authGeneration,getMachine(),epoch]);
  const report=text=>{const el=$('#local-import-status');if(el)el.textContent=text;};
  const transferRate=value=>storageBytes(value)+'/秒';

  function syncMode(){
    const mode=$('[name=local-import-mode]')?.value||'new',merging=mode==='merge';
    const newField=$('[data-local-new-field]'),mergeField=$('[data-local-merge-field]'),hint=$('[data-local-merge-hint]');
    if(newField)newField.hidden=merging;
    if(mergeField)mergeField.hidden=!merging;
    if(hint)hint.hidden=!merging;
    const input=$('[name=local-import-dataset]');if(input)input.required=!merging;
    const select=$('[name=local-import-existing]');if(select)select.required=merging;
    const target=$('[data-local-target]');
    if(target&&picked){
      const action=picked.sourceKind==='usb'?'后台复制核对，完成前请勿拔盘':'移出入口，原目录不保留';
      target.textContent=action+' · 团队共用 /datasets/'+((merging?select.value:input.value).trim()||'数据集名');
    }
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
    epoch++;busy=false;picked=null;usbBrowse=null;report('');
    if(forgetPending){
      clearTimeout(timer);timer=null;version++;restored='';
      pending.clear();watching.clear();samples.clear();estimates.clear();
    }
    const form=$('#local-import-form');if(form)form.hidden=true;
    const browser=$('[data-local-usb-browser]');if(browser)browser.hidden=true;
    $('[data-local-inbox-path]').textContent='';$('[data-copy-inbox]').hidden=true;
    const inbox=$('[data-local-inbox-list]');if(inbox)inbox.innerHTML='<p class="storage-empty">点击「刷新来源」读取入口目录。</p>';
    const usb=$('[data-local-usb-list]');if(usb)usb.innerHTML='<p class="storage-empty">点击「刷新来源」读取已挂载 U 盘。</p>';
    const list=$('#local-import-list');if(list)list.innerHTML='<li class="dr-local-empty">暂无机房导入记录。</li>';
  }

  async function run(fn){
    if(busy||!store.production||!store.principal||!getMachine())return;
    const owner=store.data?.users?.find(row=>row.id===store.principal.userId);
    if(owner?.enabled===false){report('账号已停用，请重新登录或联系管理员。');return;}
    epoch++;busy=true;controls();
    const expected=context();
    const check=()=>{if(expected!==context())throw Error('账号或服务器已改变。');};
    const call=async(op,args={})=>{check();const result=await store.call(op,args);check();return result;};
    try{await fn(call,check);}
    catch(error){if(expected===context()){report(error.message);toast(error.message);}}
    finally{if(expected===context()){busy=false;controls();}}
  }

  function renderSources(result){
    const inbox=result?.inbox||{},usb=Array.isArray(result?.usb)?result.usb:[];
    if(usbBrowse&&!usb.some(drive=>drive.mountId===usbBrowse.mountId)){
      usbBrowse=null;$('[data-local-usb-browser]').hidden=true;
    }
    if(picked?.sourceKind==='usb'&&!usb.some(drive=>drive.mountId===picked.usbMount)){
      picked=null;$('#local-import-form').hidden=true;
    }
    const pathEl=$('[data-local-inbox-path]');if(pathEl)pathEl.textContent=inbox.path||'';
    $('[data-copy-inbox]').hidden=!inbox.available||!inbox.path;
    const inboxBox=$('[data-local-inbox-list]');
    if(!inbox.available){
      patch(inboxBox,`<p class="dr-local-unavailable" data-local-inbox-reason>${esc(inbox.reason||'本节点暂不提供数据集入口。')}</p>`);
    }else if(!inbox.items?.length){
      patch(inboxBox,'<p class="storage-empty">入口里暂无文件夹。把数据集目录放进桌面「数据集入口」后点刷新。</p>');
    }else{
      patch(inboxBox,`<ul class="dr-local-sources">${inbox.items.map(item=>`<li class="dr-local-source" data-inbox-item="${esc(item.name)}">
        <div class="dr-local-source-main">
          <div class="dr-local-source-title"><strong class="mono">${esc(item.name)}</strong>${item.possiblyCopying?'<span class="dr-local-warn">可能还在拷贝</span>':''}</div>
          <p class="dr-local-meta">${esc(sizeText(item))} · 修改于 ${esc(when(item.modifiedAt))}</p>
        </div>
        <div class="dr-local-actions"><button type="button" class="jr-btn ghost" data-pick-inbox="${esc(item.name)}" data-copying="${item.possiblyCopying?'true':'false'}">导入</button></div>
      </li>`).join('')}</ul>${inbox.complete===false?'<p class="storage-empty">部分目录暂时读不到，列表可能不全。</p>':''}`);
    }
    const usbBox=$('[data-local-usb-list]');
    if(!usb.length){
      patch(usbBox,'<p class="storage-empty">没找到盘。请在服务器桌面打开硬盘，再点「刷新来源」。</p>');
    }else{
      patch(usbBox,`<ul class="dr-local-sources">${usb.map(drive=>`<li class="dr-local-source" data-usb-drive="${esc(drive.mountId)}">
        <div class="dr-local-source-main">
          <div class="dr-local-source-title"><strong class="mono">${esc(drive.name)}</strong></div>
          <p class="dr-local-meta">${Number.isFinite(drive.usedBytes)&&Number.isFinite(drive.totalBytes)?`已用 ${storageBytes(drive.usedBytes)} / ${storageBytes(drive.totalBytes)}`:'只读 U 盘'}</p>
        </div>
        <div class="dr-local-actions"><button type="button" class="jr-btn ghost" data-usb-browse="${esc(drive.mountId)}" data-usb-name="${esc(drive.name)}">浏览目录</button><button type="button" class="jr-btn ghost" data-pick-usb-root="${esc(drive.mountId)}" data-usb-name="${esc(drive.name)}">导入整盘</button></div>
      </li>`).join('')}</ul>`);
    }
  }

  function renderUsbBrowser(listing){
    const box=$('[data-local-usb-browser]'),before=usbBrowse;usbBrowse=listing;if(!box)return;
    arm({user:true,dir:before?.mountId===listing.mountId&&!box.hidden?Math.sign((listing.path||'').length-(before.path||'').length):0});
    box.hidden=false;
    $('[data-local-usb-current]').textContent=listing.name+(listing.path?' / '+listing.path:'');
    $('#local-usb-up').hidden=!listing.path;
    const entries=Array.isArray(listing.entries)?listing.entries:[];
    patch($('[data-local-usb-entries]'),entries.length
      ?`<ul class="dr-local-usb-list">${entries.map(entry=>entry.type==='directory'
        ?`<li class="dr-local-usb-row" data-path="${esc(entry.path)}"><span class="mono">${esc(entry.name)}/</span><div class="dr-local-actions"><button type="button" class="jr-btn ghost" data-usb-enter="${esc(entry.path)}">打开</button><button type="button" class="jr-btn ghost" data-pick-usb-dir="${esc(entry.path)}" data-usb-dir-name="${esc(entry.name)}">选择</button></div></li>`
        :`<li class="dr-local-usb-row is-file"><span class="mono">${esc(entry.name)}</span><span class="dr-local-meta">${storageBytes(entry.size)}</span></li>`).join('')}</ul>`
      :'<p class="storage-empty">空目录。</p>');
  }

  function chooseSource(source){
    picked=source;
    populateExisting();
    const form=$('#local-import-form');form.hidden=false;
    $('[data-local-selected-summary]').textContent=source.sourceKind==='inbox'
      ?`已选来源：数据集入口 / ${source.sourceName}`
      :`已选来源：移动硬盘 / ${source.mountName}${source.sourcePath?' / '+source.sourcePath:''}`;
    $('[data-local-copying-warn]').hidden=!source.possiblyCopying;
    $('[name=local-import-mode]').value='new';
    $('[name=local-import-dataset]').value=source.defaultName||'';
    syncMode();controls();
    form.scrollIntoView({block:'nearest'});
    $('[name=local-import-dataset]').focus({preventScroll:true});
  }

  // Only IDs are needed to pick up a running copy after a refresh. A machine
  // change does not stop it. An account change invalidates outstanding reads.
  function save(){
    if(!restored)return;
    try{
      if(watching.size)sessionStorage.setItem(restored,JSON.stringify([...watching]));
      else sessionStorage.removeItem(restored);
    }catch{}
  }

  function restore(){
    if(restored||!store.production||!store.principal||!getMachine())return;
    restored='local-import-watch:'+store.principal.userId;
    const allowed=new Set([...$('[name=dataset-machine]').options].map(o=>o.value));
    try{
      for(const [id,machine] of JSON.parse(sessionStorage.getItem(restored)||'[]')){
        if(allowed.has(machine))watching.set(id,machine);
      }
    }catch{}
    schedule(0);
  }

  function schedule(delay=2000){
    clearTimeout(timer);
    if(watching.size&&!document.hidden&&!polling)timer=setTimeout(poll,delay);
  }
  document.addEventListener('visibilitychange',()=>schedule(0));

  function observe(machine,row,started=false){
    const id=row?.operationId;
    if(!id||!['usb','inbox'].includes(row.sourceKind))return;
    if(activeStates.includes(row.state)){
      watching.set(id,machine);
      const sample=samples.get(id),now=performance.now();
      if(row.state==='RUNNING'&&Number.isFinite(row.bytes)){
        if(!sample||row.bytes<sample.bytes)samples.set(id,{bytes:row.bytes,time:now});
        else if(row.bytes>sample.bytes&&Number.isFinite(row.totalBytes)&&row.bytes<row.totalBytes){
          const speed=(row.bytes-sample.bytes)*1000/(now-sample.time);
          estimates.set(id,transferRate(speed)+' · 还需约 '+duration((row.totalBytes-row.bytes)/speed));
        }
      }
      return;
    }
    if(!success(row)&&!['PAUSED','CANCELED','FAILED'].includes(row.state))return;
    if(!watching.delete(id)&&!started)return;
    samples.delete(id);estimates.delete(id);
    const conflict=row.conflicts?.length?`，${row.conflicts.length} 个冲突已另存`:'';
    const message=success(row)
      ?`${row.mode==='merge'?'已并入':'已导入'}数据集 ${row.dataset}${conflict}。${row.sourceKind==='usb'?eject:''}`
      :`${row.dataset} ${stateLabels[row.state]}。请查看机房导入记录。`;
    if(machine===getMachine())report(message);
    toast(machine+' · '+message);
    if(success(row))onImported?.(machine,row.dataset,row);
  }

  function receive(machine,rows){
    if(!Array.isArray(rows))throw Error('导入记录未知，请刷新重试。');
    const here=machine===getMachine(),held=here&&pending.get(scope());
    for(const row of rows){
      const found=held&&row.operationId===held.args.key&&row.state&&row.state!=='UNKNOWN';
      if(found){pending.delete(scope());picked=null;$('#local-import-form').hidden=true;}
      observe(machine,row,found);
    }
    for(const [id,target] of watching){
      if(machine===target&&!rows.some(row=>row.operationId===id)){
        // A removed record isn't evidence of success. Stop polling this ID.
        watching.delete(id);samples.delete(id);estimates.delete(id);
        if(here)report('导入记录暂时找不到，请刷新核对状态，确认完成前勿拔盘。');
      }
    }
    if(here){
      patch($('#local-import-list'),localImportRows(rows,estimates));
      controls();
    }
    save();schedule();
  }

  async function poll(){
    if(document.hidden||polling)return;
    if(busy){schedule();return;}
    const generation=version,requestTurn=epoch;
    polling=true;
    let retry=false;
    try{
      for(const machine of new Set(watching.values())){
        try{
          const result=await store.call('cloud.import.list',{machine});
          if(generation!==version||requestTurn!==epoch||busy)return;
          receive(machine,result?.imports);
        }catch(error){
          if(generation!==version)return;
          retry=true;
          if([401,403].includes(error.status)){
            for(const [id,m] of watching)if(m===machine)watching.delete(id);
            save();
          }
          if(machine===getMachine())report('暂时读不到复制进度，请勿拔盘。稍后刷新查看。');
        }
      }
    }finally{polling=false;schedule(retry?6000:2000);}
  }

  async function refreshTasks(call){
    const machine=getMachine(),result=await call('cloud.import.list',{machine});
    receive(machine,result?.imports);
  }

  async function loadAll(call,{keepStatus=false}={}){
    const loading='正在读取服务器上的硬盘和入口…';
    if(!keepStatus)report(loading);
    const requested=context();
    const [sources,records]=await Promise.allSettled([
      call('cloud.import.sources',{machine:getMachine()}),refreshTasks(call),
    ]);
    if(requested!==context())return;
    if(sources.status==='rejected')throw sources.reason;
    renderSources(sources.value);
    if(records.status==='rejected')throw records.reason;
    if($('#local-import-status').textContent===loading)report('');
  }

  async function submitStart(call,held){
    const key=scope(),{args}=held,expected=context();
    pending.set(key,held);controls();
    let result;
    try{result=await call('cloud.import.start',args);}
    catch(error){
      if(expected!==context())throw error;
      if(error.status>=400&&error.status<500){pending.delete(key);throw error;}
      result=await call('cloud.import.status',{machine:args.machine,operationId:args.key});
    }
    if(!result?.state||result.state==='UNKNOWN'){
      report('导入状态未知，请按原编号查询。');return;
    }
    pending.delete(key);
    picked=null;$('#local-import-form').hidden=true;
    if(activeStates.includes(result.state)){
      const message=args.sourceKind==='usb'?'已开始后台复制。可关闭弹窗，请勿拔盘。':'正在导入，请查看下方记录。';
      report(message);toast(message);
    }
    observe(args.machine,{...args,operationId:args.key,...result},true);save();schedule();
    if(success(result))await loadAll(call,{keepStatus:true});
    else await refreshTasks(call);
    if(expected===context())$('#local-import-list').scrollIntoView({block:'nearest'});
  }

  section.addEventListener('input',event=>{if(event.target.closest('#local-import-form'))syncMode();});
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
    if(b.hasAttribute('data-copy-inbox'))return void run(async (_call,check)=>{
      const path=$('[data-local-inbox-path]').textContent;
      if(!path||b.hidden)return;
      let copied=false;
      try{await navigator.clipboard.writeText(path);copied=true;}catch{}
      check();
      report(copied?'路径已复制。在这台服务器的文件管理器按 Ctrl+L 粘贴打开。':'请选中入口路径复制，在这台服务器的文件管理器中打开。');
    });
    if(b.id==='local-import-refresh')return void run(async call=>{
      usbBrowse=null;$('[data-local-usb-browser]').hidden=true;
      await loadAll(call);
    });
    if(b.id==='local-import-clear'){picked=null;$('#local-import-form').hidden=true;return;}
    if(b.dataset.pickInbox)return chooseSource({sourceKind:'inbox',sourceName:b.dataset.pickInbox,defaultName:b.dataset.pickInbox,possiblyCopying:b.dataset.copying==='true'});
    if(b.dataset.pickUsbRoot)return chooseSource({sourceKind:'usb',usbMount:b.dataset.pickUsbRoot,mountName:b.dataset.usbName,sourcePath:'',defaultName:b.dataset.usbName,possiblyCopying:false});
    if(b.dataset.usbBrowse)return void run(async call=>{renderUsbBrowser(await call('cloud.import.usb.list',{machine:getMachine(),usbMount:b.dataset.usbBrowse,path:''}));});
    if(b.dataset.usbEnter)return void run(async call=>{if(!usbBrowse)return;renderUsbBrowser(await call('cloud.import.usb.list',{machine:getMachine(),usbMount:usbBrowse.mountId,path:b.dataset.usbEnter}));});
    if(b.id==='local-usb-up')return void run(async call=>{if(!usbBrowse)return;const up=usbBrowse.path.includes('/')?usbBrowse.path.slice(0,usbBrowse.path.lastIndexOf('/')):'';renderUsbBrowser(await call('cloud.import.usb.list',{machine:getMachine(),usbMount:usbBrowse.mountId,path:up}));});
    if(b.id==='local-usb-close'){usbBrowse=null;$('[data-local-usb-browser]').hidden=true;return;}
    if(b.id==='local-usb-pick-current'){if(!usbBrowse)return;const leaf=usbBrowse.path?usbBrowse.path.split('/').pop():usbBrowse.name;return chooseSource({sourceKind:'usb',usbMount:usbBrowse.mountId,mountName:usbBrowse.name,sourcePath:usbBrowse.path,defaultName:leaf,possiblyCopying:false});}
    if(b.dataset.pickUsbDir){if(!usbBrowse)return;return chooseSource({sourceKind:'usb',usbMount:usbBrowse.mountId,mountName:usbBrowse.name,sourcePath:b.dataset.pickUsbDir,defaultName:b.dataset.usbDirName,possiblyCopying:false});}
    if(b.id==='local-import-check')return void run(async call=>{const held=pending.get(scope());if(!held)return;const res=await call('cloud.import.status',{machine:getMachine(),operationId:held.args.key});report(res?.message||stateLabels[res?.state]||'未知，请按原编号查询。');await refreshTasks(call);});
    if(b.id==='local-import-retry')return void run(async call=>{const held=pending.get(scope());if(!held)return;await submitStart(call,held);});
    if(b.dataset.localResume)return void run(async call=>{const operationId=b.dataset.localResume,machine=getMachine();
      watching.set(operationId,machine);save();schedule();
      const result=await call('cloud.import.resume',{machine,operationId});
      report('已请求继续导入。');observe(machine,result);save();await refreshTasks(call);});
    if(b.dataset.localCancel)return void run(async call=>{
      const machine=getMachine(),operationId=b.dataset.localCancel;
      const result=await call('cloud.import.cancel',{machine,operationId});
      observe(machine,result);save();
      if(result?.state==='CANCELED')report('已取消。已复制的文件保留，可继续或清理记录。');
      await refreshTasks(call);
    });
    if(b.dataset.localDiscard)return void run(async call=>{
      const result=await call('cloud.import.discard',{machine:getMachine(),operationId:b.dataset.localDiscard});
      report(result?.discarded?'已清理导入记录。':'清理结果未知，请刷新核对。');await refreshTasks(call);
    });
  });

  return {
    open(){
      const label=$('[data-local-import-machine]');if(label){label.textContent=String(getMachine()||'').replace(/^amax-/,'');label.title=getMachine();}
      populateExisting();
      void run(loadAll);
    },
    reset,
    restore,
    controls,
  };
}
