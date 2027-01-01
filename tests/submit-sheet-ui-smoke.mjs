// New-task sheet (v2): two columns on a wide screen, full screen on a phone. Each card says what is on
// it and how full its memory is (unknown is hatched, never free); picking cards sets the count, a count
// changed by hand keeps the chosen cards and the submit check asks to keep them equal (as in S3); the
// count stops at the server's cards; the bottom line says what will be submitted, says when it will
// queue, and says when the server (or the whole platform) is under maintenance while the button stays usable. A free card on
// the resources page opens the same sheet with that card chosen. The submit call and its checks are unchanged.
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
const origin='https://submit-sheet.test',root=resolve(import.meta.dirname,'../dist'),temporary=await mkdtemp(join(tmpdir(),'submit-sheet-ui-'));
const shots=process.env.UI_SCREENSHOTS||temporary;await mkdir(shots,{recursive:true});
const machines=[{id:'node-a',cards:8,model:'Fixture 5090',memory:'32 GB'},{id:'node-b',cards:4,model:'Fixture 4090',memory:'24 GB'},{id:'node-c',cards:4,model:'Fixture 4090',memory:'24 GB'}];
const checkedAt=new Date().toISOString(),userId='member-a',mineJob='job-mine';
// node-a: 0–1 another member, 2 mine, 3 MIG, 4–6 free, 7 not reported (unknown).
const gpu=(index,{task=null,mig=false}={})=>({index,model:'Fixture 5090',memoryUsedMiB:task?16384:0,memoryTotalMiB:32768,utilization:task?60:0,processesAvailable:true,processes:task?[{pid:null,memoryUsedMiB:16384,task}]:[],...(mig?{mig:{enabled:true}}:{})});
const other={id:'job-other',source:'portal',name:'other-run',submitter:{name:'成员乙'}};
const hostA={id:'node-a',reachable:true,checkedAt,samplingStale:false,gpuq:{connected:true,health:'ok',jobs:[],schedulableIndices:[4,5,6]},tasks:[],disks:[],gpus:[gpu(0,{task:other}),gpu(1,{task:other}),gpu(2,{task:{id:mineJob,source:'portal',name:'mine-run'}}),gpu(3,{mig:true}),gpu(4),gpu(5),gpu(6)]};
const hostB={id:'node-b',reachable:true,checkedAt,samplingStale:false,gpuq:{connected:true,health:'ok',jobs:[],schedulableIndices:[0,1,2,3]},tasks:[],disks:[],gpus:[0,1,2,3].map(index=>gpu(index))};
const hostC={...hostB,id:'node-c'};
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
try{
 for(const width of [1440,390,320])for(const motion of ['reduce','no-preference']){
  const calls=[],errors=[];let loseCpuReply=true;
  const users=[{id:userId,username:'alice',name:'成员甲',role:'member',enabled:true,approvedAt:checkedAt,total:6,limits:{'node-a':4,'node-b':2,'node-c':2}}];
  const state={dingtalkTask:true,machines,users,jobs:[{id:mineJob,userId,username:'alice',name:'mine-run',machine:'node-a',project:'vision',cards:1,state:'RUNNING',createdAt:checkedAt}],executionEnabled:true,execution:{},operationalMaintenance:{global:null,machines:{'node-c':{reason:'更换风扇',since:checkedAt}}},gpuq:{stale:false,checkedAt,hosts:[hostA,hostB,hostC]}};
  const projects=machine=>[{project:'vision',ownerId:userId,ownerName:'成员甲',displayName:'视觉 '+machine,environmentMode:'oci',lifecycle:{state:'ACTIVE'}}];
  let masked=null;
  async function rpc(op,args){
   if(op.startsWith('notifications.dingtalk.')){
    if(op.endsWith('.set'))masked='•••• '+args.mobile.slice(-4);
    if(op.endsWith('.delete'))masked=null;
    return {available:true,masked};
   }
   calls.push({op,args});
   if(op==='state')return {principal:{userId,username:'alice',role:'member'},state};
   if(op==='projects.list')return {projects:projects(args.machine),environmentModes:['oci']};
   if(op==='projects.status')return projects(args.machine)[0];
   if(op==='projects.catalog')return {groups:[]};
   if(op==='projects.retire.list')return {items:[]};
   if(op==='datasets.list')return {datasets:[]};
   if(op==='storage.snapshot')return {machines:[]};
   if(op==='cloud.info')return {aliyunConnected:false,backend:'aliyun',managedExternally:false,disabled:false,status:'disconnected'};
   if(op==='cloud.import.list')return {imports:[]};
   if(op==='transfers.list')return {transfers:[],nextCursor:null};
   if(op==='jobs.priority'){
    const job=state.jobs.find(j=>j.id===args.jobId);
    job.schedulerPriority=Number(args.priority.slice(1));
    return {...job,serverCapPreview:{limit:4,used:4,limited:true}};
   }
   if(op==='jobs.logs')return {text:''};
   if(op==='jobs.submit'&&state.operationalMaintenance.global)throw Object.assign(Error('平台维护中，暂不接新任务。'),{status:409});
   if(op==='jobs.submit'&&args.machine==='node-c')throw Object.assign(Error('机器维护状态已改变；未提交训练。'),{status:409});
   if(op==='jobs.submit'&&args.cards===0&&loseCpuReply){loseCpuReply=false;throw Object.assign(Error('reply lost'),{status:503});}
   if(op==='jobs.submit')return {id:'job-new',state:'PENDING',key:args.key};
   throw Object.assign(Error('Unexpected RPC '+op),{status:404});
  }
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:motion}),page=await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.stack));
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
   if(url.pathname==='/'){let html=await readFile(join(root,'index.html'),'utf8');html=html.replace('globalThis.GPUQ_LOCAL_API=false;','globalThis.GPUQ_LOCAL_API=true;').replace('<head>','<head><script>window.GPUQ_PRODUCTION=true;window.GPUQ_HAS_SESSION=true;</script>');return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':"style-src 'self'"},body:html});}
   if(url.pathname==='/machines.js')return route.fulfill({contentType:'text/javascript',body:'export const MACHINES='+JSON.stringify(machines)});
   if(url.pathname.startsWith('/api/')){const body=request.postDataJSON();try{const result=await rpc(body.operation,body.args||{});return route.fulfill({contentType:'application/json',body:JSON.stringify(body.operation==='state'?result:{ok:true,result})});}catch(error){return route.fulfill({status:error.status||500,contentType:'application/json',body:JSON.stringify({error:error.message})});}}
   const path=resolve(root,'.'+url.pathname);if(!path.startsWith(root+'/'))return route.abort();
   try{return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});}catch{return route.fulfill({status:404,body:''});}
  });
  const sheet=page.locator('.jr-sheet.on'),chip=i=>sheet.locator(`[data-gpu="${i}"]`),summary=()=>sheet.locator('[data-summary]').textContent(),tone=()=>sheet.locator('[data-summary-tone]').getAttribute('class');
  const count=()=>sheet.locator('[data-cards]').textContent(),pressed=()=>sheet.locator('[data-gpu][aria-pressed=true]').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.gpu)));
  const submit=sheet.locator('.jr-actions [type=submit]'),error=sheet.locator('[data-submit-error]');
  const noSideways=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&[...document.querySelectorAll('.jr-sheet.on,.jr-sheet.on .jr-sh-body,.jr-sheet.on .jr-card')].every(node=>node.scrollWidth<=node.clientWidth+1)),'no sideways scroll at '+width);
  // The clock runs normally; it is held only below, to place the sheet's 200 ms focus timer deterministically.
  await page.clock.install();
  await page.goto(origin);await page.locator('[data-nav=resources][aria-current=page]').waitFor();
  await page.locator('#account-menu-toggle').click();await page.locator('#ding-settings').click();
  const contact=page.locator('.ding-contact[open]'),mobile=contact.locator('[name=mobile]');
  await contact.getByText('未开启 @。').waitFor();
  assert.equal(await contact.locator('[data-export]').isDisabled(),true);
  await mobile.fill('+12025550123');await contact.locator('[type=submit]').click();
  await contact.getByText('已保存 •••• 0123').waitFor();assert.equal(await mobile.inputValue(),'');
  assert.ok(await contact.evaluate(node=>node.scrollWidth<=node.clientWidth));
  await contact.locator('[data-delete]').click();await contact.getByText('未开启 @。').waitFor();
  await page.keyboard.press('Escape');await contact.waitFor({state:'hidden'});
  // A free card on the resources page starts a task on that card.
  await page.locator('[data-resource-machine="node-a"] .resource-tower[data-resource-card="5"]').click();
  await page.locator('#resource-detail [data-new-job-server="node-a"][data-new-job-gpu="5"]').click();
  await sheet.locator('[data-gpus] [data-gpu]').first().waitFor();
  assert.deepEqual(await pressed(),[5]);assert.equal(await count(),'1');
  // Each card: what is on it, whose, and its memory, read the same way as the resources page.
  assert.deepEqual(await sheet.locator('[data-gpus] [data-gpu]').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),
    ['GPU 0 · 在用 · 成员乙 · 16.0 / 32.0 GiB','GPU 1 · 在用 · 成员乙 · 16.0 / 32.0 GiB','GPU 2 · 我的 · 16.0 / 32.0 GiB','GPU 3 · 半卡 · 0.0 / 32.0 GiB',
     'GPU 4 · 空闲 · 0.0 / 32.0 GiB','GPU 5 · 空闲 · 0.0 / 32.0 GiB','GPU 6 · 空闲 · 0.0 / 32.0 GiB','GPU 7 · 未知 · 读数未知']);
  assert.equal(await sheet.locator('.jr-gpu-legend').textContent(),'空闲 3 · 我的 1 · 在用 2 · 半卡 1 · 未知 1。指定在用或未知的卡会排队等待。');
  // A card without a reading is hatched and says 「未知」: never drawn as free.
  const unknown=await chip(7).evaluate(node=>({text:node.innerText,cls:node.className,hatch:getComputedStyle(node).backgroundImage,tape:!!node.querySelector('.jr-tape.unknown')}));
  assert.match(unknown.text,/未知[\s\S]*读数未知/);assert.doesNotMatch(unknown.text,/空闲/);assert.match(unknown.cls,/s-unknown/);assert.match(unknown.hatch,/repeating-linear-gradient/);assert.equal(unknown.tape,true);
  assert.equal(await sheet.locator('.jr-card.s-free').count(),3);
  assert.equal(await summary(),'将提交到 node-a · 1 张卡（GPU 5） · 普通优先级');assert.match(await tone(),/\brun\b/);
  assert.equal(await sheet.locator('[data-submit-label]').textContent(),'提交到 node-a');
  await sheet.evaluate(node=>Promise.all(node.getAnimations().map(motion=>motion.finished.catch(()=>{}))));
  // Layout: two columns side by side on a wide screen; a full-screen single column on a phone; the buttons always on screen.
  const [first,second]=await sheet.locator('.jr-sh-col').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
  if(width>=1440)assert.ok(second.left>=first.right-1&&Math.abs(second.top-first.top)<1,'two columns at '+width);
  else{assert.ok(second.top>=first.bottom-1,'one column at '+width);const box=await sheet.boundingBox();assert.ok(box.x===0&&box.width===width,'full screen at '+width);}
  if(width<760)assert.deepEqual(await sheet.locator('.jr-card').evaluateAll(nodes=>[...new Set(nodes.map(node=>Math.round(node.getBoundingClientRect().top)))].length),2,'cards 4×2 at '+width);
  const button=await submit.boundingBox();assert.ok(button&&button.y+button.height<=900,'submit on screen at '+width);
  // Touch targets: cards, stepper, toggles, fields, close and the bottom buttons.
  for(const box of await sheet.locator('[data-gpu],[data-step],.jr-toggle:not([hidden]),.jr-input,.jr-x,.jr-actions .jr-btn').evaluateAll(nodes=>nodes.map(node=>({name:node.dataset.gpu??node.id??node.className,...node.getBoundingClientRect().toJSON()}))))
    assert.ok(Math.round(box.width)>=44&&Math.round(box.height)>=44,'touch target '+JSON.stringify(box));
  // Focus is visible on fields and on cards when reached by keyboard.
  await page.keyboard.press('Shift');
  for(const target of ['#jr-command','#jr-project','[data-gpu="4"]']){await sheet.locator(target).focus();
    const ring=await sheet.locator(target).evaluate(node=>({visible:node.matches(':focus-visible'),style:getComputedStyle(node).outlineStyle,width:parseFloat(getComputedStyle(node).outlineWidth)}));
    assert.deepEqual([ring.visible,ring.style,ring.width>=2],[true,'solid',true],'focus ring on '+target+' '+JSON.stringify(ring));}
  // Motion: only transform and opacity move, and nothing moves when the system asks for less motion.
  const moves=await page.evaluate(()=>[...document.querySelectorAll('.jr-sheet.on,.jr-sheet.on *')].flatMap(node=>[getComputedStyle(node),getComputedStyle(node,'::after')]).filter(style=>style.transitionDuration.split(',').some(value=>parseFloat(value)>0)).flatMap(style=>style.transitionProperty.split(',').map(value=>value.trim())));
  if(motion==='reduce')assert.deepEqual(moves,[],'reduced motion: no transitions');
  else{assert.ok(moves.length>0,'transitions present');assert.deepEqual([...new Set(moves)].filter(name=>!['transform','scale','opacity','visibility'].includes(name)),[],'only transform/opacity move');}
  for(const target of ['#jr-command','#jr-project','#jr-output-storage','.jr-actions .jr-btn.ghost','.jr-actions .jr-btn.primary'])
    assert.equal(await sheet.locator(target).evaluate(n=>getComputedStyle(n).borderRadius),'2px',target);
  // No corner over 3px (the radius tokens' cap; only the status dot is round) and no blur on the sheet or behind it.
  assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('.jr-sheet.on,.jr-sheet.on *:not(.jr-launch-dot)')].filter(node=>{const style=getComputedStyle(node);
    return ['borderTopLeftRadius','borderTopRightRadius','borderBottomLeftRadius','borderBottomRightRadius'].some(key=>parseFloat(style[key])>3);}).map(node=>node.className)),[],'radii at most 3px');
  assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('.jr-sheet.on,.jr-sheet.on *,.jr-scrim.on')].map(node=>getComputedStyle(node)).filter(style=>/blur/.test(style.backdropFilter+style.filter)).length),0,'no blur');
  await noSideways();
  // Picking cards sets the count; a busy card is said to queue, an unknown one may queue.
  await chip(6).click();assert.equal(await count(),'2');
  await chip(0).click();assert.equal(await count(),'3');
  assert.equal(await summary(),'将提交到 node-a · 3 张卡（GPU 0、5、6） · 普通优先级。GPU 0 在用，提交后排队等待。');assert.match(await tone(),/\bqueue\b/);
  await chip(7).click();assert.match(await summary(),/GPU 7 读数未知，可能要排队。$/);
  await page.screenshot({path:join(shots,`submit-sheet-${width}-${motion}.png`),animations:'disabled'});
  const notify=sheet.getByLabel('结束时在钉钉群通知我');
  assert.equal(await notify.isChecked(),false);
  await notify.focus();await page.keyboard.press('Space');assert.equal(await notify.isChecked(),true);
  await chip(7).click();await chip(0).click();assert.deepEqual(await pressed(),[5,6]);
  // ⚑1 as in S3: a count changed by hand keeps the chosen cards, and the submit check asks to keep them equal.
  await sheet.locator('[data-step="1"]').click();assert.equal(await count(),'3');assert.deepEqual(await pressed(),[5,6]);
  await submit.click();await error.waitFor();assert.equal(await error.textContent(),'指定了 2 张 GPU，卡数是 3，请保持一致。');
  assert.equal(calls.some(call=>call.op==='jobs.submit'),false);
  assert.equal(await sheet.locator('#jr-output-storage').inputValue(),'workspace');
  await sheet.locator('#jr-output-storage').selectOption('archive');
  await sheet.locator('[data-step="-1"]').click();await submit.click();
  // The countdown stands for an accepted task: it comes after the submission, and not at all with reduced motion.
  if(motion!=='reduce'){await sheet.locator('.jr-count').waitFor();assert.equal(calls.filter(call=>call.op==='jobs.submit').length,1);}
  await page.waitForFunction(()=>!document.querySelector('.jr-sheet.on'));if(motion==='reduce')assert.equal(await page.locator('.jr-count').count(),0);
  const sent=calls.find(call=>call.op==='jobs.submit').args;
  assert.equal(sent.outputStorage,'archive');
  assert.equal(sent.dingtalk,true);assert.equal(sent.machine,'node-a');assert.equal(sent.cards,2);assert.match(JSON.stringify(sent.placement),/5.*6/);
  // Focus stays where the visitor put it: a card reached by keyboard before the sheet's 200 ms settle timer fires is
  // still focused, with its ring, after the timer (the timer only focuses the command when nothing in the sheet has focus).
  await page.goto(origin+'/#jobs');await page.locator('#jobs-new').waitFor();
  await page.clock.pauseAt(await page.evaluate(()=>Date.now()+1000));
  await page.locator('#jobs-new').click();await sheet.locator('[data-gpus] [data-gpu]').first().waitFor();
  await page.keyboard.press('Shift');await chip(4).focus();
  const held=async()=>page.evaluate(()=>{const node=document.activeElement;return {gpu:node?.dataset?.gpu??null,id:node?.id||null,visible:!!node?.matches(':focus-visible'),style:node?getComputedStyle(node).outlineStyle:null,width:node?parseFloat(getComputedStyle(node).outlineWidth):0};});
  const before=await held();assert.deepEqual([before.gpu,before.visible,before.style,before.width>=2],['4',true,'solid',true],'card focused before the timer '+JSON.stringify(before));
  await page.clock.runFor(300);
  const after=await held();assert.deepEqual([after.gpu,after.visible,after.style,after.width>=2],['4',true,'solid',true],'card keeps focus after the settle timer '+JSON.stringify(after));
  await page.clock.resume();
  const plus=sheet.locator('[data-step="1"]'),minus=sheet.locator('[data-step="-1"]'),cpu=sheet.locator('[data-cpu]');
  const empty=async()=>{
    assert.equal(await summary(),'请选择仅 CPU、半张卡或卡数');
    assert.equal(await tone(),'jr-launch-dot');
    assert.equal(await count(),'请选择');assert.equal(await submit.isDisabled(),true);
    assert.deepEqual(await submit.evaluate(node=>{
      const s=getComputedStyle(node);
      return [s.opacity,s.color,s.backgroundColor,s.transform,node.offsetHeight];
    }),['1','rgb(95, 97, 103)','rgb(24, 24, 28)','none',44]);
    assert.equal(await minus.isDisabled(),true);assert.deepEqual(await pressed(),[]);
  };
  await empty();await noSideways();
  assert.equal(await notify.isVisible(),true);assert.equal(await notify.isChecked(),false);
  await notify.check();await empty();
  await notify.uncheck();await empty();
  assert.deepEqual(await sheet.locator('[data-pending="mission-144"]').evaluateAll(nodes=>nodes.map(n=>n.className)),
    ['jr-stepper','jr-toggle','jr-toggle','jr-gpus']);
  const submittedBefore=calls.filter(c=>c.op==='jobs.submit').length;
  await sheet.locator('#jr-name').press('Enter');
  assert.equal(await plus.evaluate(n=>n===document.activeElement),true);
  assert.equal(calls.filter(c=>c.op==='jobs.submit').length,submittedBefore);
  await page.keyboard.press('Enter');assert.equal(await count(),'1');assert.equal(await submit.isEnabled(),true);
  await minus.click();assert.equal(await count(),'0');assert.equal(await cpu.getAttribute('aria-pressed'),'true');
  await cpu.click();await empty();
  await chip(0).click();assert.deepEqual(await pressed(),[0]);assert.equal(await count(),'1');
  await chip(0).click();await empty();
  await chip(2).click();await cpu.click();assert.deepEqual(await pressed(),[]);
  assert.match(await summary(),/仅 CPU，不占卡数额度/);
  await cpu.click();await empty();await chip(0).click();
  // Placed automatically, the cards stay in view but cannot be named.
  await sheet.locator('[name=where]').selectOption('auto');await empty();
  assert.equal(await sheet.locator('[data-gpu]:not([disabled])').count(),0);assert.equal(await sheet.locator('.jr-gpu-legend').textContent(),'自动选择服务器时不能指定 GPU。');
  assert.equal(await sheet.locator('[data-submit-label]').textContent(),'提交到 自动选择');
  await sheet.locator('[name=where]').selectOption('current');
  // The count stops at the server's own cards.
  const option=name=>sheet.locator('[name=project] option',{hasText:name}).getAttribute('value');
  await sheet.locator('[name=project]').selectOption(await option('node-b'));
  for(let i=0;i<6;i++)await sheet.locator('[data-step="1"]').click();
  assert.equal(await count(),'4');assert.match(await summary(),/^将提交到 node-b · 4 张卡 · 普通优先级$/);
  // ⚑2 not approved: a server under maintenance is named in the bottom line; nothing is blocked here, the server decides.
  await sheet.locator('[name=project]').selectOption(await option('node-c'));await empty();await plus.click();
  assert.equal(await summary(),'node-c 维护中，暂不接新任务。换一台服务器，或等维护结束再提交。');assert.match(await tone(),/\bpause\b/);
  assert.equal(await submit.isDisabled(),false);assert.equal(await sheet.locator('[data-gpu]:not([disabled])').count(),4);
  assert.equal(await chip(0).getAttribute('aria-label'),'GPU 0 · 空闲 · 暂停 · 0.0 / 32.0 GiB','a free card on a server under maintenance says it is paused, as on the resources page');
  await noSideways();await page.screenshot({path:join(shots,`submit-sheet-maintenance-${width}-${motion}.png`),animations:'disabled'});
  await submit.click();await error.filter({hasText:'机器维护状态已改变'}).waitFor();
  assert.equal(calls.filter(call=>call.op==='jobs.submit').at(-1).args.machine,'node-c');
  // The close button in the head closes the sheet, as 取消 and Esc do.
  await sheet.locator('[data-sheet-x]').click();await page.waitForFunction(()=>!document.querySelector('.jr-sheet.on'));
  // Platform-wide maintenance: the bottom line says so whichever server is picked; the button stays usable and the
  // request still goes to the server, which answers (nothing is blocked on this side).
  state.operationalMaintenance.global={reason:'示例平台升级',since:checkedAt};
  await page.reload();await page.locator('#jobs-new').click();await sheet.locator('[data-gpus] [data-gpu]').first().waitFor();
  await sheet.locator('[name=project]').selectOption(await option('node-a'));await empty();await plus.click();
  assert.equal(await summary(),'平台维护中，暂不接新任务。等维护结束再提交。');assert.match(await tone(),/\bpause\b/);
  assert.equal(await submit.isDisabled(),false);assert.ok(await sheet.locator('[data-gpu]:not([disabled])').count()>0);
  const submitted=calls.filter(call=>call.op==='jobs.submit').length;
  await submit.click();await error.filter({hasText:'平台维护中'}).waitFor();
  assert.equal(calls.filter(call=>call.op==='jobs.submit').length,submitted+1);assert.equal(calls.filter(call=>call.op==='jobs.submit').at(-1).args.machine,'node-a');
  await noSideways();await page.screenshot({path:join(shots,`submit-sheet-global-maintenance-${width}-${motion}.png`),animations:'disabled'});
  await sheet.locator('[data-sheet-x]').click();await page.waitForFunction(()=>!document.querySelector('.jr-sheet.on'));
  state.operationalMaintenance.global=null;
  await page.reload();await page.locator('#jobs-new').click();await cpu.waitFor();await empty();
  await cpu.scrollIntoViewIfNeeded();await noSideways();
  if(process.env.UI_SCREENSHOTS)await page.screenshot({path:join(shots,'unselected-'+width+'-'+motion+'.png'),animations:'disabled'});
  await cpu.click();await submit.click();await error.filter({hasText:'提交结果未知'}).waitFor();assert.equal(await sheet.locator('.jr-count').count(),0);
  await submit.click();await sheet.waitFor({state:'hidden'});
  const attempts=calls.filter(c=>c.op==='jobs.submit').slice(-2);
  assert.deepEqual(attempts[0].args,attempts[1].args);assert.equal(attempts[0].args.dingtalk,undefined);
  assert.equal(attempts[0].args.cards,0);assert.equal(attempts[0].args.cpuOnly,true);
  assert.equal(attempts[0].args.placement,undefined);assert.equal(attempts[0].args.slice,undefined);
  assert.notEqual(attempts[0].args.key,sent.key);
  await page.reload();await page.locator('#jobs-new').waitFor();
  await page.evaluate(()=>document.dispatchEvent(new CustomEvent('sg-new-job',{detail:{machine:'node-a',gpu:0}})));
  await chip(0).waitFor();assert.deepEqual(await pressed(),[0]);assert.equal(await count(),'1');
  // The first PR also runs against older nodes. Forecasts carry no active cap label.
  state.execution.serverCardLimit=4;
  Object.assign(users[0],{total:8,limits:{'node-a':8,'node-b':4,'node-c':4}});
  state.jobs[0].cards=4;
  hostA.gpuq.observeOnly=hostB.gpuq.observeOnly=false;
  const limited={...state.jobs[0],id:'job-capped',state:'RUNNING',restartPolicy:'never',nodeJobId:'Jlimited',cards:1,schedulerPriority:0,
    serverCap:{limit:4,limited:true,used:4,requestedPriority:2,idle:false}};
  const waiting={...state.jobs[0],id:'job-waiting',state:'PENDING',nodeJobId:'Jwaiting',cards:1,schedulerPriority:2};
  state.jobs.push(limited,waiting);
  await page.reload();await page.locator('#jobs-new').click();await plus.click();
  const hint=sheet.locator('[data-server-cap]');
  assert.match(await hint.innerText(),/已用 4 张.*预计整项最低 P0.*换机建议.*\n被打断后按原编号自动排队，轮到且有空卡时从头重跑，可能覆盖同名输出/);
  await hint.locator('summary').focus();await page.keyboard.press('Enter');
  assert.match(await hint.innerText(),/已正常占用 4 张.*预计按最低 P0.*被打断后按原编号自动排队，轮到且有空卡时从头重跑，可能覆盖同名输出.*node-b/);
  assert.match(await hint.innerText(),/新的正常任务可能要等它结束/);
  assert.doesNotMatch(await hint.innerText(),/node-c/);
  await noSideways();
  for(let i=0;i<4;i++)await plus.click();
  assert.match(await hint.innerText(),/单项最少超过 4 张，保留原策略/);
  assert.doesNotMatch(await hint.innerText(),/P0/);
  await cpu.click();assert.equal(await hint.isVisible(),false);
  await sheet.locator('[data-sheet-x]').click();
  const cappedRow=page.locator('[data-job="job-capped"]');
  await cappedRow.getByText('本机超额 · P0').waitFor();
  await page.locator('[data-job="job-waiting"]').click();
  await page.locator('[data-priority="P3"]').click();
  await page.getByText(/已记下 P3.*预计按最低 P0/).first().waitFor();
  // The confirmation text shows first; the button follows with the refreshed task.
  await page.locator('[data-priority="P3"][aria-pressed="true"]').waitFor();
  assert.equal(waiting.schedulerPriority,3);
  await page.keyboard.press('Escape');
  await cappedRow.click();
  await page.locator('[data-server-cap]').filter({hasText:'被打断后不会自动重排'}).waitFor();
  await noSideways();
  assert.deepEqual(errors,[]);await context.close();console.log('submit sheet '+width+' '+motion+' PASS');
 }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
