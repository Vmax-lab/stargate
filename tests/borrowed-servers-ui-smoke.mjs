// Our administrators borrow another team's server just by picking it: it is grouped
// apart, work there is sent as borrowed at the lowest priority, and it is labelled.
// The compute page leaves that server out entirely (owner, 12-17), so does the data page, and it stands on no page's horizon
// (owner, 12-23). Nothing leads to it there: its datasets are managed with gpuctl.
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
const origin='https://borrowed-servers.test',root=resolve(import.meta.dirname,'../dist'),temporary=await mkdtemp(join(tmpdir(),'borrowed-servers-ui-'));
const shots=process.env.UI_SCREENSHOTS||temporary;await mkdir(shots,{recursive:true});
const own={id:'node-5090',cards:8,model:'Fixture 5090',memory:'32 GB'},team={id:'team-6000d',cards:4,model:'Fixture 6000D',memory:'96 GB'};
const checkedAt='2026-12-05T10:00:00.000Z',userId='admin-a',TiB=1024**4;
const host=machine=>({id:machine.id,reachable:true,checkedAt,samplingStale:false,gpuq:{connected:true,health:'ok',jobs:[],schedulableIndices:machine===own?Array.from({length:machine.cards},(_,i)=>i):[0]},tasks:[],disks:[],
  gpus:Array.from({length:machine.cards},(_,index)=>({index,model:machine.model,memoryUsedMiB:0,memoryTotalMiB:32768,utilization:0,processesAvailable:true,processes:[]}))});
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
const until=async(check,label)=>{for(let i=0;i<100&&!check();i++)await new Promise(resolve=>setTimeout(resolve,100));assert.ok(check(),label);};
const palette=async(page,command)=>{if(!await page.locator('#mission-control[open]').count())await page.keyboard.press('Control+k');await page.locator('#palette-status').filter({hasText:'Enter 打开'}).waitFor();await page.locator('#control-command').fill(command);await page.keyboard.press('Enter');};
const noScroll=async page=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'no horizontal scroll');
try{
 for(const width of [1440,390,320]){
  const calls=[],errors=[];
  const users=[{id:userId,username:'admin',name:'管理员',role:'admin',enabled:true,approvedAt:checkedAt,total:12,limits:{[own.id]:8,[team.id]:4}}];
  // A borrowed GPU terminal whose card the team took back; the terminal stays open.
  const kept={id:'44444444-4444-4444-8444-444444444444',key:'55555555-5555-4555-8555-555555555555',machine:team.id,project:'vision',userId,ownerId:userId,username:'admin',
    name:'gpu-shell',cards:1,state:'RUNNING',interactive:true,borrow:true,createdAt:checkedAt,schedulerPriority:0,latestAttempt:{id:'A1',ordinal:1,state:'RUNNING',gpusReturned:true}};
  // GPU 3 of the team's server is handed to the platform as two half cards (MIG slices).
  const split=host(team);split.gpus[3].mig={enabled:true,instances:2};
  split.gpuq={...split.gpuq,capabilities:['mig-slice-v1'],migSlices:[3,3].map(card=>({card,memoryTotalMiB:42375,memoryUsedMiB:0,jobId:null,state:'free'}))};
  const state={machines:[own,{...team,borrowed:true}],users,jobs:[kept],executionEnabled:true,execution:{},operationalMaintenance:{global:null,machines:{}},gpuq:{stale:false,checkedAt,hosts:[host(own),split]}};
  const projects=machine=>[{project:'vision',ownerId:userId,ownerName:'管理员',displayName:'视觉 '+machine,environmentMode:'oci',lifecycle:{state:'ACTIVE'}}];
  async function rpc(op,args){
   calls.push({op,args});
   if(op==='state')return {principal:{userId,username:'admin',role:'admin'},state};
   if(op==='projects.list')return {projects:projects(args.machine),environmentModes:['oci']};
   if(op==='projects.status')return projects(args.machine)[0];
   if(op==='projects.catalog')return {groups:[]};
   if(op==='projects.retire.list')return {items:[]};
   if(op==='datasets.list')return {datasets:[{dataset:'found-'+args.machine,size:5000}]};
   if(op==='storage.snapshot')return {machines:[{machine:args.machine,refreshing:false,quota:{volumes:['workspace','datasets'].map(kind=>({kind,usedBytes:2*TiB,availableBytes:6*TiB,totalBytes:8*TiB,media:'hdd'}))},projects:{projects:[],complete:true},datasets:{datasets:[{dataset:'shared',size:5000,ownerName:'管理员'}],complete:true}}]};
   if(op==='files.list')return {entries:[{name:'sample.bin',type:'file',size:3}],hasMore:false};
   if(op==='invites.list')return {invites:[],code:'fixture'};
   if(op==='cloud.info')return {aliyunConnected:false,backend:'aliyun',managedExternally:false,disabled:false,status:'disconnected'};
   if(op==='cloud.import.list')return {imports:[]};
   if(op==='transfers.list')return {transfers:[{id:'copy-1',kind:'copy',state:'RUNNING',from:own.id,machine:team.id,name:'shared',result:{bytes:2,totalBytes:8}}],nextCursor:null};
   if(op==='jobs.submit'){
    const job={...args,id:'33333333-3333-4333-8333-333333333333',userId,username:'admin',state:'PENDING',createdAt:checkedAt,schedulerPriority:0};
    state.jobs=[job,kept];return job;
   }
   throw Object.assign(Error('Unexpected RPC '+op),{status:404});
  }
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.stack));
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
   if(url.pathname==='/'){let html=await readFile(join(root,'index.html'),'utf8');html=html.replace('globalThis.GPUQ_LOCAL_API=false;','globalThis.GPUQ_LOCAL_API=true;').replace('<head>','<head><script>window.GPUQ_PRODUCTION=true;window.GPUQ_HAS_SESSION=true;</script>');return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':"style-src 'self'"},body:html});}
   if(url.pathname==='/machines.js')return route.fulfill({contentType:'text/javascript',body:'export const MACHINES='+JSON.stringify([own,team])});
   if(url.pathname.startsWith('/api/')){const body=request.postDataJSON();try{const result=await rpc(body.operation,body.args||{});return route.fulfill({contentType:'application/json',body:JSON.stringify(body.operation==='state'?result:{ok:true,result})});}catch(error){return route.fulfill({status:error.status||500,contentType:'application/json',body:JSON.stringify({error:error.message})});}}
   const path=resolve(root,'.'+url.pathname);if(!path.startsWith(root+'/'))return route.abort();
   try{return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});}catch{return route.fulfill({status:404,body:''});}
  });
  const shot=async(label,fullPage=true)=>{await page.evaluate(()=>document.fonts.ready);await page.screenshot({path:join(shots,`borrowed-${width}-${label}.png`),fullPage,animations:'disabled',timeout:30000});};
  await page.goto(origin);await page.locator('[data-nav=resources][aria-current=page]').waitFor();
  // 算力: only our own server. The other team's server is left out entirely: no row, no jump, not in the heading's
  // server count, the totals (its free cards and half cards) or 「未计入」, and no word about it.
  await page.locator('[data-resource-machine] .resource-tower').first().waitFor();
  assert.deepEqual(await page.locator('[data-resource-machine]').evaluateAll(rows=>rows.map(row=>row.dataset.resourceMachine)),[own.id]);
  assert.deepEqual(await page.locator('[data-resource-jump]').evaluateAll(rows=>rows.map(row=>row.dataset.resourceJump)),[own.id]);
  assert.equal(await page.locator(`[data-resource-machine="${own.id}"] .resource-closed`).count(),0);
  const compute=[await page.locator('.page-heading').innerText(),await page.locator('#page-resources').innerText()].join('\n');
  for(const word of [team.id,'其他团队','借用'])assert.equal(compute.includes(word),false,word+' is on the compute page');
  assert.equal(await page.locator('#page-eyebrow').innerText(),'1 台服务器');
  assert.deepEqual([await page.locator('[data-summary="free"]').innerText(),await page.locator('[data-summary-note="free"]').innerText(),await page.locator('[data-summary-excluded]').innerText()],[String(own.cards),'都在 '+own.id,'']);
  await noScroll(page);await shot('compute');
  // 项目: the server picker keeps it in its own group.
  await page.locator('[data-nav=work]').click();await page.locator('#pr-name').waitFor();
  await until(()=>new Set(calls.filter(row=>row.op==='projects.list').map(row=>row.args.machine)).size===2,'both servers are listed');
  assert.deepEqual(await page.locator('[name=workspace-machine] > option').evaluateAll(rows=>rows.map(row=>row.value).filter(Boolean)),[own.id]);
  assert.deepEqual(await page.locator('[name=workspace-machine] optgroup[label="其他团队（借用）"] option').evaluateAll(rows=>rows.map(row=>row.value)),[team.id]);
  // 新建任务: picking the project on the borrowed server fixes the priority, no checkbox.
  await palette(page,'新建任务');await page.locator('.jr-sheet.on #jr-project').waitFor();
  const labels=await page.locator('#jr-project option').allInnerTexts(),borrowed=labels.findIndex(text=>text.includes('其他团队（借用）'));
  assert.ok(borrowed>=0,labels.join('|'));assert.equal(labels.filter(text=>text.includes('其他团队')).length,1);
  // Half a card is offered only where the server has slices.
  const half=page.locator('.jr-sheet [data-half]');
  await page.locator('#jr-project').selectOption(String(labels.findIndex(text=>!text.includes('其他团队'))));assert.equal(await half.isVisible(),false);
  await page.locator('#jr-project').selectOption(String(borrowed));
  assert.equal(await half.isVisible(),true);await half.click();
  await half.click();assert.equal(await page.locator('.jr-sheet [type=submit]').isDisabled(),true);
  await page.locator('.jr-sheet [data-cpu]').click();await half.click();
  assert.equal(await page.locator('.jr-sheet [data-cpu]').getAttribute('aria-pressed'),'false');
  // Half a card names no GPU: the cards stay in view, greyed, with the reason.
  assert.deepEqual([await half.getAttribute('aria-pressed'),await page.locator('.jr-sheet [data-cards]').innerText(),await page.locator('.jr-sheet [data-gpu]:not([disabled])').count()],['true','½',0]);
  if(await page.locator('.jr-sheet [data-gpu]').count())assert.match(await page.locator('.jr-sheet .jr-gpu-legend').innerText(),/半张卡由服务器分一个 MIG 切片/);
  assert.equal(await page.locator('.jr-sheet [data-step="1"]').isDisabled(),true);
  assert.equal(await page.locator('#jr-priority').isDisabled(),true);assert.equal(await page.locator('#jr-priority').inputValue(),'idle');
  assert.match(await page.locator('[data-yield-note]').innerText(),/立即让出/);
  await noScroll(page);await shot('submit',false);
  await page.locator('#jr-command').fill('python train.py');await page.locator('.jr-sheet [type=submit]').click();
  await until(()=>calls.some(row=>row.op==='jobs.submit'),'submitted');
  const submitted=calls.find(row=>row.op==='jobs.submit').args;
  assert.deepEqual([submitted.machine,submitted.borrow,submitted.priority,submitted.slice,submitted.cards,submitted.placement],[team.id,true,'idle',true,1,undefined]);
  // 任务: the submitted job opens; it says it is borrowed instead of offering priorities.
  await page.locator('.jr-sheet.on').waitFor({state:'detached'});
  await page.locator('.jr-foot').filter({hasText:'借用 · 随时让出'}).waitFor();
  assert.equal(await page.locator('.jr-foot [data-priority]').count(),0);
  if(width===1440){
   assert.match(await page.locator(`.jr-row[data-job="${state.jobs[0].id}"]`).innerText(),/借用/);
   assert.match(await page.locator(`.jr-row[data-job="${kept.id}"]`).innerText(),/卡已收回/);
  }
  await noScroll(page);await shot('jobs');await page.keyboard.press('Escape');
  // 数据: our own server and nothing else. The team's server is not named, not read and cannot be chosen.
  await page.locator('[data-nav=datasets]').click();await page.locator(`.dr-gauges [data-gauge="${own.id}"] .num`).first().waitFor();await page.locator('[data-dataset-open=shared]').first().waitFor();
  const alone=async()=>{
   assert.deepEqual(await page.locator('#page-datasets [data-gauge]').evaluateAll(rows=>rows.map(row=>row.dataset.gauge)),[own.id]);
   assert.deepEqual(await page.locator('[name=dataset-machine] option').evaluateAll(rows=>rows.map(row=>row.value)),[own.id]);assert.equal(await page.locator('[name=dataset-machine]').inputValue(),own.id,'our own server is the one that is open');
   assert.deepEqual(await page.locator('#page-datasets').evaluate((node,words)=>words.filter(word=>node.innerHTML.includes(word)),[team.id,'其他团队','借用']),[],'the data page knows nothing of the team');
   assert.equal(await page.locator(`[data-storage-machine="${own.id}"]`).isVisible(),true);
  };
  await alone();await noScroll(page);await shot('data');
  // Search finds our datasets and none of the team's; its project there is still found, that is how one goes to borrow.
  await page.keyboard.press('Control+k');await page.locator('#palette-status').filter({hasText:'Enter 打开'}).waitFor();await page.locator('#control-command').fill('found-');await page.locator('[data-command-id^="dataset:"]').first().waitFor();
  assert.deepEqual(await page.locator('[data-command-id^="dataset:"]').evaluateAll(rows=>rows.map(row=>row.dataset.commandId)),[`dataset:${own.id}:found-${own.id}`]);
  await page.locator('#control-command').fill(team.id);assert.deepEqual(await page.locator('[data-command-id^="project:"],[data-command-id^="dataset:"]').evaluateAll(rows=>rows.map(row=>row.dataset.commandId.split(':').slice(0,2).join(':'))),['project:'+team.id]);await page.keyboard.press('Escape');
  // Sent there all the same, it says where to go instead, and the page stays as it was.
  await page.evaluate(({machine,userId})=>document.dispatchEvent(new CustomEvent('gpuq-open-dataset',{detail:{userId,machine,dataset:'shared'}})),{machine:team.id,userId});
  await page.locator('.toast').filter({hasText:'gpuctl data list --machine '+team.id}).waitFor();await alone();assert.equal(await page.locator('[data-dataset-files]').isVisible(),false);await noScroll(page);await shot('data-elsewhere',false);
  await page.evaluate(({machine,userId})=>document.dispatchEvent(new CustomEvent('gpuq-open-dataset',{detail:{userId,machine,dataset:'shared'}})),{machine:own.id,userId});await page.locator('[data-file-path="sample.bin"]').waitFor();
  assert.deepEqual([...new Set(calls.filter(row=>['storage.snapshot','datasets.list','files.list'].includes(row.op)).map(row=>row.args.machine))],[own.id],'nothing on the team\'s disks is read');
  // 传输: a copy to the team's server stays in the list; the form still offers that server, in its own group.
  await page.locator('#page-datasets .data-room-tabs a[href="#datasets/transfers"]').click();await page.locator('[data-transfer-id=copy-1]').waitFor();
  assert.match(await page.locator('[data-transfer-id=copy-1]').innerText(),new RegExp(own.id+' → '+team.id));
  assert.deepEqual(await page.locator('.tr-sky .sky-names li').evaluateAll(rows=>rows.map(row=>row.dataset.key)),[own.id]);
  assert.deepEqual(await page.locator('[name=transfer-machine] optgroup[label="其他团队（借用）"] option').evaluateAll(rows=>rows.map(row=>row.value)),[team.id]);
  await noScroll(page);await shot('transfers');
  // 管理: our own servers stand there; 维护模式 still lists both.
  await page.evaluate(()=>{location.hash='#admin/maintenance';});await page.locator('.adm-sky .sky-names li').first().waitFor();
  assert.deepEqual(await page.locator('.adm-sky .sky-names li').evaluateAll(rows=>rows.map(row=>row.dataset.key)),[own.id]);
  assert.equal(await page.locator(`[data-adm-scope="${team.id}"]`).count(),1);await noScroll(page);await shot('admin');
  // 项目: the server a project runs on stands on the horizon when it is ours, and only then.
  await page.locator('[data-nav=work]').click();await page.locator('#page-work .sky-limb').waitFor({state:'attached'});
  for(const [machine,marks] of [[own.id,1],[team.id,0]]){
   await page.evaluate(({machine,userId})=>document.dispatchEvent(new CustomEvent('gpuq-open-project',{detail:{userId,authGeneration:0,machine,project:'vision',ownerId:userId}})),{machine,userId});
   await page.locator('#pr-srv').filter({hasText:machine}).waitFor({state:'attached'});assert.equal(await page.locator('.pr-sky .sky-arc i').count(),marks,machine);
  }
  // 只剩借用的服务器: the data page has no server to show and says so; it can still be borrowed from the other pages.
  state.machines=[{...team,borrowed:true}];await page.evaluate(()=>{location.hash='#datasets';});await page.reload();await page.locator('.dr-none').filter({hasText:'还没有开通服务器'}).waitFor();
  assert.deepEqual([await page.locator('#page-datasets [data-gauge],#page-datasets [data-storage-machine],[name=dataset-machine] option').count(),await page.locator('#dr-upload-open').isVisible()],[0,false]);
  await palette(page,'上传数据集');await page.locator('.toast').filter({hasText:'还没有开通任何服务器'}).waitFor();assert.equal(await page.locator('#dataset-upload[open]').count(),0);await noScroll(page);await shot('data-none',false);
  await page.locator('[data-nav=work]').click();assert.deepEqual(await page.locator('[name=workspace-machine] optgroup[label="其他团队（借用）"] option').evaluateAll(rows=>rows.map(row=>row.value)),[team.id]);
  assert.deepEqual(errors,[]);
  await context.close();console.log('borrowed '+width+' PASS');
 }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
