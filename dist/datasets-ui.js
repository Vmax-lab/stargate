import {storageLimitUI} from './storage-limit-ui.js';
import {datasetUploadUI,uploadFields} from './dataset-upload-ui.js';
import {downloadBrowserPath,filePath} from './file-transfer-ui.js';
import {createTrashUI} from './trash-ui.js';
import {cloudImportHTML,cloudImportUI} from './cloud-import-ui.js';
import {localImportHTML,localImportUI} from './local-import-ui.js';
import {transferBytes} from './data-route.js';
import {diskLabel,diskMediaLabel} from './disk-media.js';
import {copyHelp} from './copy-help-ui.js';
import {openSheet,closeSheet,confirmSheet} from './sheet-ui.js';
import {usableMachines,ownServers} from './workbench-ui.js';
import {patch} from './patch-ui.js';
import {arm,leaving,bring} from './flow-ui.js';
import {skyBand,skyMark,skySpan,placeSky} from './sky-ui.js';
import {turner} from './turn-ui.js';
import {reducedMotion} from './motion-ui.js';
import {storageBytes as bytes,statisticsTime,usageText,projectUsage,usagePartsText,projectOwnerLabel,itemBytes,ownerUsage} from './storage-usage.js';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const short=id=>String(id||'').replace(/^amax-/,'');
const when=value=>{if(!value)return '时间未知';const date=new Date(typeof value==='number'?value*1000:value);return Number.isFinite(date.getTime())?date.toLocaleDateString('zh-CN'):'时间未知';};
export const directoryBytes=row=>!Number.isFinite(row?.size)?'未知':(row.complete===false?'至少 ':'')+bytes(row.size);
export function datasetRows(rows){return rows.map(row=>`<div class="dr-row dr-ds" data-dataset-row="${esc(row.dataset)}"><div class="dr-main"><div class="dr-t mono">${esc(row.name||row.dataset)}</div><div class="dr-s">${esc(row.ownerName||row.uploadedBy||'上传人未知')} 上传 · ${esc(when(row.modifiedAt))}</div></div><div class="dr-size" data-directory-size>${directoryBytes(row)}</div><div class="dr-s dr-hide-m mono">/datasets/${esc(row.dataset)}</div><div class="dr-acts"><button type="button" class="jr-link" data-dataset-open="${esc(row.dataset)}" aria-expanded="false">浏览</button><button type="button" class="jr-link" data-dataset-download="${esc(row.dataset)}">下载</button><button type="button" class="jr-link danger" data-dataset-delete="${esc(row.dataset)}">删除</button></div></div>`).join('');}
// "4.9 TiB" with the number apart from its unit.
const amount=text=>{const [number,unit]=String(text).split(' ');return unit?`<b>${number}</b> <small>${unit}</small>`:`<b>${number}</b>`;};
// One disk of a server: its free space as a number, under the stretch of the limb that shows how full it is. Unknown
// capacity stays unknown.
export function diskState(row){
  if(![row?.usedBytes,row?.availableBytes,row?.totalBytes].every(Number.isFinite)||!(row.totalBytes>0))return {share:null};
  return {share:Math.min(1,Math.max(0,row.usedBytes/row.totalBytes)),low:row.availableBytes<64*1024**3};
}
export function gaugeDiskHTML(label,row,{loading=false}={}){
  const role=`<span class="dr-role">${label.replace(/^(工作区|数据集)( · .*)$/,'$1<span class="dr-md">$2</span>')}</span>`,{share,low}=diskState(row);
  if(loading)return `<div class="dr-disk wait"><span class="dr-skbar"></span><span class="sr-only">读取中</span>${role}</div>`;
  if(share===null)return `<div class="dr-disk unk"><span class="dr-unk">未知</span>${role}</div>`;
  return `<div class="dr-disk${low?' warn':''}" title="已用 ${Math.round(share*100)}%"><span class="num"><span class="dr-k">可用</span> ${amount(bytes(row.availableBytes))}</span>${low?'<span class="storage-warning">空间不足</span>':''}${role}</div>`;
}
// Where one disk's used space goes, from the node's per-project accounting.
// The groups add up to the disk's used bytes; filesystem overhead may be a
// small negative and is shown as reported.
const GROUPS=[['project','项目'],['images','镜像与容器引擎'],['dataset','数据集'],['inbox','数据集入口'],['platform','平台运行数据'],['external','外部目录'],['unassignedOutputs','未归属输出'],['untracked','未登记'],['filesystem','文件系统开销']];
export function diskGroups(disk){
  return GROUPS.map(([kind,label])=>{
    const rows=new Map();let size=0;
    for(const item of disk.items.filter(row=>row?.kind===kind)){
      const value=itemBytes(item),key=kind==='external'?item.path:kind==='project'||kind==='images'?item.ownerId:null;size+=value;
      if(key!=null){const row=rows.get(key)||{label:kind==='external'?item.path:item.ownerName||item.ownerId||'未知',size:0};row.size+=value;rows.set(key,row);}
    }
    return {kind,label,size,rows:[...rows.values()].sort((a,b)=>b.size-a.size)};
  }).filter(group=>group.size!==0||group.kind==='filesystem');
}
const MIX_HELP='按项目记账统计，各项相加等于已用。项目按创建人分组，含项目文件、任务输出和容器环境；镜像与容器引擎每人一份；数据集入口是机房导入暂存目录；外部目录是数据盘上不归平台管理的目录；未登记是还没有记账的文件；文件系统开销是日志和元数据。回收站里的内容仍计入原项目，清空后释放。';
export function diskMixHTML(disk){
  const measured=Number.isFinite(disk?.usedBytes)&&Number.isFinite(disk?.totalBytes)&&disk.totalBytes>0;
  const head=`<div class="dr-mix-head"><strong>空间构成</strong><span>${esc(diskLabel(disk||{}))}</span><span class="mono">${esc(disk?.mountPoint||'')}</span>${copyHelp('空间构成',MIX_HELP)}</div>
    <div class="dr-mix-free">${measured&&Number.isFinite(disk.availableBytes)?`<span class="num">${amount(bytes(disk.availableBytes))}</span><span class="dr-k">可用</span>`:'<span class="dr-unk">未知</span><span class="dr-k">可用</span>'}<span class="dr-mix-used">已用 ${bytes(measured?disk.usedBytes:null)} / ${bytes(measured?disk.totalBytes:null)}</span></div>`;
  if(disk?.accounting!=='quota'||!Array.isArray(disk.items)||!measured)return `<section class="dr-mix">${head}<div class="dr-mix-parts"><div class="dr-mix-bar is-unknown"></div><p class="dr-mix-note">${disk?.accounting==='unavailable'?'未开启项目记账，用量未知。':'用量未知，请稍后刷新。'}</p></div></section>`;
  const groups=diskGroups(disk),trash=Number.isFinite(disk.trashBytes)&&disk.trashBytes>0;
  return `<section class="dr-mix">${head}
    <div class="dr-mix-parts"><div class="dr-mix-bar" role="img" aria-label="${esc(groups.map(group=>group.label+' '+bytes(group.size)).join('，'))}">${groups.filter(group=>group.size>0).map(group=>`<i data-k="${group.kind}" data-fill="${Math.min(100,group.size/disk.totalBytes*100)}" title="${esc(group.label+' '+bytes(group.size))}"></i>`).join('')}</div>
    <ul class="dr-mix-legend">${groups.map(group=>`<li class="dr-mix-g" data-k="${group.kind}"><div class="dr-mix-line"><b></b><span>${group.label}</span><span class="num">${bytes(group.size)}</span></div>${group.rows.length?`<ul class="dr-mix-sub">${group.rows.map(row=>`<li><span${group.kind==='external'?` class="mono" title="${esc(row.label)}"`:''}>${esc(row.label)}</span><span class="num">${bytes(row.size)}</span></li>`).join('')}</ul>`:''}</li>`).join('')}<li class="dr-mix-g" data-k="free"><div class="dr-mix-line"><b></b><span>可用</span><span class="num">${bytes(disk.availableBytes)}</span></div></li></ul>${trash?`<p class="dr-mix-note">其中回收站 ${bytes(disk.trashBytes)}，7 天内可恢复。</p>`:''}</div></section>`;
}
// One composition per data disk of the server; no disk reading stays unknown.
export function storageMixHTML(projects){
  if(!projects||projects.error||!Array.isArray(projects.disks))return '<section class="dr-mix"><div class="dr-mix-head"><strong>空间构成</strong><span>未知，请刷新重试。</span></div></section>';
  return projects.disks.map(diskMixHTML).join('');
}
const bar=(part,largest)=>`<span class="jr-prog">${part.size>0?`<b data-fill="${part.size/largest*100}"></b>`:''}</span>`;
const sizeCell=(total,largest)=>`<div class="dr-hide-m">${Number.isFinite(total.size)?bar(total,largest):'<span class="dr-unknown-bar"></span>'}</div>`;
const largestOf=totals=>Math.max(1,...totals.map(total=>Number.isFinite(total.size)?total.size:0));
// A project's total is its files, its job outputs and its own container
// environment; the parts are listed under it.
export function projectStorageRows(rows,{admin=false}={}){
  rows=rows.map(row=>({row,usage:projectUsage(row)})).sort((a,b)=>(Number.isFinite(b.usage.total.size)?b.usage.total.size:-1)-(Number.isFinite(a.usage.total.size)?a.usage.total.size:-1));
  const largest=largestOf(rows.map(({usage})=>usage.total));
  return rows.map(({row,usage})=>`<div class="dr-row dr-ct" data-key="project-${esc(row.ownerId)}/${esc(row.project)}" data-project-row="${esc(row.project)}" data-owner-id="${esc(row.ownerId)}"><div class="dr-main"><div class="dr-t mono">${esc(row.displayName||row.name||row.project)}</div><div class="dr-s">${esc(projectOwnerLabel(row))}${row.shared?'':' 的项目'}</div><div class="dr-s" data-project-parts>${usagePartsText(usage)}</div></div>${row.enforced===true&&row.limitBytes>0&&Number.isFinite(row.size)?`<div class="storage-bar dr-hide-m" aria-label="项目文件用量"><i data-fill="${Math.min(100,Math.max(0,row.size/row.limitBytes*100))}"></i></div>`:sizeCell(usage.total,largest)}<div class="dr-s" data-project-total>${usageText(usage.total)}</div><div class="dr-acts dr-acts-on">${admin?`<button type="button" class="jr-link" data-storage-limit="${esc(row.project)}" data-owner-id="${esc(row.ownerId)}" data-desired-bytes="${esc(row.requestedLimitBytes??row.desiredLimitBytes??100_000_000_000)}">设上限</button>`:''}<button type="button" class="jr-link" data-storage-project="${esc(row.project)}" data-owner-id="${esc(row.ownerId)}">打开</button></div></div>`).join('');
}
export function ownerStorageRows(owners){
  if(!owners)return '<p class="storage-empty">未知：这台服务器还没有项目记账数据。</p>';
  if(!owners.length)return '<p class="storage-empty">还没有人占用空间。</p>';
  const largest=largestOf(owners.map(row=>row.total));
  return owners.map(row=>`<div class="dr-row dr-ow" data-owner-row="${esc(row.ownerId)}"><div class="dr-main"><div class="dr-t">${esc(row.ownerName||row.ownerId||'未知')}</div><div class="dr-s">${[['项目',row.projects],['镜像与容器引擎',row.images]].filter(([,part])=>part.size!==0||!part.complete).map(([name,part])=>name+' '+usageText(part)).join(' · ')||'没有占用'}</div></div>${sizeCell(row.total,largest)}<div class="dr-s" data-owner-total>${usageText(row.total)}</div></div>`).join('');
}
// Bar widths go through CSSOM: the portal CSP blocks inline style attributes.
const fills=root=>requestAnimationFrame(()=>{for(const bar of root.querySelectorAll('[data-fill]:not(path)'))if(bar.closest('.jr-prog'))bar.style.transform=`scaleX(${bar.dataset.fill/100})`;else bar.style.width=bar.dataset.fill+'%';});
// The cover slides off only after fills() has set the widths.
const reveal=node=>requestAnimationFrame(()=>requestAnimationFrame(()=>node.classList.add('on')));
const sheetHead=(eyebrow,title)=>`<div class="pr-sheet-head"><div><div class="page-eyebrow">${eyebrow}</div><div class="pr-sheet-title">${title}</div></div><button type="button" class="jr-x" data-sheet-close aria-label="关闭">✕</button></div>`;

const PARTIAL='<p class="storage-empty" data-key="partial">部分目录暂时读不到，列表可能不全。</p>';

export function datasetsUI(store,toast){
  const section=document.querySelector('#page-datasets');let identity='',machineIds='',turn=0,operationTurn=0,active=false,busy=false,selected='',path='.',cursor=null,cloud,localImport,trash,upload;
  const q=s=>section.querySelector(s),machine=()=>q('[name=dataset-machine]')?.value,scope=()=>({machine:machine(),area:'dataset',dataset:selected});
  const card=id=>[...section.querySelectorAll('[data-storage-machine]')].find(node=>node.dataset.storageMachine===id);
  const gauge=id=>[...section.querySelectorAll('[data-gauge]')].find(node=>node.dataset.gauge===id);
  const status=text=>{for(const place of section.querySelectorAll('[data-dataset-status],[data-upload-status]'))place.textContent=text;};
  const actions=[['dr-import-open','ghost','导入'],['dr-upload-open','primary','上传数据集']].map(([id,kind,label])=>{const button=document.createElement('button');button.type='button';button.id=id;button.className='jr-btn dr-action '+kind;button.textContent=label;button.hidden=true;return button;});
  document.querySelector('.heading-actions')?.prepend(...actions);
  for(const action of actions)action.addEventListener('click',event=>{const button=event.currentTarget;if(!q('[name=dataset-machine]'))return;
    if(button.id==='dr-upload-open'){const target=q('[data-upload-to]');target.textContent=short(machine());target.title=machine();upload.preview();openSheet(q('#dataset-upload'));}
    if(button.id==='dr-import-open')openSheet(q('#dr-import-sheet'));});
  const controls=()=>{for(const button of section.querySelectorAll('[data-dataset-open],[data-dataset-download],[data-dataset-delete],[data-storage-local-import],[data-storage-trash],[data-storage-project],#dataset-upload-form button[type=submit],[data-upload-local],[data-file-path],#dataset-file-up,#dataset-file-more'))button.disabled=busy||!store.principal||!machine();cloud?.controls();localImport?.controls();trash?.update();};
  function showMachine(){const id=machine();for(const node of section.querySelectorAll('[data-gauge]'))node.setAttribute('aria-pressed',String(node.dataset.gauge===id));for(const node of section.querySelectorAll('[data-storage-machine]'))node.hidden=node.dataset.storageMachine!==id;drawDisks();void horizon?.reveal(id);}
  // Every server of ours has its stretch of the limb and every disk a part of it (another team's stand in a line below): the light over it covers what is used. Dotted
  // is a disk that could not be read; one that is still being read has nothing on it yet.
  const disks=new Map();let horizon=null;
  // Every name stands under its own stretch, two disks side by side or one above the other; when even that is too narrow
  // the horizon is turned (turn-ui.js).
  function roomFor(wide,count){
    const view=section.querySelector('.dr-sky');let two=false,name=0;
    for(const node of view.querySelectorAll('[data-gauge]')){
      const both=!!node.querySelector('[data-volume=datasets]:not([hidden])')&&!!node.querySelector('.dr-disk:not(.unk,.wait)'),label=node.querySelector('.dr-nm');
      node.classList.toggle('two',both);two||=both;if(!label.classList.contains('long'))name=Math.max(name,label.textContent.length);
    }
    // Between two of them there is always a clear gap, whatever they are called.
    const least=wide<720?Math.max(116,name*7.2+16):Math.max(two?152:136,name*8.8+36);
    view.classList.toggle('stack',two&&Math.max(wide/count,least)<210);return {fit:count*least,full:count*least};
  }
  function drawDisks(){
    const arc=section.querySelector('.sky-arc');if(!arc)return;
    const gauges=[...section.querySelectorAll('.dr-gauges [data-gauge]')],room=1/gauges.length,edge=Math.min(.012,room*.08);
    patch(arc,gauges.map((node,index)=>{
      const id=node.dataset.gauge,rows=disks.get(id)||[],states=rows.map(diskState),note=states.some(({share})=>share===null)?'未知':states.some(({low})=>low)?'快满':'',from=index*room-.5+edge,wide=(room-2*edge)/(rows.length||1),now=node.getAttribute('aria-pressed')==='true'?' now':'';
      return `<div class="sky-place" data-key="${esc(id)}" data-from="${(from-edge).toFixed(5)}" data-to="${(from-edge+room).toFixed(5)}" data-note="${note}">`+skyMark('post',from,'from-'+id)+skyMark('post',from+room-2*edge,'to-'+id)+states.map(({share,low},part)=>{const start=from+part*wide+(part?.003:0);return (part?skyMark('post',start,'part-'+id):'')+(share===0?'':skySpan((share===null?'unknown':low?'low':'on')+now,start,start+(share??1)*(wide-(part?.003:0)),id+'-'+part));}).join('')+'</div>';
    }).join(''));placeSky(section.querySelector('.sky-view'));horizon.update();
  }
  async function run(action){if(busy)return;const token=operationTurn;busy=true;const slow=setTimeout(controls,180);try{await action(()=>token===operationTurn);}catch(error){if(token===operationTurn){status(error.message);toast(error.message);}}finally{clearTimeout(slow);if(token===operationTurn){busy=false;controls();}}}
  async function loadCard(id,refresh=false){
    const node=card(id),meter=gauge(id),token=turn;if(!node||node.dataset.loading==='true')return;node.dataset.loading='true';
    const current=()=>token===turn&&node.isConnected,find=s=>node.querySelector(s);
    find('[data-storage-refresh]').disabled=true;find('[data-storage-caption]').textContent=refresh?'更新中':'读取中…';
    try{
      if(refresh)await store.call('storage.refresh',{machine:id});
      let first=true;
      do{
        const snapshot=(await store.call('storage.snapshot',{machine:id})).machines[0];if(!current())return;
        {const result=snapshot.quota.error?{}:snapshot.quota;
          // Workspace and datasets on one filesystem share a single measured disk.
          const volume=kind=>result.volumes?.find(row=>row.kind===kind),shared=volume('shared'),datasets=meter.querySelector('[data-volume="datasets"]');
          patch(meter.querySelector('[data-volume="workspace"]'),gaugeDiskHTML(diskLabel(shared||volume('workspace')||{kind:'workspace'}),shared||volume('workspace')));
          datasets.hidden=!!shared;patch(datasets,shared?'':gaugeDiskHTML(diskLabel(volume('datasets')||{kind:'datasets'}),volume('datasets')));
          disks.set(id,shared?[shared]:[volume('workspace'),volume('datasets')]);drawDisks();
          find('[data-ds-where]').textContent=diskMediaLabel((shared||volume('datasets'))?.media)+' /datasets';
        }
        if(first||!snapshot.refreshing){
          {const place=find('[data-storage-projects]'),owners=find('[data-storage-owners]'),result=snapshot.projects;
            if(result.error){patch(place,'<p class="storage-empty">项目未知，请刷新重试。</p>');patch(owners,'<p class="storage-empty">按人汇总未知，请刷新重试。</p>');}
            else{
              patch(owners,ownerStorageRows(ownerUsage(result.disks)));fills(owners);
              patch(place,(projectStorageRows(result.projects||[],{admin:store.principal?.role==='admin'})||(result.complete===false?'<p class="storage-empty">项目未知，请刷新重试。</p>':'<p class="storage-empty">还没有项目。</p>'))+(result.complete===false?PARTIAL:''));fills(place);
            }
          }
          {const place=find('[data-storage-datasets]'),result=snapshot.datasets;
            if(result.error)patch(place,'<p class="storage-empty">数据集未知，请刷新重试。</p>');
            else{
              patch(place,(datasetRows(result.datasets||[])||(result.complete===false?'<p class="storage-empty">数据集未知，请刷新重试。</p>':'<p class="storage-empty">还没有数据集，上传文件即可新建。</p>'))+(result.complete===false?PARTIAL:''));markOpen();
            }
          }
          {const place=find('[data-storage-mix]');
            if(!place.childElementCount)place.classList.remove('on');patch(place,storageMixHTML(snapshot.projects));fills(place);reveal(place);
          }
          controls();
        }
        // Sizes come from the node's quota sample time, not from the portal's read time.
        const measuredAt=snapshot.projects?.checkedAt;
        node.dataset.checkedAt=measuredAt||'';
        find('[data-storage-caption]').textContent=snapshot.refreshing?'更新中':statisticsTime(measuredAt);
        if(!snapshot.refreshing)break;
        first=false;await new Promise(resolve=>setTimeout(resolve,1000));
      }while(current());
    }catch(error){if(current()){
      meter.querySelector('[data-volume="datasets"]').hidden=false;for(const kind of ['workspace','datasets'])patch(meter.querySelector(`[data-volume="${kind}"]`),gaugeDiskHTML(diskLabel({kind})));disks.set(id,[null]);drawDisks();find('[data-ds-where]').textContent='/datasets';
      for(const list of ['projects','datasets','owners'])patch(find(`[data-storage-${list}]`),'<p class="storage-empty">未知，请刷新重试。</p>');patch(find('[data-storage-mix]'),'');
      node.dataset.checkedAt='';find('[data-storage-caption]').textContent='统计时间未知';toast(error.message);
    }}finally{if(current()){node.dataset.loading='false';find('[data-storage-refresh]').disabled=false;controls();}}
  }
  function selectMachine(id){if(id!==machine()){q('[name=dataset-machine]').value=id;q('[name=dataset-machine]').dispatchEvent(new Event('change',{bubbles:true}));}showMachine();}
  function showDataset(dataset,meta={},id=machine()){
    const place=card(id)?.querySelector('[data-storage-datasets]');if(!place)return;
    const row=[...place.querySelectorAll('[data-dataset-row]')].find(node=>node.dataset.datasetRow===dataset);
    arm({user:true});if(row)row.querySelector('[data-directory-size]').textContent='未知';
    else{place.querySelector('.storage-empty')?.remove();place.insertAdjacentHTML('beforeend',datasetRows([{dataset,size:null,...meta}]));}
    controls();
  }
  // The files of a dataset open right under its row; pressing 浏览 again folds them away.
  function markOpen(){for(const button of section.querySelectorAll('[data-dataset-open]')){const open=!!selected&&button.dataset.datasetOpen===selected&&button.closest('[data-storage-machine]')?.dataset.storageMachine===machine();button.setAttribute('aria-expanded',String(open));button.textContent=open?'收起':'浏览';}}
  function closeBrowse(){const back=[...section.querySelectorAll('[data-dataset-open]')].find(button=>button.dataset.datasetOpen===selected),held=q('[data-dataset-files]').contains(document.activeElement);arm({user:true});selected='';q('[data-dataset-files]').hidden=true;markOpen();if(held)back?.focus({preventScroll:true});}
  async function browse(target='.',next=false){
    const token=operationTurn,list=q('[data-dataset-file-list]'),deeper=target.length-path.length,named=()=>{q('[data-dataset-current]').textContent=selected+(path==='.'?'':' / '+path);};
    const first=q('[data-dataset-files]').hidden;path=target;list.setAttribute('aria-busy','true');
    // The section opens with its files in it; only a slow answer shows it waiting.
    const show=()=>{arm({user:true});named();q('[data-dataset-files]').hidden=false;},slow=first?setTimeout(()=>{if(token===operationTurn&&selected){show();patch(list,'<p class="storage-empty">读取中…</p>');}},280):0;
    try{
      const page=await store.call('files.list',{...scope(),path,limit:1000,...(next&&cursor?{cursor}:{})});if(token!==operationTurn||!selected)return;
      clearTimeout(slow);cursor=page.hasMore?page.nextCursor:null;if(first)show();else{arm({user:true,dir:next?0:Math.sign(deeper)});named();}
      const html=(page.entries||[]).filter(row=>['file','directory'].includes(row.type)).map(row=>`<button type="button" class="pr-file dr-file" data-path="${esc(filePath(path,row.name))}" data-file-path="${esc(filePath(path,row.name))}" data-file-type="${row.type}"><span class="pr-file-name mono">${esc(row.name)}${row.type==='directory'?'/':''}</span><span class="pr-file-size">${row.type==='file'?transferBytes(row.size):'目录'}</span><span class="pr-file-get">${row.type==='file'?'下载':'打开'}</span></button>`).join('');
      if(next)list.insertAdjacentHTML('beforeend',html);else patch(list,html||'<p class="storage-empty">空目录。</p>');
      q('#dataset-file-up').hidden=path==='.';q('#dataset-file-more').hidden=!cursor;q('[name=upload-dataset]').value=selected;
    }catch(error){clearTimeout(slow);if(token===operationTurn&&first&&selected)show();if(token===operationTurn&&!next)patch(list,'<p class="storage-empty">文件列表未知，请重试。</p>');throw error;}
    finally{list.removeAttribute('aria-busy');}
  }
  function openDataset(dataset){
    if(selected===dataset&&!q('[data-dataset-files]').hidden){closeBrowse();return;}
    const files=q('[data-dataset-files]'),place=card(machine())?.querySelector('[data-storage-datasets]'),row=[...place?.querySelectorAll('[data-dataset-row]')||[]].find(node=>node.dataset.datasetRow===dataset);
    arm({user:true});if(!files.hidden)leaving(files);files.hidden=true;selected=dataset;path='.';if(row)row.after(files);else place?.append(files);markOpen();
    void run(async()=>{await browse();bring(files,{block:'nearest',behavior:reducedMotion()?'instant':'smooth'});});
  }
  function build(machines){
    upload?.reset();cloud?.reset();localImport?.reset();
    const own=ownServers(machines),lent=machines.slice(own.length),volumes=`<div data-volume="workspace">${gaugeDiskHTML(diskLabel({kind:'workspace'}),null,{loading:true})}</div><div data-volume="datasets">${gaugeDiskHTML(diskLabel({kind:'datasets'}),null,{loading:true})}</div>`;
    section.innerHTML=`<nav class="data-room-tabs" aria-label="数据内容"><a href="#datasets" aria-current="page">数据集</a><a href="#datasets/transfers">传输与导入</a></nav>${machines.length?'':'<section class="dr-none"><h2>还没有开通服务器</h2><p>请联系管理员审批额度后，再上传数据集。</p></section>'}${own.length?`<div class="sky-view dr-sky">${skyBand()}`:''}<div class="dr-gauges sky-names">${own.map((row,index)=>`<button type="button" class="dr-gauge" data-gauge="${esc(row.id)}" data-x="${((index+.5)/own.length-.5).toFixed(4)}" data-w="${(1/own.length).toFixed(4)}" aria-pressed="false"><div class="dr-nm${short(row.id).length>15?' long':''}" title="${esc(row.id)}">${esc(short(row.id))}</div>${volumes}</button>`).join('')}</div>${own.length?'</div>':''}
      ${lent.length?`<div class="dr-lent" role="group" aria-labelledby="dr-lent"><span id="dr-lent">其他团队（借用）</span>${lent.map(row=>`<button type="button" class="dr-loan" data-gauge="${esc(row.id)}" aria-pressed="false"><span class="dr-nm" title="${esc(row.id)}">${esc(short(row.id))}</span>${volumes}</button>`).join('')}</div>`:''}
      <div class="dr-cards">${machines.map(row=>`<article class="dr-machine" data-storage-machine="${esc(row.id)}" hidden>
        <div class="dr-mixes" data-storage-mix aria-label="空间构成"></div>
        <div class="dr-toolbar"><h2>数据集</h2><span class="dr-where">${esc(short(row.id))} · <span data-ds-where>/datasets</span></span><span class="dr-flex"></span><span class="dr-stat"><small class="dr-caption" data-storage-caption></small><button type="button" class="jr-link" data-storage-refresh>刷新</button></span><span class="dr-tools"><button type="button" class="jr-link" data-storage-local-import>机房硬盘导入</button><button type="button" class="jr-link" data-storage-trash>回收站</button></span></div>
        <div class="dr-rows" data-storage-datasets data-dataset-list></div>
        <div class="dr-split"><section><div class="dr-toolbar"><h2>项目容器</h2><span class="dr-where">/workspace · 按合计排序</span><span class="dr-flex"></span>${copyHelp('项目用量','合计是项目文件、它在这台服务器上的任务输出和它自己的容器环境之和，与项目设置和 gpuctl project quota 同一份统计。共用项目同时显示创建人。读不全的标至少，读不到的显示未知。删除可能影响正在运行的任务。')}</div>
        <div class="dr-rows" data-storage-projects></div></section>
        <section><div class="dr-toolbar"><h2>按人汇总</h2><span class="dr-flex"></span>${copyHelp('按人汇总','每人名下的项目（按创建人，含回收站里尚未清空的项目）加上本人的镜像与容器引擎，合计这台服务器所有数据盘。有盘未开启项目记账时标至少。')}</div>
        <div class="dr-rows" data-storage-owners></div></section></div>
      </article>`).join('')}</div>
      <div class="fold" data-fold="dataset-files" data-guest data-dataset-files hidden><section class="dr-browse"><div class="dr-toolbar"><h2 class="mono" data-dataset-current></h2><span class="dr-flex"></span><button type="button" class="jr-link" id="dataset-file-up" hidden>← 上一级</button></div><div class="dr-files" data-dataset-file-list></div><button type="button" class="jr-btn ghost" id="dataset-file-more" hidden>下一页</button></section></div>
      <p class="dr-status" data-dataset-status role="status"></p>
      <dialog class="pr-sheet" id="dataset-upload" aria-label="上传数据集"><div class="pr-sheet-in">${sheetHead('上传数据集','到 <span data-upload-to></span>')}
        <form id="dataset-upload-form"><label hidden>服务器<select name="dataset-machine">${machines.map(row=>`<option value="${esc(row.id)}">${esc(row.id)}</option>`).join('')}</select></label>
          ${uploadFields()}</form></div></dialog>
      <dialog class="pr-sheet dr-wide" id="dr-import-sheet" aria-label="导入"><div class="pr-sheet-in">${sheetHead('导入','从链接或云盘拿数据')}<div class="storage-import">${cloudImportHTML(store.users||store.data?.users||[])}</div></div></dialog>
      <dialog class="pr-sheet dr-wide" id="dr-local-import-sheet" aria-label="机房硬盘导入"><div class="pr-sheet-in">${sheetHead('机房硬盘导入 · <span data-local-import-machine></span>','选择服务器上的文件夹')}${localImportHTML()}</div></dialog>
      <dialog class="pr-sheet" id="dr-trash-sheet" aria-label="回收站"><div class="pr-sheet-in">${sheetHead('回收站','7 天内可恢复')}</div></dialog>`;
    {const view=section.querySelector('.dr-sky');horizon=view&&turner(view,{size:roomFor});}
    storageLimitUI(section,store,id=>loadCard(id,true),toast);
    trash=createTrashUI({call:(...args)=>store.call(...args),getContext:()=>({owner:store.principal?.userId,machine:machine(),enabled:!!store.principal&&!!machine(),isAdmin:store.principal?.role==='admin'}),changed:(row,result)=>{if(row.kind==='dataset'&&!row.inboxSource&&result.state==='RESTORED')showDataset(row.dataset||row.originalPath.split('/').pop());status(result.state==='RESTORED'?'已恢复，统计将在后台更新。':result.state==='PURGED'?'已彻底删除。':'结果未知，请按原编号查询：'+row.key);},toast});
    q('#dr-trash-sheet .pr-sheet-in').append(trash.element);trash.element.querySelector('summary').hidden=true;cloud ||= cloudImportUI(store,section,toast);
    localImport ||= localImportUI(store,section,{getMachine:machine,getDatasets:id=>[...(card(id)?.querySelectorAll('[data-dataset-row]')||[])].map(node=>node.dataset.datasetRow),onImported:(id,dataset,row)=>{
      const owner=store.data?.users?.find(u=>u.id===row.userId);
      showDataset(dataset,row.mode==='merge'?{}:{uploadedBy:row.userId,ownerName:owner?.name,modifiedAt:row.finishedAt||Date.now()/1000},id);
    },toast});
    q('[name=dataset-machine]').addEventListener('change',()=>{operationTurn++;busy=false;upload.reset();selected='';q('[data-dataset-files]').hidden=true;q('[data-dataset-file-list]').replaceChildren();markOpen();status('');showMachine();controls();});
    for(const dialog of section.querySelectorAll('dialog'))dialog.addEventListener('cancel',event=>{event.preventDefault();closeSheet(dialog);});
    upload=datasetUploadUI(q('#dataset-upload-form'),{store,machine,run,status,showDataset,toast,
      exists:dataset=>[...card(machine())?.querySelectorAll('[data-dataset-row]')||[]].some(row=>row.dataset.datasetRow===dataset)});
    section.onclick=event=>{const b=event.target.closest('button');if(!b||b.disabled)return;
      if(b.dataset.gauge)return void selectMachine(b.dataset.gauge);
      if(b.hasAttribute('data-sheet-close'))return void closeSheet(b.closest('dialog'));
      if(b.hasAttribute('data-pick-files'))return void q('[name=upload-files]').click();
      if(b.hasAttribute('data-pick-folder'))return void q('[name=upload-folder]').click();
      const target=b.closest('[data-storage-machine]')?.dataset.storageMachine;
      if(b.hasAttribute('data-storage-local-import')||b.hasAttribute('data-upload-local')){if(target)selectMachine(target);if(b.closest('#dataset-upload'))closeSheet(q('#dataset-upload'));openSheet(q('#dr-local-import-sheet'));localImport?.open();return;}
      if(b.hasAttribute('data-storage-refresh'))return void loadCard(target,true);
      if(b.hasAttribute('data-storage-trash')){openSheet(q('#dr-trash-sheet'));trash.element.open=true;return;}
      if(b.dataset.storageProject)return document.dispatchEvent(new CustomEvent('gpuq-open-project',{detail:{userId:store.principal.userId,authGeneration:store.authGeneration,machine:target,project:b.dataset.storageProject,ownerId:b.dataset.ownerId}}));
      if(b.dataset.datasetOpen)return openDataset(b.dataset.datasetOpen);
      if(b.dataset.datasetDownload)return void run(()=>downloadBrowserPath((...args)=>store.call(...args),{machine:machine(),area:'dataset',dataset:b.dataset.datasetDownload},'.',{directory:true,onRoute:status,onProgress:row=>status(row.path+' · '+row.offset+' / '+row.size)}));
      if(b.dataset.datasetDelete){const dataset=b.dataset.datasetDelete;return void confirmSheet({title:`删除 ${dataset}？`,body:'所有人共用这个数据集。删除后在回收站保留 7 天，正在用它的任务可能受影响。',action:'删除',run:()=>{void run(async current=>{const cache='dataset-delete:'+store.principal.userId+':'+machine()+':'+dataset,key=sessionStorage.getItem(cache)||crypto.randomUUID();sessionStorage.setItem(cache,key);status('正在删除…');const result=await store.call('datasets.delete',{machine:machine(),dataset,key});if(!current())return;if(result.state==='TRASHED'){sessionStorage.removeItem(cache);arm({user:true});const row=[...section.querySelectorAll('[data-dataset-row]')].find(node=>node.dataset.datasetRow===dataset&&node.isConnected&&node.closest('[data-storage-machine]').dataset.storageMachine===machine());if(selected===dataset)closeBrowse();if(row){leaving(row);row.remove();}status('已删除，7 天内可在回收站恢复。');toast('已移到回收站');}else status('结果未知，请按原编号查询：'+key);});}});}
      if(b.dataset.filePath)return void run(()=>b.dataset.fileType==='directory'?browse(b.dataset.filePath):downloadBrowserPath((...args)=>store.call(...args),scope(),b.dataset.filePath,{onRoute:status,onProgress:row=>status(row.path+' · '+row.offset+' / '+row.size)}));
      if(b.id==='dataset-file-up')return void run(()=>browse(path.includes('/')?path.slice(0,path.lastIndexOf('/')):'.'));
      if(b.id==='dataset-file-more')return void run(()=>browse(path,true));
    };

  }
  document.addEventListener('gpuq-open-dataset',event=>{const detail=event.detail||{};if(detail.userId!==store.principal?.userId||!q('[name=dataset-machine]'))return;if(busy){toast('请等待当前数据操作完成，再打开数据集。');return;}selectMachine(detail.machine);openDataset(detail.dataset);});
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.defaultPrevented&&selected&&!section.hidden&&!q('[data-dataset-files]').hidden&&!document.querySelector('dialog[open],details[open]>summary:focus'))closeBrowse();});
  return ()=>{
    const next=JSON.stringify([store.authGeneration,store.principal?.userId]),open=usableMachines(store),own=ownServers(open),machines=[...own,...open.filter(row=>!own.includes(row))],ids=machines.map(row=>row.id).join(',');
    if(next!==identity||ids!==machineIds||!q('[name=dataset-machine]')){identity=next;machineIds=ids;turn++;operationTurn++;busy=false;active=false;build(machines);showMachine();}
    localImport.restore();
    const visible=!!store.principal&&!section.hidden;for(const action of actions)action.hidden=!visible||!machines.length;
    if(visible&&!active){active=true;for(const row of machines)void loadCard(row.id);}
    if(!visible&&active){active=false;turn++;for(const node of section.querySelectorAll('[data-storage-machine]'))node.dataset.loading='false';}
    for(const node of section.querySelectorAll('[data-storage-machine][data-checked-at]'))if(node.dataset.loading!=='true')node.querySelector('[data-storage-caption]').textContent=statisticsTime(node.dataset.checkedAt);
    controls();
  };
}
