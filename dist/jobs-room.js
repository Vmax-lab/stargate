// Tasks room, built from the approved prototype: one team list, a drawer per
// task and one sheet to submit. Every action reuses an existing portal call.
import {escapeUI as esc,stateWord,trainingReadout,elapsedTraining,missionGPUs,endedJob,usableMachines,noServerText,projectOwnerText,borrowedMachine,BORROWED_NOTE} from './workbench-ui.js';
import {capLabel,capMessage,draftMessage} from './server-cap.js';
import {showCapHint} from './server-cap-ui.js';
import {cardPrompt,cardRequest,placementFromForm} from './gpu-allocation-ui.js';
import {offersSlices,borrowedTasks,borrowedText,borrowedReadings} from './gpu-allocation.js';
import {downloadBrowserPath} from './file-transfer-ui.js';
import {diagnosticsHTML,nativeObservationHTML,completionHTML} from './job-diagnostics-ui.js';
import {deleteJobOutputs,deletableResultJob,ownResultJob,resultPullCommand} from './job-results-ui.js';
import {reducedMotion,flyLight,RISE,GLOW} from './motion-ui.js';
import {confirmSheet} from './sheet-ui.js';
import {patch} from './patch-ui.js';
import {arm,bring,settled} from './flow-ui.js';
import {installJobHistory} from './job-history-ui.js';
import {backfillText,preparationText,progressPercent,remainingTime} from './job-progress.js';
import {resourceServerView,cardReading,loanLines,resourceTotals,returnable} from './resources-ui.js';
import {maintenanceFor} from './maintenance-state.js';
import {planHTML,placePlan} from './plan-ui.js';
import {taskEngine,placeEngines} from './engine-ui.js';
import {QUEUED,LIVE,jobDot as dotClass,jobStage as stage,jobTimes,jobDuration,jobUnknown,jobReadoutApplies,jobFailure,jobSubmitter,jobProgress,jobCounts,JOB_COUNTS,ago} from './job-state-ui.js';
import {formatTimestamp} from './time-format.js';
import {isCpuOnly,gpuReleaseText} from './gpu-allocation.js';

const cardLabel=job=>job.gpuRelease?'已释放显卡':job.cpuOnly?'仅 CPU':job.slice?'半张卡':Number.isSafeInteger(job.cards)?job.cards+' 张':'—';
const inQueue=job=>QUEUED.includes(job.state)&&!jobUnknown(job);
const rank=job=>Number.isInteger(job.schedulerPriority)?job.schedulerPriority:null;
const seconds=value=>typeof value==='number'?value:Date.parse(value)/1000;
const clock=value=>{const t=seconds(value);if(!Number.isFinite(t))return '—';const d=new Date(t*1000);return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');};
const bytes=n=>!Number.isFinite(n)?'':n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KiB':n<1073741824?(n/1048576).toFixed(1)+' MiB':(n/1073741824).toFixed(2)+' GiB';
const shortServer=id=>String(id||'').replace(/^amax-/,'');
// Finished today: the time of day; earlier: month-day, so an old run never reads as today.
const finishedWhen=job=>{const t=jobTimes(job).finishedAt;if(t===null)return '';const d=new Date(t*1000),now=new Date();return d.toDateString()===now.toDateString()?clock(t):String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');};
const STAGES=['提交','排队','启动','运行','结束'];
const clockS=value=>{const t=seconds(value);if(!Number.isFinite(t))return '—';const d=new Date(t*1000);return [d.getHours(),d.getMinutes(),d.getSeconds()].map(n=>String(n).padStart(2,'0')).join(':');};
// A report from an earlier day carries its date, so it never reads as today.
const dayClock=t=>{const d=new Date(t*1000);return d.toDateString()===new Date().toDateString()?clock(t):String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+' '+clock(t);};
// Mission clock: T+hours:minutes:seconds.
const tplus=text=>{if(!text)return '';const parts=text.split(':');return 'T+'+(parts.length<3?'00:'+text.padStart(5,'0'):text.padStart(8,'0'));};
const hms=total=>{const t=Math.max(0,Math.floor(total));return Math.floor(t/3600)+':'+String(Math.floor(t/60)%60).padStart(2,'0')+':'+String(t%60).padStart(2,'0');};
const NA='<span class="jr-na"><span aria-hidden="true">—</span><span class="sr-only">不适用</span></span>',UNKNOWN='<span class="jr-ub"><span>未知</span></span>';
const clockIcon='<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
// Band gauge: track, quarter ticks and a fill whose scaleX(--p) is set through CSSOM.
function tape(fraction,{label,role='img',dim=false,text=''}){
  const value=Math.round(Math.max(0,Math.min(1,fraction))*100);
  const aria=role==='img'?`role="img" aria-label="${esc(label)}"`:`role="${role}" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}"${text?` aria-valuetext="${esc(text)}"`:''}`;
  return `<span class="jr-tape${dim?' dim':''}" ${aria}><span class="jr-tape-tr"><i data-p="${value/100}"></i></span></span>`;
}
const unknownTape=label=>`<span class="jr-tape unknown" role="img" aria-label="${esc(label)}：未知"><span class="jr-tape-tr"></span></span>`;
// The empty state: a free bay. Its light is a separate element, so it breathes on the compositor.
const emptyPad='<span class="jr-pad" aria-hidden="true"><i></i><svg viewBox="0 0 320 120" fill="none" stroke="currentColor"><path class="jr-pad-limb" d="M0 112Q160 52 320 112"/><path d="M142 42v-10h10M168 32h10v10M178 68v10h-10M152 78h-10v-10"/></svg></span>';
// Arc gauge: a 270° track and the reading over it. pathLength lets the dash read as a percentage.
const DIAL='M18.9 81.1A44 44 0 1 1 81.1 81.1';
function dial(fraction,{label,role='meter',dim=false,text=''}){
  const value=Math.round(Math.max(0,Math.min(1,fraction))*100);
  return `<span class="jr-dial${dim?' dim':''}" role="${role}" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}"${text?` aria-valuetext="${esc(text)}"`:''}><svg viewBox="0 0 100 100" aria-hidden="true"><path d="${DIAL}"/>${value?`<path class="on" d="${DIAL}" pathLength="100" stroke-dasharray="${value} 200"/>`:''}</svg></span>`;
}
const blankDial=state=>`<span class="jr-dial ${state}" aria-hidden="true"><svg viewBox="0 0 100 100"><path d="${DIAL}"/></svg></span>`;
// The flight: along the limb until 启动, then up, over and down to the landing place, so where the light stands also
// says whether a task is still climbing or already coming in. x runs 0–1 across the drawer, y is in pixels from the
// top of the drawing. Progress is a share of the way across from 运行 to 结束.
const STAGE_X=[.02,.16,.3,.4,.95],SKY=200,GROUND=132,LIFT=100;
const groundY=x=>GROUND+(x-.5)**2*96;
const pathY=x=>groundY(x)-(x<=STAGE_X[2]?0:LIFT*(1-Math.abs(2*(x-STAGE_X[2])/(STAGE_X[4]-STAGE_X[2])-1)**2.3));
const alongX=percent=>STAGE_X[3]+(STAGE_X[4]-STAGE_X[3])*percent/100;
const pathD=(from,to,y=pathY)=>{const steps=Math.max(2,Math.ceil((to-from)*48)),lift=STAGE_X[2],xs=Array.from({length:steps+1},(_,i)=>from+(to-from)*i/steps);if(from<lift&&to>lift)xs.push(lift);return xs.sort((a,b)=>a-b).map((x,i)=>(i?'L':'M')+(x*1000).toFixed(1)+' '+y(x).toFixed(2)).join('');};
// Where a flight broke off: pieces that fall away from the last place it was known to be.
const shardsD=x=>[[.016,5,.034,13],[.045,22,.057,34],[.062,46,.069,59]].filter(([,y])=>pathY(x)+y<groundY(x)-6).map(([a,b,c,d])=>`M${((x+a)*1000).toFixed(1)} ${(pathY(x)+b).toFixed(1)}L${((x+c)*1000).toFixed(1)} ${(pathY(x)+d).toFixed(1)}`).join('');
const preparing=job=>LIVE.includes(job.state)&&!job.cancelRequested&&job.preparation?.state==='PREPARING';
// Time left, in words: the seconds of an estimate mean nothing.
const spanText=total=>{const m=Math.max(1,Math.ceil(total/60)),h=Math.floor(m/60);return total<60?'不到 1 分钟':h?h+' 小时'+(m%60?` ${m%60} 分`:''):m+' 分钟';};
const at=x=>`data-x="${x.toFixed(4)}" data-y="${pathY(x).toFixed(2)}"`;

export function jobsRoom(store,{toast,machines,getPage}){
  const host=document.querySelector('#jobs-room'),actions=document.querySelector('.heading-actions');
  let scope='mine',search='',openId=null,tab='log',logTimer=0,clockTimer=0,noteKey=crypto.randomUUID(),lastRows='',lastCounts='',lastMarks='';
  host.innerHTML=`<ul class="jr-counts" aria-label="按状态计数"></ul><div class="plan" aria-hidden="true"></div><div class="jr-toolbar"><div class="jr-seg" role="group" aria-label="任务范围"><span class="jr-pill" aria-hidden="true"></span><button type="button" data-scope="mine" aria-pressed="true">我的</button><button type="button" data-scope="project" aria-pressed="false">本项目</button><button type="button" data-scope="all" aria-pressed="false">全部</button></div><input class="jr-search" type="search" placeholder="搜索任务" aria-label="搜索任务"><span class="jr-scope"></span></div><div class="jr-head" aria-hidden="true"><span></span><span>任务</span><span>提交人 · 项目</span><span>位置</span><span>进度</span><span>状态</span></div><div class="jr-rows" role="list" aria-label="任务列表"></div>`;
  const newButton=document.createElement('button');newButton.type='button';newButton.className='jr-btn primary';newButton.id='jobs-new';newButton.hidden=true;
  newButton.innerHTML='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>新建任务';actions.prepend(newButton);
  const history=installJobHistory(store,host,toast);
  const layer=document.createElement('div');layer.className='jr-layer';
  layer.innerHTML='<div class="jr-scrim"></div><aside class="jr-drawer" aria-label="任务详情" role="dialog" aria-modal="true" tabindex="-1"><div class="jr-dr-h"><div class="jr-dr-title"></div><div class="jr-dr-acts"><button type="button" class="jr-icon" data-copy-link aria-label="复制任务链接"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg></button><button type="button" class="jr-x" aria-label="关闭">✕</button></div></div><div class="jr-dr-b"></div></aside><div class="jr-sheet" role="dialog" aria-modal="true" aria-label="新建任务" tabindex="-1"><div class="jr-sheet-in"></div></div>';
  document.body.append(layer);
  const $=s=>host.querySelector(s),drawer=layer.querySelector('.jr-drawer'),sheet=layer.querySelector('.jr-sheet'),scrim=layer.querySelector('.jr-scrim');

  const project=()=>{try{return JSON.parse(localStorage.getItem('sg-last-project')||'null');}catch{return null;}};
  const remember=value=>{try{localStorage.setItem('sg-last-project',JSON.stringify(value));}catch{}};
  function placePill(){const on=host.querySelector('.jr-seg [aria-pressed=true]'),pill=host.querySelector('.jr-pill');if(!on||!on.offsetWidth)return;pill.style.width=on.offsetWidth+'px';pill.style.transform=`translateX(${on.offsetLeft}px)`;}
  // Running first, then the queue in order, then finished; long lists come in pages.
  const group=job=>LIVE.includes(job.state)?0:inQueue(job)?1:2,PAGE=50;let limit=PAGE;
  function visible(){
    const me=store.principal?.userId,current=project(),text=search.trim().toLocaleLowerCase();
    return [...store.jobs].filter(job=>(scope==='all'||(scope==='mine'?job.userId===me:!!current&&job.machine===current.machine&&job.project===current.project))&&(!text||[job.id,job.name,job.username,jobSubmitter(job,store.users),job.project,job.machine,stateWord(job)].some(v=>String(v||'').toLocaleLowerCase().includes(text))))
      .sort((a,b)=>group(a)-group(b)||(group(a)===1?(seconds(a.createdAt)||0)-(seconds(b.createdAt)||0):(seconds(b.createdAt)||0)-(seconds(a.createdAt)||0)));
  }
  // Beside the title: how many the six numbers count. Over the list: whose it shows, and how many of them.
  const SCOPE={mine:'我提交的',project:'本项目',all:'全部'};
  function showScope(){
    const total=`全部 ${store.jobs.length} 个任务`,eyebrow=document.querySelector('#page-eyebrow');host.dataset.eyebrow=total;if(eyebrow&&getPage?.()==='jobs'){eyebrow.textContent=total;eyebrow.hidden=false;}
    $('.jr-scope').textContent=`${SCOPE[scope]}${search.trim()?' · 搜到':''} ${visible().length} 个`;
  }
  // Every row uses the header's tracks; the state word and its time sit in the fixed right column.
  function stateCell(job){
    const time=LIVE.includes(job.state)&&!job.cancelRequested?tplus(elapsedTraining(job)):endedJob(job)&&finishedWhen(job)?'结束 '+finishedWhen(job):'';
    return `<span class="jr-state"><span class="jr-word ${dotClass(job)}">${esc(stateWord(job))}</span>${time?`<span class="jr-when mono" data-tick>${esc(time)}</span>`:''}</span>`;
  }
  // Progress column: a band gauge with the raw count; old progress greyed with the time of its last report.
  function progressCell(job){
    const p=jobProgress(job);
    if(p.kind==='na')return `<span class="jr-progress na">${NA}</span>`;
    if(p.kind==='unknown')return `<span class="jr-progress"><span class="jr-pl"><span>进度</span><b>未知</b></span>${unknownTape('训练进度')}</span>`;
    if(p.kind==='none')return `<span class="jr-progress"><span class="jr-pl"><span>${esc(p.text)}</span></span></span>`;
    if(p.kind==='stale')return `<span class="jr-progress"><span class="jr-pl"><span>${esc(p.count)}</span></span>${tape(p.percent/100,{dim:true,label:`训练进度 ${p.percent}%，`+(p.checked?`上次核验 ${dayClock(p.at)}（${ago(p.age)}），之后是否前进未知`:`从 ${dayClock(p.at)}（${ago(p.age)}）起没有前进`)})}<span class="jr-stale">${clockIcon}${esc(ago(p.age))}${p.checked?'核验':'停住'}</span></span>`;
    return `<span class="jr-progress"><span class="jr-pl"><span>${esc(p.count)}</span><b class="jr-pct">${p.percent}%</b></span>${tape(p.percent/100,{role:'progressbar',label:'训练进度'})}</span>`;
  }
  function rowHTML(job){
    const readout=trainingReadout(job),live=LIVE.includes(job.state)&&!job.cancelRequested;
    const metric=([key,value])=>key+' '+(Number.isInteger(value)?value:value.toFixed(3));
    const running=live&&readout.fresh?[readout.eta.replace(' · 训练上报',''),...readout.metrics.slice(0,1).map(metric)].filter(Boolean).join(' · '):live&&readout.description!=='进度未上报'&&jobProgress(job).kind!=='stale'?readout.description:'';
    const status=job.state==='FAILED'?jobFailure(job)||'失败':job.submissionState?job.error:inQueue(job)&&job.queueReason?job.queueReason:running||(endedJob(job)&&jobDuration(job)?'用时 '+jobDuration(job):'');
    return `<button type="button" class="jr-row ${['live','wait','past'][group(job)]}" role="listitem" data-job="${esc(job.id)}"><span class="jr-dot ${dotClass(job)}" aria-hidden="true"></span><span class="jr-main"><span class="jr-t">${esc(job.name||'训练')}</span>${capLabel(job)?`<span class="jr-s">${esc(capLabel(job))}</span>`:''}${job.gpuRelease?`<span class="jr-s">${esc(gpuReleaseText(job))}</span>`:''}${status?`<span class="jr-s${job.state==='FAILED'?' fail':''}">${esc(status)}</span>`:''}${backfillText(job)?`<span class="jr-s">${esc(backfillText(job))}</span>`:''}</span><span class="jr-s jr-hide-m">${esc(jobSubmitter(job,store.users))} · ${esc(job.project||'默认项目')}</span><span class="jr-s jr-hide-m jr-place">${taskEngine(job,machines,{size:'small'})}<span>${esc(shortServer(job.machine))} · ${cardLabel(job)}${rank(job)!==null?' · P'+rank(job):''}${job.borrow?' · 借用':''}${job.latestAttempt?.gpusReturned?' · 卡已收回':''}</span></span>${progressCell(job)}${stateCell(job)}</button>`;
  }
  // Gauge fills go through CSSOM: the portal CSP blocks inline style attributes.
  const fillTapes=root=>{for(const fill of root.querySelectorAll('[data-p]'))fill.style.setProperty('--p',fill.dataset.p);for(const mark of root.querySelectorAll('[data-x]')){mark.style.setProperty('--x',mark.dataset.x);mark.style.setProperty('--y',mark.dataset.y);}};
  // Six numbers on one line, every task in the list; under them the last day of the tasks the list shows.
  function renderCounts(){
    const count=jobCounts(store.jobs),html=JOB_COUNTS.map(([key,word])=>`<li data-key="${key}"${count[key]?'':' class="zero"'}><b>${count[key]}</b><span><i class="jr-dot ${key}" aria-hidden="true"></i>${word}</span></li>`).join('');
    if(html!==lastCounts){lastCounts=html;patch($('.jr-counts'),html);}
    const plan=$('.plan'),wide=plan.clientWidth;if(!wide)return;
    const drawing=planHTML(visible(),{wide,me:store.principal?.userId,lanes:7});
    if(drawing!==lastMarks){if(!lastMarks)plan.classList.add('rise');lastMarks=drawing;patch(plan,drawing);placePlan(plan);}
  }
  if(globalThis.ResizeObserver)new ResizeObserver(()=>{if(host.offsetWidth)renderCounts();}).observe(host);
  document.addEventListener('gpuq-route-leaving',()=>{if(drawer.classList.contains('on')||sheet.classList.contains('on'))close();});
  document.addEventListener('gpuq-route-entered',event=>{if(event.detail?.next==='jobs'){const plan=$('.plan');plan.classList.remove('rise');plan.getBoundingClientRect();plan.classList.add('rise');}});
  let seen=new Map(),sampleSeen=null;
  const beat=root=>{if(!reducedMotion())for(const dot of root.querySelectorAll('.jr-dot.run,.jr-craft:not(.gone,.dim),.jr-sky:not(.flown) .now .jr-mk'))dot.animate([{transform:'none',opacity:1},{transform:'scale(3)',opacity:0}],{...GLOW,pseudoElement:'::after'});};
  const lightRow=id=>{if(!reducedMotion())host.querySelector(`[data-job="${CSS.escape(id)}"]`)?.animate([{opacity:.12},{opacity:0}],{...GLOW,duration:1400,pseudoElement:'::after'});};
  function renderRows(){
    // Server observations have no job drawer, team history or actions.
    const loans=scope==='all'?(store.data?.gpuq?.hosts||[]).map(host=>{
      const fresh=!host.samplingStale&&!store.data.gpuq.stale;
      const lines=loanLines({host,fresh,loans:borrowedTasks(host)},search.trim().toLocaleLowerCase());
      return lines?`<div role="listitem" class="jr-note" data-key="loan-${esc(host.id)}" data-loan>${esc(host.id)} · 只读，不计入本队任务。<br>${lines}</div>`:'';
    }).join(''):'';
    const rows=visible(),more=rows.length-limit,html=loans+(rows.length?rows.slice(0,limit).map(rowHTML).join('')+(more>0?`<button type="button" class="jr-more" data-key="more" data-more>再显示 ${Math.min(more,PAGE)} 个 · 共 ${rows.length} 个</button>`:''):loans?'':`<div class="jr-empty" data-key="empty">${emptyPad}<p>${search||scope!=='all'&&store.jobs.length?'没有符合条件的任务。':'发射台是空的。'}<br>新建一个任务，几秒后就会排上。</p><button type="button" class="jr-btn ghost" data-empty-new>新建任务</button></div>`);
    if(html!==lastRows){patch($('.jr-rows'),html);lastRows=html;fillTapes($('.jr-rows'));placeEngines($('.jr-rows'));}
    renderCounts();showScope();
    if(document.hidden)return;
    // Seen by someone: a row whose state changed since the last look lights once, and a new sample is one beat of every
    // running dot. No samples, no beat.
    const now=new Map(rows.slice(0,limit).map(job=>[job.id,stateWord(job)]));
    for(const [id,word] of now)if(seen.has(id)&&seen.get(id)!==word)lightRow(id);
    seen=now;const sample=store.data?.gpuq?.checkedAt;if(sample!==sampleSeen){if(sampleSeen)beat(host);sampleSeen=sample;}
  }

  // Drawer: a launch-webcast readout for one task.
  // While the drawer or sheet is open the page behind takes no focus or clicks;
  // closing returns focus to the row or button that opened it.
  let opener=null,openerJob=null;const muted=[];
  function holdFocus(panel){
    const active=document.activeElement;if(!opener&&active instanceof HTMLElement&&!layer.contains(active)){opener=active;openerJob=active.closest('[data-job]')?.dataset.job||null;}
    // Dialogs (command palette, confirm sheets) and the toast stay reachable.
    if(!muted.length)for(const el of document.body.children)if(el!==layer&&!['DIALOG','SCRIPT'].includes(el.tagName)&&!['toast','session-expired'].includes(el.id)&&!el.inert){el.inert=true;muted.push(el);}
    if(!panel.contains(document.activeElement))panel.focus({preventScroll:true});
  }
  function giveBack(){
    for(const el of muted.splice(0))el.inert=false;
    const back=opener?.isConnected?opener:openerJob?host.querySelector(`[data-job="${CSS.escape(openerJob)}"]`):null;opener=openerJob=null;
    back?.focus({preventScroll:true});
  }
  function openDrawer(){scrim.classList.add('on');drawer.classList.add('on');document.body.classList.add('jr-locked');holdFocus(drawer);}
  function close(){const wasOpen=drawer.classList.contains('on')||sheet.classList.contains('on');scrim.classList.remove('on');drawer.classList.remove('on');sheet.classList.remove('on');document.body.classList.remove('jr-locked');openId=null;clearInterval(logTimer);clearInterval(clockTimer);if(/^#jobs\//.test(location.hash))globalThis.history.replaceState(null,'','#jobs');if(wasOpen)giveBack();}
  // A failed or unconfirmed task says what happened and where to look next, in the drawer itself.
  function nextStepHTML(job){
    if(job.notSubmitted)return `<div class="jr-next ${job.state==='FAILED'?'fail':''}" role="status"><b>${job.state==='FAILED'?'提交失败 · 未派发':'任务未派发'}</b><p>${esc(job.error||job.reason||'未运行训练。')}</p></div>`;
    const actions=(...tabs)=>`<div class="jr-next-acts">${tabs.map(([key,label])=>`<button type="button" class="jr-btn ghost" data-goto-tab="${key}">${label}</button>`).join('')}`;
    if(job.state==='FAILED'){const reason=jobFailure(job);return `<div class="jr-next fail" role="status"><b>任务失败</b><p>${reason?esc(reason)+'。日志末尾有完整报错。':'没有收到失败原因。先看「诊断」里是否内存不足（OOM），再看日志末尾。'}</p>${actions(['diag','看诊断'],['log','看日志'])}</div></div>`;}
    if(jobUnknown(job)&&!job.cancelRequested)return `<div class="jr-next unknown" role="status"><b>状态待核对</b><p>服务器暂时没有回报这项任务。不要重新提交；在「诊断」里刷新观察，按原编号查询。</p>${actions(['diag','打开诊断'])}<span class="jr-next-ref mono" title="${esc(job.id)}">原编号 ${esc(String(job.id).slice(0,8))}</span></div></div>`;
    return '';
  }
  // One readout: name, value with its unit, then when it was read. Unknown is hatched, not applicable "—".
  function ro(key,{value='',unit='',sub='',state='',tick=false,gauge=''}={}){
    const v=state==='unknown'?UNKNOWN:state==='na'?NA:`<span class="jr-num"${tick?' data-tplus':''}>${value}</span>${unit?`<span class="jr-ro-u">${unit}</span>`:''}`;
    return `<div class="jr-ro${state?' is-'+state:''}">${gauge||''}<span class="jr-ro-k">${key}</span><span class="jr-ro-v">${v}</span>${sub?`<span class="jr-ro-t">${sub}</span>`:''}</div>`;
  }
  function readoutsHTML(job){
    const unknown=jobUnknown(job),queued=inQueue(job),live=LIVE.includes(job.state),attempt=jobTimes(job),now=Date.now()/1000;
    const gpus=live?missionGPUs(job,store.data?.gpuq,machines):[],known=gpus.length&&gpus.every(g=>g.known),gauge=!jobReadoutApplies(job)||job.gpuRelease||isCpuOnly(job)?'na':'unknown';
    const util=gpus.length&&gpus.every(g=>g.utilization!==null)?Math.round(gpus.reduce((a,g)=>a+g.utilization,0)/gpus.length):null;
    const mem=known?gpus.reduce((a,g)=>a+Number(g.used),0):null,memTotal=known?gpus.reduce((a,g)=>a+Number(g.total),0):null;
    const sampled=known?seconds(store.data?.gpuq?.hosts?.find(host=>host.id===job.machine)?.checkedAt):NaN,progress=jobProgress(job),readout=trainingReadout(job);
    const started=attempt.startedAt===null?'':'开始 '+clock(attempt.startedAt);
    let first,rest,note='';
    // Queued, or its environment is still being prepared: nothing runs yet, so the clock counts the wait and says for what.
    if(job.notSubmitted||job.state==='SUBMITTING'&&unknown)first=ro('提交时间',Number.isFinite(seconds(job.createdAt))?{value:clock(job.createdAt)}:{state:'unknown'});
    else if(queued||preparing(job))first=ro('已等待',Number.isFinite(seconds(job.createdAt))?{value:`<span data-since="${seconds(job.createdAt)}">${hms(now-seconds(job.createdAt))}</span>`,sub:'提交 '+clock(job.createdAt)}:{state:'unknown'});
    else if(unknown)first=ro('已运行',{state:'unknown',sub:started});
    else if(live)first=job.state==='RUNNING'?ro('已运行',tplus(elapsedTraining(job))?{value:esc(tplus(elapsedTraining(job))),sub:started,tick:true}:{state:'unknown'}):ro('已运行',{state:'na',sub:'启动中'});
    else{first=ro('用时',jobDuration(job)?{value:esc(jobDuration(job)),sub:clock(attempt.startedAt)+' → '+clock(attempt.finishedAt)}:{state:'na'});}
    const why=job.submissionState?job.error:queued?job.queueReason||'':preparing(job)?preparationText(job):'',left=live&&!why?remainingTime(job):null,reported=job.progress?.snapshot?.updatedAt,
      // An estimate counts from its report; long past its own end it says nothing.
      ends=left?(reported>0?reported:now)+left.seconds:0,due=ends>now-120?ends:0;
    const clockHTML=first+(why?`<p class="jr-why">${esc(why)}${queued&&ownServer(job)?` <button type="button" class="jr-link" data-see-server>看这台的卡位 →</button>`:''}</p>`:'')
      +(due?`<div class="jr-eta"><span class="jr-ro-k">预计还要</span><b>${esc(spanText(ends-now))}</b><span class="jr-ro-t">约 ${clock(ends)} 结束 · ${left.source==='reported'?'训练上报':'按已用时间估算'}</span></div>`:'');
    // A queued or finished task holds no card, so there is nothing to read and no empty dials to show.
    if(!live&&!unknown||preparing(job))return {clock:clockHTML,why:!!why,html:''};
    const blank=state=>({state,gauge:blankDial(state)});
    if(!live)rest=['GPU 利用率','显存','进度'].map(key=>ro(key,blank(unknown?'unknown':'na'))).join('');
    else{
      const metrics=readout.metrics.slice(0,1).map(([key,value])=>key+' '+(Number.isInteger(value)?value:value.toFixed(3)));
      rest=ro('GPU 利用率',util===null?blank(gauge):{value:util,unit:'%',gauge:dial(util/100,{label:'GPU 利用率'})})
        +ro('显存',mem===null?blank(gauge):{value:mem.toFixed(1),unit:'/ '+memTotal.toFixed(1)+' GiB',gauge:dial(memTotal?mem/memTotal:0,{label:'显存',text:mem.toFixed(1)+' / '+memTotal.toFixed(1)+' GiB'})})
        +(progress.kind==='fresh'?ro('进度',{value:progress.percent,unit:'%',gauge:dial(progress.percent/100,{role:'progressbar',label:'训练进度'}),sub:esc([progress.count,...metrics].filter(Boolean).join(' · '))})
          :progress.kind==='stale'?ro('进度',{value:progress.percent,unit:'%',state:'stale',gauge:dial(progress.percent/100,{role:'img',dim:true,label:`训练进度 ${progress.percent}%，`+(progress.checked?`上次核验 ${dayClock(progress.at)}，之后是否前进未知`:`从 ${dayClock(progress.at)} 起没有前进`)}),sub:`<span class="jr-stale">${clockIcon}${progress.checked?'上次核验':'进度停在'} ${dayClock(progress.at)} · ${ago(progress.age)}</span>`})
          :ro('进度',{state:'na',gauge:blankDial('na'),sub:esc(progress.kind==='none'?readout.description||progress.text:'')}));
      if(progress.kind==='stale')note=progress.checked?`服务器 ${dayClock(progress.at)} 之后没有更新进度快照；进度是否仍在前进未知。`:`进度从 ${dayClock(progress.at)} 起没有前进${known?'；显卡读数仍在刷新':''}。卡住与否看日志末尾。`;
    }
    const held=taskEngine(job,machines,{numbers:true,name:`占用 ${job.machine} 的 GPU ${(job.assignedIndices||[]).join('、')}`});
    const meta=live&&Number.isFinite(sampled)?`<span class="jr-rule-meta">采样 ${clockS(sampled)} · ${ago(now-sampled)}</span>`:'';
    return {clock:clockHTML,why:!!why,due,html:`<section class="jr-sec" aria-labelledby="jr-s1"><div class="jr-rule"><h3 class="jr-rule-name" id="jr-s1">读数</h3>${meta}</div><div class="jr-ros">${held?`<div class="jr-ro">${held}<span class="jr-ro-v"><span class="jr-num">${job.assignedIndices.length}</span><span class="jr-ro-u">张</span></span><span class="jr-ro-t">${esc(shortServer(job.machine))} 的显卡</span></div>`:''}${rest}</div>${note?`<p class="jr-dr-note">${note}</p>`:''}</section>`};
  }
  // 航迹: the mission clock over the flight. What is behind is solid, the way ahead dotted; while a task runs its
  // reported progress places it between 运行 and 结束, whose time is then an estimate and says so. A finished task stands on the ground; a failed
  // one stops in the air where it was last known to be, in pieces, with no way ahead. An unconfirmed task stops at the
  // last stage its record proves and the next stretch is hatched. The stages stay a plain list; the drawing only places them.
  function flightOf(job){
    const s=stage(job),attempt=jobTimes(job),unknown=jobUnknown(job),progress=job.state==='RUNNING'?jobProgress(job):{},flown=['fresh','stale'].includes(progress.kind);
    const broke=s===4&&job.state!=='SUCCEEDED',reached=broke?progressPercent(job.progress):null;
    const here=broke?attempt.startedAt===null?STAGE_X[1]:reached===null?STAGE_X[3]+.06:alongX(reached):flown?alongX(progress.percent):STAGE_X[s];
    return {s,attempt,unknown,progress,flown,broke,reached,here,shattered:broke&&job.state==='FAILED'&&attempt.startedAt!==null};
  }
  function trackHTML(job,readouts){
    const {s,attempt,unknown,progress,flown,broke,reached,here,shattered}=flightOf(job),queued=inQueue(job),live=LIVE.includes(job.state);
    const times=[job.createdAt,job.createdAt,attempt.startedAt,attempt.startedAt,endedJob(job)?attempt.finishedAt:null];
    const end=job.state==='FAILED'?'end-err':job.state==='SUCCEEDED'?'end-ok':'end-stop';
    const cls=i=>(i<s?'past':i===s?(queued?'now q to-next':live?'now to-next':unknown?'past to-unk':end):unknown&&i===s+1?'unk':'')+(i===4&&broke?here>.7?' broke':' broke early':'');
    const gap=unknown?STAGE_X[s+1]:here,landed=job.state==='SUCCEEDED',stopped=broke||job.notSubmitted;
    return `<section class="jr-sec jr-hud${readouts.why?' waits':''}" aria-labelledby="jr-s2"><h3 class="sr-only" id="jr-s2">航迹</h3>${readouts.clock}<div class="jr-sky${flown?' flown':''}" data-at="${here.toFixed(4)}"><svg class="jr-limb" viewBox="0 0 1000 ${SKY}" preserveAspectRatio="none" aria-hidden="true"><path class="body" d="${pathD(-.1,1.1,groundY)}V${SKY+40}H-100Z"/><path class="edge" d="${pathD(-.1,1.1,groundY)}"/></svg><svg viewBox="0 0 1000 ${SKY}" preserveAspectRatio="none" aria-hidden="true">${unknown?`<pattern id="jr-hatch-band" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0 0v6"/></pattern><path class="lost" d="${pathD(here,gap)}"/>`:''}${!stopped&&gap<STAGE_X[4]?`<path class="ahead" d="${pathD(gap,STAGE_X[4])}"/>`:''}${stopped?'':`<path class="pad${landed?' lit':''}" d="${pathD(STAGE_X[4]-.028,STAGE_X[4]+.028,groundY)}"/>`}<path class="flight" d="${pathD(STAGE_X[0],here)}"/>${shattered?`<path class="shards" d="${shardsD(here)}"/>`:''}</svg><ol class="jr-trk" aria-label="航迹">${STAGES.map((name,i)=>`<li class="${cls(i)}" ${at(i===4&&broke?here:STAGE_X[i])}><i class="jr-mk" aria-hidden="true"></i><span class="jr-k">${name}${i===4&&broke&&job.state==='FAILED'?' · 失败'+(reached===null?'':`（${reached}%）`):i===4&&landed?' · 完成':''}</span><span class="jr-tt">${i<=s?clock(times[i]):unknown&&i===s+1?'未知':i===4&&readouts.due?'估计 '+clock(readouts.due):'—'}</span></li>`).join('')}</ol>${flown||endedJob(job)&&s===4?`<i class="jr-craft${flown?'':' gone'}${progress.kind==='stale'?' dim':''}" ${at(here)} aria-hidden="true"></i>`:''}</div></section>`;
  }
  // The light flies its own path: from 启动 when a task is opened (this is how far it came), from its last place when a
  // new report moved it, and all the way down when it finished while someone was watching. A failure ends in the air
  // and goes out. Points of the curve are handed over as they are, so the compositor flies it without this thread.
  function flyTrack(from){
    const sky=drawer.querySelector('.jr-sky'),craft=sky?.querySelector('.jr-craft');if(!craft||reducedMotion()||document.hidden)return;
    const to=Number(sky.dataset.at),wide=sky.querySelector('.jr-trk').offsetWidth,steps=24;if(Math.abs(to-from)<.004)return;
    const frames=Array.from({length:steps+1},(_,i)=>{const x=from+(to-from)*i/steps;return {transform:`translate(${((x-to)*wide).toFixed(1)}px,${pathY(x).toFixed(1)}px)`};});
    const flight=craft.animate(frames,{duration:360+Math.abs(to-from)*760,easing:'cubic-bezier(.3,.1,.2,1)'});
    if(!craft.classList.contains('gone'))return;
    craft.animate([{opacity:1},{opacity:1}],{duration:flight.effect.getTiming().duration});
    const mark=sky.querySelector('.end-ok .jr-mk,.end-err .jr-mk,.end-stop .jr-mk'),ok=!!mark?.closest('.end-ok');if(!mark)return;
    const late={delay:flight.effect.getTiming().duration*.7,fill:'backwards'};
    mark.animate(ok?[{transform:'scaleY(.2)',opacity:0},{transform:'none',opacity:1}]:[{opacity:0},{opacity:1},{opacity:.2},{opacity:1}],{...(ok?RISE:{duration:420,easing:'steps(3,end)'}),...late});
    if(ok)mark.animate([{opacity:0},{opacity:1,offset:.12},{opacity:.55}],{...GLOW,...late,duration:1200,pseudoElement:'::after'});
    sky.querySelector('.shards')?.animate([{opacity:0},{opacity:1}],{duration:260,easing:'steps(2,end)',...late});
  }
  // What can change while the detail stays open, in parts, so a new sample redraws only what it changed and never the log.
  function drawerParts(job){
    const readouts=readoutsHTML(job),limit=capLabel(job);
    return {lead:`${limit?`<p class="jr-hint" data-server-cap>${esc(limit)} · 期望 P${esc(job.serverCap.requestedPriority)}${job.cards<=job.serverCap.limit?'，有名额时自动恢复':''}</p>`:''}${job.gpuRelease?`<p class="jr-hint">${esc(gpuReleaseText(job))} · ${esc(formatTimestamp(job.gpuRelease.releasedAt))} · 原申请${job.slice?'半张卡':esc(job.cards)+' 张'}</p>`:''}`,
      track:trackHTML(job,readouts),
      after:job.after?.length?`<p class="jr-hint">依赖：${esc(job.after.map(item=>`${item.name} (${item.id})`).join('、'))}${inQueue(job)?' · 等待依赖':job.error||job.reason?' · '+esc(job.error||job.reason):''}</p>`:'',
      next:nextStepHTML(job),readings:readouts.html};
  }
  let parts={};
  function refreshParts(job){
    const next=drawerParts(job),from=Number(drawer.querySelector('.jr-sky')?.dataset.at);
    for(const [key,html] of Object.entries(next)){const box=drawer.querySelector(`[data-part="${key}"]`);if(box&&parts[key]!==html){patch(box,html);fillTapes(box);placeEngines(box);}}
    parts=next;if(Number.isFinite(from))flyTrack(from);
  }
  function drawerHTML(job){
    const queued=inQueue(job),r=rank(job);parts=drawerParts(job);
    return `${Object.entries(parts).map(([key,html])=>`<div data-part="${key}">${html}</div>`).join('')}
      <div class="jr-tabs" role="tablist"><button role="tab" data-tab="log" aria-selected="${tab==='log'}">日志</button><button role="tab" data-tab="out" aria-selected="${tab==='out'}">输出</button><button role="tab" data-tab="diag" aria-selected="${tab==='diag'}">诊断</button><button role="tab" data-tab="note" aria-selected="${tab==='note'}">留言</button><span class="jr-ul" aria-hidden="true"></span></div>
      <div class="jr-pane" data-pane="log" ${tab==='log'?'':'hidden'}><div class="jr-log" data-log data-still data-keep="${esc(job.id)}" role="log"><div>读取中…</div></div></div>
      <div class="jr-pane" data-pane="out" ${tab==='out'?'':'hidden'}><div data-outputs data-keep="${esc(job.id)}" class="jr-files">读取中…</div><p class="jr-hint">同一台服务器上的新任务，可以直接读写 /job-outputs/${esc(job.id)}/。</p></div>
      <div class="jr-pane" data-pane="diag" ${tab==='diag'?'':'hidden'}><div data-diag data-keep="${esc(job.id)}">读取中…</div><div class="jr-recovery"><div data-recovery-result data-keep="${esc(job.id)}"></div><div class="jr-recovery-actions"><button type="button" class="jr-btn ghost" data-recover="jobs.watch">刷新观察</button><button type="button" class="jr-btn ghost" data-recover="jobs.completion">查询完成状态</button><button type="button" class="jr-btn ghost" data-recover="jobs.reconcile-resources">任务资源收尾</button></div><p class="jr-hint">只读取服务器此刻的观察，不会改写历史或重新提交。</p></div></div>
      <div class="jr-pane" data-pane="note" ${tab==='note'?'':'hidden'}><div data-notes data-keep="${esc(job.id)}" class="jr-notes"></div><form class="jr-note-form" data-note-form data-key="note-${esc(job.id)}"><textarea class="jr-input" name="body" maxlength="2000" placeholder="给这个任务留言，团队都能看到" aria-label="任务留言"></textarea><button class="jr-btn ghost" type="submit">发布留言</button></form></div>
      <div class="jr-foot">${job.borrow&&!job.gpuRelease?`<span class="jr-hint">${job.latestAttempt?.gpusReturned?'显卡已被对方团队收回：终端保留，用显卡的程序已停止；空出来后自动接回':job.interactive?'借用 · 随时让出：对方要用卡时停掉用卡的程序，终端保留':'借用 · 随时让出：对方要用卡时让出，自动重新排队'}</span>`:queued&&!job.cancelRequested?`<div class="jr-seg" role="group" aria-label="优先级"><span class="jr-pill" aria-hidden="true"></span>${[0,1,2,3,4].map(p=>`<button type="button" data-priority="P${p}" aria-pressed="${p===r}">P${p}</button>`).join('')}</div>`:endedJob(job)?'':`<span class="jr-hint">优先级 ${r===null?'未知':'P'+r} · 只有排队中的任务能改</span>`}<span class="jr-foot-r">${job.interactive&&job.state==='RUNNING'&&job.userId===store.principal?.userId?`<button type="button" class="jr-btn ghost" data-gpu-shell="${esc(job.id)}">打开 GPU 终端</button>`:''}${job.userId===store.principal?.userId?`<button type="button" class="jr-link" data-notify aria-pressed="${job.notifications?.enabled===true}">${job.notifications?.enabled===true?'Telegram 通知 · 已开':'结束时 Telegram 通知我'}</button>`:''}${!endedJob(job)&&!job.cancelRequested?'<button type="button" class="jr-link danger" data-cancel>取消任务</button>':''}</span></div>`;
  }
  function animateDrawer(){
    fillTapes(drawer);placeEngines(drawer);
    requestAnimationFrame(()=>{placeSeg(drawer.querySelector('.jr-foot .jr-seg'));placeTabs();});
  }
  function placeSeg(seg){if(!seg)return;const on=seg.querySelector('[aria-pressed=true]'),pill=seg.querySelector('.jr-pill');if(!on){pill.style.width='0';return;}pill.style.width=on.offsetWidth+'px';pill.style.transform=`translateX(${on.offsetLeft}px)`;}
  function placeTabs(){const on=drawer.querySelector('.jr-tabs [aria-selected=true]'),ul=drawer.querySelector('.jr-ul');if(on&&ul){ul.style.width=on.offsetWidth+'px';ul.style.transform=`translateX(${on.offsetLeft}px)`;}}
  async function loadLog(id){
    try{const result=await store.call('jobs.logs',{jobId:id});if(openId!==id)return;const box=drawer.querySelector('[data-log]');if(!box)return;const atEnd=box.scrollTop+box.clientHeight>=box.scrollHeight-8;
      // Only new lines are added, so they slide in instead of the whole log redrawing.
      const lines=(result.text||'还没有日志。').replace(/\n$/,'').split('\n'),shown=[...box.children].map(row=>row.textContent),same=shown.length<=lines.length&&shown.every((text,index)=>text===lines[index]);
      if(!same)box.replaceChildren();for(const text of lines.slice(same?shown.length:0)){const row=document.createElement('div');row.textContent=text;box.append(row);}if(atEnd)box.scrollTop=box.scrollHeight;}
    catch(error){if(openId===id){const box=drawer.querySelector('[data-log]');if(box){const row=document.createElement('div');row.textContent='日志暂时读不到：'+error.message;box.replaceChildren(row);}}}
  }
  function outputTarget(job){return {machine:job.machine,project:job.project,ownerId:job.ownerId||job.userId,area:'output',runId:job.id};}
  // A folder opens from the right and its parent comes back from the left; the list on show stays until the next one is there.
  async function loadOutputs(job,path='.',dir=0){
    const box=drawer.querySelector('[data-outputs]');if(!box)return;box.setAttribute('aria-busy','true');
    try{
      const result=await store.call('files.list',{...outputTarget(job),path});if(openId!==job.id)return;
      const entries=result.entries||[];
      const tier={archive:'归档盘',workspace:'工作盘'}[result.outputStorage];
      if(dir)arm({user:true,dir});patch(box,(tier?`<p class="jr-hint">${esc(job.project)} · ${esc(job.name)} · ${esc(tier)}</p>`:'')+(path!=='.'?`<div class="jr-file" data-key="up"><button type="button" class="jr-link" data-out-path="${esc(path.split('/').slice(0,-1).join('/')||'.')}" data-out-dir>← 上一级</button><span></span><span></span></div>`:'')+(entries.length?entries.map(entry=>{const full=path==='.'?entry.name:path+'/'+entry.name,dir=entry.type==='directory';return `<div class="jr-file" data-path="${esc(full)}"><button type="button" class="jr-link mono" data-out-path="${esc(full)}" ${dir?'data-out-dir':''}>${esc(entry.name)}${dir?'/':''}</button><span class="jr-s">${dir?'目录':bytes(entry.size)}</span><span class="jr-file-acts"><button type="button" class="jr-link" data-out-download="${esc(full)}" ${dir?'data-out-dir-download':''}>下载</button>${!dir&&ownResultJob(store,job)?`<button type="button" class="jr-link" data-out-copy="${esc(full)}">复制命令</button>`:''}${deletableResultJob(store,job)?`<button type="button" class="jr-link danger" data-out-delete="${esc(full)}" ${dir?'data-out-dir-delete':''}>删除</button>`:''}</span></div>`;}).join(''):'<p class="jr-hint">还没有输出。</p>'));
    }catch(error){if(openId===job.id)patch(box,'输出暂时读不到：'+esc(error.message));}finally{box.removeAttribute('aria-busy');}
  }
  async function loadDiagnostics(id){
    const box=drawer.querySelector('[data-diag]');if(!box)return;
    try{const result=await store.call('jobs.diagnostics',{jobId:id});if(openId===id)patch(box,diagnosticsHTML(result));}
    catch(error){if(openId===id)patch(box,'诊断暂时读不到：'+esc(error.message));}
  }
  async function loadNotes(id){
    const box=drawer.querySelector('[data-notes]');if(!box)return;
    try{const result=await store.call('community.notes.list',{limit:50});if(openId!==id)return;const notes=(result.notes||[]).filter(note=>note.jobId===id);
      patch(box,notes.length?notes.map(note=>`<div class="jr-note" data-key="${esc(note.id)}"><div class="jr-s">${esc(note.authorName||note.username||'成员')} · ${clock(note.createdAt)}</div><div>${esc(note.body)}</div></div>`).join(''):'<p class="jr-hint">还没有留言。</p>');}
    catch(error){if(openId===id)patch(box,'留言暂时读不到：'+esc(error.message));}
  }
  function loadTab(job){if(tab==='log')loadLog(job.id);if(tab==='out')loadOutputs(job);if(tab==='diag')loadDiagnostics(job.id);if(tab==='note')loadNotes(job.id);}
  const ownServer=job=>machines.some(machine=>machine.id===job.machine&&machine.borrowed!==true);
  function openJob(id,{from=STAGE_X[2]}={}){
    const job=store.jobs.find(item=>item.id===id);if(!job)return;openId=id;
    const r=rank(job);
    patch(drawer.querySelector('.jr-dr-title'),`<div class="jr-eyebrow mono">${esc(String(job.id).slice(0,8))} · ${ownServer(job)?`<button type="button" class="jr-see" data-see-server title="到算力页看这台服务器">${esc(shortServer(job.machine))}</button>`:esc(shortServer(job.machine))} · ${cardLabel(job)}${r!==null?' · P'+r:''}</div><div class="jr-dr-name">${esc(job.name||'训练')}</div><div class="jr-dr-meta"><span class="jr-chip ${dotClass(job)}">${esc(stateWord(job))}</span><span class="jr-hint">${esc(jobSubmitter(job,store.users))} · ${esc(job.project||'默认项目')}</span></div>`);
    patch(drawer.querySelector('.jr-dr-b'),drawerHTML(job));openDrawer();animateDrawer(job);flyTrack(from);loadTab(job);
    // The address names this task, so it can be shared or reopened.
    if(getPage?.()==='jobs'&&location.hash!=='#jobs/'+id)globalThis.history.replaceState(null,'','#jobs/'+id);
    clearInterval(logTimer);clearInterval(clockTimer);
    if(LIVE.includes(job.state))logTimer=setInterval(()=>{if(tab==='log'&&openId===id&&!document.hidden)loadLog(id);},3000);
    if(!endedJob(job))clockTimer=setInterval(()=>{const current=store.jobs.find(item=>item.id===id),t=drawer.querySelector('[data-tplus]'),wait=drawer.querySelector('[data-since]');if(current&&t)t.textContent=tplus(elapsedTraining(current))||'—';if(wait)wait.textContent=hms(Date.now()/1000-Number(wait.dataset.since));},1000);
  }

  // Submission sheet: project, command, cards, where, optional GPUs and priority.
  async function projectsFor(){
    const rows=[];await Promise.all(usableMachines(store).map(async machine=>{try{const result=await store.call('projects.list',{machine:machine.id});for(const p of result.projects||[])if(!p.archived)rows.push({machine:machine.id,project:p.project,ownerId:p.ownerId||p.userId,ownerName:p.ownerName||'',shared:p.shared===true});}catch{}}));
    return rows.sort((a,b)=>a.project.localeCompare(b.project)||a.machine.localeCompare(b.machine));
  }
  store.onAuthChange?.(()=>{if(sheet.classList.contains('on'))close();});
  // T−3, T−2, T−1, over the bottom bar. It only begins once the platform has taken the task, and runs while the list is being
  // read again, so it never stands between a press and the submission; any press or key ends it at once.
  function countdown(form,where){
    if(reducedMotion()||document.hidden||!sheet.classList.contains('on'))return null;
    return new Promise(done=>{
      const foot=form.querySelector('.jr-sh-foot'),board=document.createElement('div'),number=document.createElement('b'),said=document.createElement('span');board.className='jr-count';said.textContent='已提交 · '+where;board.append(said,number);foot.append(board);
      let left=3,timer=0;const end=()=>{clearTimeout(timer);removeEventListener('pointerdown',end,true);removeEventListener('keydown',end,true);done();};
      const next=()=>{if(!left||!form.isConnected)return end();number.textContent='T-'+left--;number.animate([{opacity:0,transform:'translateY(40%)'},{opacity:1,transform:'none',offset:.35},{opacity:1,transform:'none'}],{duration:220,easing:'cubic-bezier(.16,1,.3,1)'});timer=setTimeout(next,220);};
      addEventListener('pointerdown',end,true);addEventListener('keydown',end,true);next();
    });
  }
  // `pre` comes from a card on the resources page: that server, that card.
  async function openSheet(pre=null){
    if(!pre?.machine)pre=null;const me=store.principal?.userId,last=project();
    sheet.querySelector('.jr-sheet-in').innerHTML='<div class="jr-sh-head"><div><div class="jr-eyebrow">新建任务</div><div class="jr-sheet-title">读取项目…</div></div></div>';
    scrim.classList.add('on');sheet.classList.add('on');holdFocus(sheet);
    const options=await projectsFor(),mine=options.filter(p=>p.ownerId===me),list=mine.length?[...mine,...options.filter(p=>p.ownerId!==me)]:options;
    if(me!==store.principal?.userId||!sheet.classList.contains("on"))return;
    const remembered=list.find(p=>last&&p.machine===last.machine&&p.project===last.project&&p.ownerId===last.ownerId);
    const chosen=pre?(remembered?.machine===pre.machine?remembered:list.find(p=>p.machine===pre.machine&&p.ownerId===me)||list.find(p=>p.machine===pre.machine))||remembered||list[0]:remembered||list[0];
    // Two columns on a wide screen (01 the task, 02 the cards), one on a phone; the bottom bar says what will happen.
    arm();sheet.querySelector('.jr-sheet-in').innerHTML=`<form class="jr-sh" data-submit-form>
      <header class="jr-sh-head"><div><div class="jr-eyebrow">新建任务 · <span data-sheet-where>${chosen?esc(chosen.project)+' · '+esc(shortServer(chosen.machine)):''}</span></div><h2 class="jr-sheet-title">在 <span data-sheet-project>${esc(chosen?.project||'项目')}</span> 里训练</h2></div><button type="button" class="jr-x" data-sheet-x aria-label="关闭新建任务">✕</button></header>
      <div class="jr-sh-body">
        <section class="jr-sh-col" aria-labelledby="jr-sh-1"><div class="jr-rule"><h3 class="jr-rule-name" id="jr-sh-1">任务</h3></div>
          <div class="jr-field"><label for="jr-project">项目</label><select class="jr-input" id="jr-project" name="project">${list.map((p,i)=>`<option value="${i}" ${p===chosen?'selected':''}>${esc(p.project)} · ${esc(shortServer(p.machine))}${borrowedMachine(store,p.machine)?' · 其他团队（借用）':''}${(p.shared||p.ownerId!==me)&&projectOwnerText(p)?' · '+esc(projectOwnerText(p)):''}</option>`).join('')}</select></div>
          <div class="jr-field"><label for="jr-command">命令</label><textarea class="jr-input mono" id="jr-command" name="command" rows="3" required spellcheck="false">python train.py --data /datasets --output /outputs</textarea></div>
          <div class="jr-field"><label for="jr-output-storage">任务输出</label><select class="jr-input" id="jr-output-storage" name="outputStorage"><option value="workspace">工作盘 · 训练和频繁保存</option><option value="archive">归档盘 · 视频、批量结果（单盘沿用工作盘）</option></select></div>
          <div class="jr-pair cards"><div class="jr-field"><span class="jr-lab" id="jr-cards-l">卡数</span><div class="jr-cards-row"><div class="jr-stepper" data-pending="mission-144" role="group" aria-labelledby="jr-cards-l"><button type="button" data-step="-1" aria-label="减少">−</button><span data-cards>请选择</span><button type="button" data-step="1" aria-label="增加">+</button></div><button type="button" class="jr-toggle" data-half data-pending="mission-144" aria-pressed="false" hidden title="一个 MIG 切片：显存和算力与另一半互不影响，算 0.5 张额度；多卡、指定 GPU 请用整卡">半张卡</button><button type="button" class="jr-toggle" data-cpu data-pending="mission-144" aria-pressed="false" title="不用显卡，不占卡数额度">仅 CPU</button></div></div>
            <div class="jr-field"><label for="jr-where">放在哪</label><select class="jr-input" id="jr-where" name="where"><option value="current">项目所在的服务器</option><option value="auto">自动选择服务器</option></select></div></div>
        </section>
        <section class="jr-sh-col" aria-labelledby="jr-sh-2"><div class="jr-rule"><h3 class="jr-rule-name" id="jr-sh-2">指定 GPU（可选）</h3><span class="jr-rule-meta" data-gpu-meta></span></div>
          <div class="jr-field" data-gpu-field><div class="jr-gpus" data-pending="mission-144" role="group" aria-labelledby="jr-sh-2" data-gpus></div><div class="jr-gpu-legend" data-gpu-note></div></div>
          <div class="jr-pair"><div class="jr-field"><label for="jr-name">名字（可选，最多 64 个字）</label><input class="jr-input" id="jr-name" name="name" maxlength="64" placeholder="例如：消融 · 无 assignment"></div>
            <div class="jr-field"><label for="jr-priority">优先级</label><select class="jr-input" id="jr-priority" name="priority"><option value="normal">普通</option><option value="high">高</option><option value="idle">最低 · 可中断</option></select></div></div>
          ${store.data?.dingtalkTask?'<label class="ding-task"><input type="checkbox" name="notify-dingtalk">结束时在钉钉群通知我</label>':''}
          <div class="jr-hint" data-server-cap role="status" hidden></div>
          <p class="jr-hint" data-yield-note hidden>被打断后自动重排，从头运行；可能覆盖同名输出。</p>
        </section>
      </div>
      <footer class="jr-sh-foot"><p class="jr-error" data-submit-error hidden></p>
        <p class="jr-launch" aria-live="polite"><span class="jr-launch-k">提交前摘要</span><i class="jr-launch-dot" data-summary-tone aria-hidden="true"></i><span data-summary></span></p>
        <div class="jr-actions"><button type="button" class="jr-btn ghost" data-sheet-close>取消</button><button type="submit" disabled class="jr-btn primary"><span class="jr-btn-t" data-submit-label>提交</span><span aria-hidden="true">→</span></button></div></footer>
    </form>`;
    const form=sheet.querySelector('[data-submit-form]'),submit=form.querySelector('[type=submit]');
    const gpus=new Set(),plus=form.querySelector('[data-step="1"]');
    let cards=null,busy=false,retry=null;
    const current=()=>list[Number(form.project.value)];
    // The most cards follows the server: its own card count, or the largest opened server when placed automatically.
    const most=()=>form.where.value==='auto'?Math.max(1,...usableMachines(store).map(m=>Number(m.cards)||0)):Math.max(1,Number(machines.find(m=>m.id===current()?.machine)?.cards)||8);
    // A project on another team's server is borrowed: lowest priority, no choice to make.
    const borrowNote=()=>{const borrow=form.where.value!=='auto'&&borrowedMachine(store,current()?.machine),note=sheet.querySelector('[data-yield-note]');
      if(borrow)form.priority.value='idle';form.priority.disabled=borrow;note.hidden=!borrow&&form.priority.value!=='idle';
      note.textContent=borrow?BORROWED_NOTE:'被打断后自动重排，从头运行；可能覆盖同名输出。';};
    borrowNote();
    // Half a card (one MIG slice) only where a server offers slices; it is one slice, no GPU choice.
    const offersHalf=()=>{const hosts=store.data?.gpuq?.hosts||[],ids=form.where.value==='auto'?usableMachines(store).map(m=>m.id):[current()?.machine];
      return hosts.some(h=>ids.includes(h.id)&&offersSlices(h));};
    if(pre&&chosen?.machine===pre.machine&&Number.isSafeInteger(pre.gpu)&&pre.gpu>=0&&pre.gpu<most()){
      gpus.add(pre.gpu);cards=1;
    }
    const drawCount=()=>{
      const half=cards==='slice',button=form.querySelector('[data-half]');
      button.hidden=!offersHalf();button.setAttribute('aria-pressed',half);
      form.querySelector('[data-cpu]').setAttribute('aria-pressed',cards===0);
      form.querySelector('[data-cards]').textContent=half?'½':cards??'请选择';
      form.querySelector('[data-step="-1"]').disabled=half||!cards;
      plus.disabled=half;
    };
    // Each card says what is on it now and how full its memory is, read the same way as the resources page.
    // Automatic placement, CPU only and half a card name no GPU: the cards stay in view, greyed, with the reason.
    const WORD={free:'空闲',mine:'我的',used:'在用',split:'半卡',unknown:'未知'};let states=new Map();
    const check='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    const drawGpus=()=>{drawCount();const cpu=cards===0,half=cards==='slice',p=current(),machine=machines.find(m=>m.id===p?.machine),field=sheet.querySelector('[data-gpu-field]'),meta=sheet.querySelector('[data-gpu-meta]'),auto=form.where.value==='auto',off=auto||half||cpu;
      field.hidden=!machine;meta.textContent='';states=new Map();if(!machine)return;
      const user=store.users.find(row=>row.id===store.principal?.userId),view=resourceServerView(machine,{limits:user?.limits||{},snapshot:store.data?.gpuq,admin:store.principal?.role==='admin',production:store.production,maintenance:store.data?.operationalMaintenance});
      const mine=new Set(store.jobs.filter(job=>job.userId===store.principal?.userId).map(job=>job.id)),count={};
      meta.textContent=shortServer(machine.id)+' · 采样 '+clockS(view.checkedAt);
      patch(sheet.querySelector('[data-gpus]'),Array.from({length:machine.cards},(_,i)=>{const card=cardReading(view,i,mine),word=card.loans&&card.state!=='unknown'?(card.state==='split'?'半卡借用':'借用'):card.state==='free'&&view.maintenance?'空闲 · 暂停':WORD[card.state],memory=card.memory?`${card.memory.used.toFixed(1)} / ${card.memory.total.toFixed(1)} GiB`:'读数未知';states.set(i,card.reclaimable&&view.fresh?'reclaimable':card.state);count[card.state]=(count[card.state]||0)+1;
        const label=card.loans?card.loans.map(task=>borrowedText(task,borrowedReadings(view.host,task,i))).join('。'):`GPU ${i} · ${word}${card.who?' · '+card.who:''} · ${memory}`;
        return `<button type="button" class="jr-gpu jr-card s-${card.state}${card.lent?' s-lent':''}" data-gpu="${i}" aria-pressed="${!off&&gpus.has(i)}"${off?' disabled':''} aria-label="${esc(label)}"><span class="jr-card-i"><span>${String(i).padStart(2,'0')}</span><span class="jr-ck">${check}</span></span><span class="jr-card-w">${word}${card.who?`<span class="jr-who"> · ${esc(card.who)}</span>`:''}</span>${card.memory?tape(card.memory.used/card.memory.total,{label:'显存占用',dim:card.state!=='free'}):unknownTape('显存')}<span class="jr-card-m">${memory}</span></button>`;}).join(''));
      fillTapes(sheet.querySelector('[data-gpus]'));
      const legend=Object.keys(WORD).filter(key=>count[key]).map(key=>WORD[key]+' '+count[key]).join(' · ');
      const loans=loanLines(view),totals=loans?resourceTotals([view],{mine}):{},back=returnable(totals);
      const wait=count.used>(totals.reclaimable||0)||count.mine||count.unknown||count.split;
      const hint=wait?(loans?'。其他在用或未知的卡可能要排队。':'。指定在用或未知的卡会排队等待。'):'';
      const note=auto?'自动选择服务器时不能指定 GPU。':cpu?'仅 CPU 时不占显卡。':half?'半张卡由服务器分一个 MIG 切片，不指定 GPU。':legend+(back?' · '+back:'')+hint;
      patch(sheet.querySelector('[data-gpu-note]'),note+(loans?'<br>'+loans:''));};
    // One line of what will happen; it informs, it is not another step.
    const PRIORITY={normal:'普通优先级',high:'高优先级',idle:'最低优先级 · 可中断'};
    // A server under maintenance takes no new task: the line says so, the button stays (the server decides, as before).
    const summarize=()=>{const cpu=cards===0,half=cards==='slice',p=current(),auto=form.where.value==='auto',picked=auto||half||cpu?[]:[...gpus].sort((a,b)=>a-b),server=shortServer(p?.machine);
      const pause=store.data?.operationalMaintenance,global=!!pause?.global,paused=!!p&&(global||!auto&&!!maintenanceFor(pause,p.machine));
      const inUse=picked.filter(i=>!['free','unknown','reclaimable'].includes(states.get(i))),unread=picked.filter(i=>states.get(i)==='unknown');
      const what=cpu?'仅 CPU，不占卡数额度':half?'半张卡（一个 MIG 切片）':cards+' 张卡'+(picked.length?`（GPU ${picked.join('、')}）`:'');
      const back=picked.some(i=>states.get(i)==='reclaimable')?'。借用任务会立即让出':'';
      const wait=(inUse.length?`。GPU ${inUse.join('、')} 在用，提交后排队等待`:'')+(unread.length?`。GPU ${unread.join('、')} 读数未知，可能要排队`:'');
      sheet.querySelector('[data-summary]').textContent=cards===null?cardPrompt:!p?'':paused?(global?'平台维护中，暂不接新任务。等维护结束再提交。':`${server} 维护中，暂不接新任务。换一台服务器，或等维护结束再提交。`):`将提交到 ${auto?'自动选择的服务器':server} · ${what} · ${PRIORITY[form.priority.value]||PRIORITY.normal}${back}${wait}${back||wait?'。':''}`;
      const draft=p&&cards!==null?{...cardRequest(cards),machine:auto?'auto':p.machine,borrow:!auto&&borrowedMachine(store,p.machine),
        priority:form.priority.value,...(picked.length===cards?{placement:{gpuIndices:picked}}:{})}:null;
      showCapHint(form.querySelector('[data-server-cap]'),draft?draftMessage(store,draft):'');
      sheet.querySelector('[data-summary-tone]').className=cards===null?'jr-launch-dot':'jr-launch-dot '+(paused?'pause':wait?'queue':'run');
      // A long server name is cut short on a phone; the whole name stays in the tooltip and the summary.
      const label=p?'提交到 '+(auto?'自动选择':server):'提交';sheet.querySelector('[data-submit-label]').textContent=label;submit.title=label;
      submit.disabled=busy||cards===null;};
    drawGpus();summarize();
    const changed=()=>{retry=null;form.querySelector('[data-submit-error]').hidden=true;};
    form.addEventListener('input',changed);
    form.addEventListener('change',event=>{
      const name=event.target.name;
      if(name==='project'){
        sheet.querySelector('[data-sheet-project]').textContent=current()?.project||'项目';
        sheet.querySelector('[data-sheet-where]').textContent=current()?current().project+' · '+shortServer(current().machine):'';
      }
      if(name==='project'||name==='where'){
        if(name==='project'||gpus.size||cards==='slice'&&!offersHalf()||cards>most())cards=null;
        gpus.clear();drawGpus();
      }
      borrowNote();summarize();
    });
    form.addEventListener('keydown',event=>{
      if(cards===null&&event.key==='Enter'&&!event.isComposing&&event.target.matches('input')){
        event.preventDefault();plus.focus();
      }
    });
    form.addEventListener('click',event=>{
      const step=event.target.closest('[data-step]'),gpu=event.target.closest('[data-gpu]');
      const toggle=event.target.closest('[data-half],[data-cpu]');
      if(step&&!step.disabled){
        const value=Math.min(most(),(cards??0)+Number(step.dataset.step));
        if(value!==cards){
          const redraw=cards===0||value===0;
          cards=value;changed();if(cards===0)gpus.clear();
          if(redraw)drawGpus();else drawCount();
        }
      }
      if(toggle){
        const value=toggle.hasAttribute('data-half')?'slice':0;
        cards=cards===value?null:value;gpus.clear();changed();drawGpus();
      }
      if(gpu&&!gpu.disabled){
        const i=Number(gpu.dataset.gpu);gpus.has(i)?gpus.delete(i):gpus.add(i);
        gpu.setAttribute('aria-pressed',gpus.has(i));cards=gpus.size||null;changed();drawCount();
      }
      summarize();
      if(event.target.closest('[data-sheet-close],[data-sheet-x]'))close();
    });
    form.addEventListener('submit',async event=>{
      event.preventDefault();if(busy)return;if(cards===null){plus.focus();return;}const error=form.querySelector('[data-submit-error]');error.hidden=true;
      const p=current();if(!p){error.textContent=usableMachines(store).length?'请先在“项目”里新建一个项目。':noServerText;error.hidden=false;return;}
      if(gpus.size&&gpus.size!==cards){error.textContent=`指定了 ${gpus.size} 张 GPU，卡数是 ${cards}，请保持一致。`;error.hidden=false;return;}
      const where=form.where.value==='auto'?{machine:'auto',machineSelection:{mode:'auto'}}:{machine:p.machine};
      let placement=null;
      try{placement=gpus.size&&where.machine!=='auto'?placementFromForm({get:key=>key==='gpu-placement'?'fixed':key==='gpu-indices'?[...gpus].sort((a,b)=>a-b).join(','):null},cards,null,null,form.priority.value):null;}
      catch(problem){error.textContent=problem.message;error.hidden=false;return;}
      const borrow=where.machine!=='auto'&&borrowedMachine(store,p.machine);
      // A retry of the same draft reuses the original request, including its key.
      const args=retry??{...where,project:p.project,ownerId:p.ownerId,...cardRequest(cards),
        ...(form.elements.outputStorage.value==='archive'?{outputStorage:'archive'}:{}),
        ...(form.elements['notify-dingtalk']?.checked?{dingtalk:true}:{}),
        name:form.name.value.trim()||'train',priority:borrow?'idle':form.priority.value,argv:['/bin/bash','-c',form.command.value],key:crypto.randomUUID(),...(placement?{placement}:{}),...(borrow?{borrow:true}:{})};
      retry=args;busy=true;submit.disabled=true;const label=submit.innerHTML;submit.textContent='正在提交…';
      const button=submit.getBoundingClientRect(),from={x:button.left+button.width/2,y:button.top+button.height/2};
      try{const job=await store.call('jobs.submit',args);if(!form.isConnected||me!==store.principal?.userId)return;remember({machine:p.machine,project:p.project,ownerId:p.ownerId});await Promise.all([store.refresh().catch(()=>{}),countdown(form,where.machine==='auto'?'平台选服务器':shortServer(job?.machine||where.machine))]);if(!reducedMotion()){sheet.classList.add('lift');setTimeout(()=>sheet.classList.remove('lift'),450);}close();render();toast(capMessage(job,me)||'已提交，正在排队',{launch:true});if(!job?.id)return;
        // A light goes from the button to where the task now is: its row here, or its cards on the compute page. The detail waits for it, never longer.
        const sent={machine:job.machine||where.machine,gpus:where.machine==='auto'?[]:[...gpus],from,flight:null},dot=getPage()==='jobs'&&host.querySelector(`[data-job="${CSS.escape(job.id)}"] .jr-dot`);
        if(dot){bring(dot.closest('.jr-row'),{block:'nearest'});const box=settled(dot,()=>dot.getBoundingClientRect());sent.flight=flyLight(from,{x:box.left+box.width/2,y:box.top+box.height/2}).then(flown=>flown&&lightRow(job.id));}
        else document.dispatchEvent(new CustomEvent('sg-job-sent',{detail:sent}));
        await Promise.race([sent.flight,new Promise(done=>setTimeout(done,sent.flight&&!reducedMotion()?1000:0))]);setTimeout(()=>openJob(job.id),reducedMotion()?0:sent.flight?60:500);}
      catch(problem){error.textContent=problem.status&&problem.status<500?problem.message:'提交结果未知。请稍后在列表里查看；不改内容直接重试会沿用原编号，修改后会作为新任务提交。';error.hidden=false;}
      finally{busy=false;submit.disabled=cards===null;submit.innerHTML=label;}
    });
    // Once the sheet has settled, the command field takes focus, unless the visitor has already moved focus into the
    // sheet (a card, a field): a fixed timer must not pull focus away from where someone is working.
    setTimeout(()=>{const active=document.activeElement;if(form.isConnected&&(active===sheet||active===document.body||!active))form.command.focus();},200);
  }

  host.addEventListener('click',event=>{
    if(event.target.closest('[data-more]')){limit+=PAGE;renderRows();return;}
    const scopeButton=event.target.closest('[data-scope]');if(scopeButton){scope=scopeButton.dataset.scope;limit=PAGE;for(const b of host.querySelectorAll('[data-scope]'))b.setAttribute('aria-pressed',b===scopeButton);placePill();renderRows();return;}
    const row=event.target.closest('[data-job],[data-plan-job]');if(row){tab='log';openJob(row.dataset.job||row.dataset.planJob);return;}
    if(event.target.closest('[data-empty-new]'))openSheet();
  });
  $('.jr-search').addEventListener('input',event=>{search=event.target.value;limit=PAGE;renderRows();});
  // 本项目 follows the project open in the project room.
  document.addEventListener('gpuq-workspace-context',event=>{const {machine,project:name,ownerId}=event.detail||{};if(machine&&name)remember({machine,project:name,ownerId});});
  newButton.addEventListener('click',()=>openSheet());
  document.addEventListener('sg-new-job',event=>openSheet(event.detail));
  scrim.addEventListener('click',close);drawer.querySelector('.jr-x').addEventListener('click',close);
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!document.querySelector('dialog[open]')&&(drawer.classList.contains('on')||sheet.classList.contains('on')))close();});
  drawer.addEventListener('click',async event=>{
    const job=store.jobs.find(item=>item.id===openId);if(!job)return;
    if(event.target.closest('[data-copy-link]')){const link=new URL('#jobs/'+job.id,location.href).href;try{await navigator.clipboard.writeText(link);toast('已复制任务链接');}catch{toast(link);}return;}
    if(event.target.closest('[data-see-server]')){
      const detail={userId:store.principal?.userId,machine:job.machine,gpu:missionGPUs(job,store.data?.gpuq,machines)[0]?.index},go=()=>document.dispatchEvent(new CustomEvent('gpuq-open-resource',{detail}));
      close();if(getPage()==='resources')go();else{document.addEventListener('gpuq-route-entered',()=>setTimeout(go),{once:true});location.hash='#resources';}return;}
    const goTab=event.target.closest('[data-goto-tab]');if(goTab){const target=drawer.querySelector(`[role=tab][data-tab="${goTab.dataset.gotoTab}"]`);target?.click();target?.focus({preventScroll:true});bring(target?.closest('.jr-tabs'),{block:'start',behavior:reducedMotion()?'auto':'smooth'});return;}
    const tabButton=event.target.closest('[data-tab]');if(tabButton){tab=tabButton.dataset.tab;for(const b of drawer.querySelectorAll('[data-tab]'))b.setAttribute('aria-selected',b===tabButton);for(const pane of drawer.querySelectorAll('[data-pane]'))pane.hidden=pane.dataset.pane!==tab;placeTabs();loadTab(job);return;}
    const p=event.target.closest('[data-priority]');if(p&&p.getAttribute('aria-pressed')!=='true'){try{
      const result=await store.call('jobs.priority',{jobId:job.id,priority:p.dataset.priority});
      const actual=rank(result);
      toast(capMessage(result,store.principal.userId,{priority:true})||(actual===null?'调整结果未知，请按原编号查询。':'当前优先级 P'+actual));
      await store.refresh().catch(()=>{});render();
      if(openId===job.id&&actual!==null){
        for(const b of drawer.querySelectorAll('[data-priority]'))b.setAttribute('aria-pressed',b.dataset.priority==='P'+actual);
        placeSeg(drawer.querySelector('.jr-foot .jr-seg'));
      }
    }catch(error){toast(error.message);}return;}
    if(event.target.closest('[data-cancel]')){confirmSheet({title:'取消这个任务？',body:'占用的卡会马上释放，输出保留。',action:'取消任务',run:async()=>{await store.call('jobs.cancel',{jobId:job.id});toast('已请求取消，占用的卡会释放');await store.refresh().catch(()=>{});render();openJob(job.id);}});return;}
    const out=event.target.closest('[data-out-path]');if(out&&out.hasAttribute('data-out-dir')){loadOutputs(job,out.dataset.outPath,out.closest('[data-key=up]')?-1:1);return;}
    const copy=event.target.closest('[data-out-copy]');if(copy){try{await navigator.clipboard.writeText(resultPullCommand(job,copy.dataset.outCopy));toast('已复制下载命令，把 LOCAL_FILE 换成本地路径');}catch{toast(resultPullCommand(job,copy.dataset.outCopy));}return;}
    const remove=event.target.closest('[data-out-delete]');if(remove){if(!remove.dataset.confirm){remove.dataset.confirm='1';remove.textContent='确认删除';setTimeout(()=>{if(remove.isConnected){delete remove.dataset.confirm;remove.textContent='删除';}},4000);return;}
      try{await deleteJobOutputs(store,job,{path:remove.dataset.outDelete,recursive:remove.hasAttribute('data-out-dir-delete'),current:()=>openId===job.id});toast('已删除，7 天内可在项目回收站恢复');const parent=remove.dataset.outDelete.split('/').slice(0,-1).join('/')||'.';loadOutputs(job,parent);}catch(error){toast(error.message);}return;}
    const recover=event.target.closest('[data-recover]');if(recover){const box=drawer.querySelector('[data-recovery-result]'),buttons=drawer.querySelectorAll('[data-recover]');for(const b of buttons)b.disabled=true;patch(box,'<p class="jr-hint">查询中…</p>');
      try{const result=await store.call(recover.dataset.recover,{jobId:job.id});if(openId!==job.id)return;
        patch(box,recover.dataset.recover==='jobs.watch'?nativeObservationHTML(result.nativeObservation):recover.dataset.recover==='jobs.completion'?completionHTML(result)+nativeObservationHTML(result.nativeObservation):(result?.resourcesReleased===true?'<p>任务资源已收尾</p>':'<p class="jr-error">资源尚未收尾，请稍后再试。</p>')+(result?.completion?completionHTML(result.completion):''));}
      catch(error){if(openId===job.id)patch(box,`<p class="jr-error">${esc(recover.dataset.recover==='jobs.reconcile-resources'?'收尾结果未知：'+error.message+' 请先查询完成状态。':error.message)}</p>`);}
      finally{for(const b of buttons)b.disabled=false;}return;}
    if(event.target.closest('[data-notify]')){const enabled=job.notifications?.enabled!==true;try{await store.call('notifications.job',{jobId:job.id,enabled});toast(enabled?'Telegram 任务通知已开启':'Telegram 任务通知已关闭');await store.refresh().catch(()=>{});openJob(job.id);}catch(error){toast(error.message);}return;}
    const download=event.target.closest('[data-out-download]');if(download){try{toast('开始下载');await downloadBrowserPath((op,args)=>store.call(op,args),outputTarget(job),download.dataset.outDownload,{directory:download.hasAttribute('data-out-dir-download'),onRoute:toast});}catch(error){toast(error.message);}return;}
  });
  drawer.addEventListener('submit',async event=>{
    if(!event.target.matches('[data-note-form]'))return;event.preventDefault();const body=event.target.body.value.trim();if(!body)return;
    try{await store.call('community.notes.create',{body,jobId:openId,key:noteKey});noteKey=crypto.randomUUID();event.target.body.value='';loadNotes(openId);toast('留言已发布');}catch(error){toast(error.message);}
  });
  addEventListener('resize',()=>{placePill();placeTabs();});
  document.addEventListener('sg-open-job',event=>{const id=event.detail?.id;if(!id)return;if(!store.jobs.some(job=>job.id===id)){toast(`列表里没有任务 ${String(id).slice(0,8)}：可能已移进记录回收站，或在你没开通的服务器上。`);return;}tab='log';openJob(id);});

  function render(){
    const on=getPage()==='jobs'&&!!store.principal;newButton.hidden=!on&&!(getPage()==='resources'&&store.principal);history.sync(on);if(!on)return;
    renderRows();requestAnimationFrame(placePill);
    if(openId){const job=store.jobs.find(item=>item.id===openId);if(job){const chip=drawer.querySelector('.jr-chip');const from=Number(drawer.querySelector('.jr-sky')?.dataset.at);if(chip&&chip.textContent!==stateWord(job))openJob(openId,Number.isFinite(from)?{from}:{});
      else{
        refreshParts(job);beat(drawer);
        const selected=drawer.querySelector('[data-priority][aria-pressed=true]');
        if((selected&&selected.dataset.priority!=='P'+rank(job))||!!drawer.querySelector('[data-server-cap]')!==!!capLabel(job))openJob(openId);
      }}}
  }
  return render;
}
