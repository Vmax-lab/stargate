import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {guidePage} from '../guide.mjs';
import {RESUME_STORAGE_KEY} from '../dist/navigation.js';
import {refreshVisible} from './starbase-workflows.mjs';
// Waits until a refresh has rebuilt `selector` (the old element is gone and a new one is there).
async function rebuilt(page,selector,refresh){
  await page.locator(selector).evaluate(node=>{node.dataset.beforeRefresh='1';});await refresh();
  await page.waitForFunction(selector=>document.querySelector(selector)&&!document.querySelector(selector+'[data-before-refresh]'),selector);
}
const origin='https://c3-offline.test',root=resolve(import.meta.dirname,'../dist'),temporary=await mkdtemp(join(tmpdir(),'c3-directory-ui-'));
const identityOrigin='https://identity.example.test';
const shots=process.env.UI_SCREENSHOTS||temporary;await mkdir(shots,{recursive:true});
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
try{
 for(const role of ['member','admin'])for(const width of [1440,390,320]){
  const owner='member-a',peer='member-b',machine='fixture-node-a',jobId='11111111-1111-4111-8111-111111111111';
  let identityConfigured=true,sessionActive=true,staticDemo=false;
  let imports=[],cloudConnected=false,campusReachable=true,probes=0,searchDataset='images';const calls=[],errors=[],requests=[],files=new Map(),uploads=new Map(),grants=new Map(),trash=[];let datasets=[{dataset:'images',name:'images',size:3,ownerId:peer,ownerName:'成员乙',uploadedBy:'成员乙',modifiedAt:1700000000}];
  const users=[{id:owner,username:'alice',name:'成员甲',role,enabled:true,approvedAt:'2026-10-14T11:00:00.000Z',total:4,limits:{[machine]:4}},{id:peer,username:'bob',name:'成员乙',role:'member',enabled:true,total:2,limits:{[machine]:2}},{id:'pending-member',username:'pending',name:'待审批成员',role:'member',enabled:true,total:0,limits:{}}];
  const projects=[{project:'vision',ownerId:peer,ownerName:'成员乙',displayName:'共享实验',environmentMode:'oci',lifecycle:{state:'ACTIVE'},git:{url:'https://example.test/team/repo.git',branch:'main',commit:'abc123'}}];
  const state={dingtalkTask:true,machines:[{id:machine,name:'示例服务器',cards:4,model:'Fixture GPU'}],users,jobs:[{id:jobId,nodeJobId:'J111111111111',machine,userId:peer,ownerId:peer,username:'bob',name:'团队训练',project:'vision',cards:1,state:'RUNNING',priority:'normal',assignedIndices:[0],createdAt:'2026-10-14T11:00:00.000Z',argv:['python','train.py']}],executionEnabled:true,execution:{},gpuq:{stale:false,connected:true,checkedAt:'2026-10-14T11:00:00.000Z',hosts:[{id:machine,reachable:true,checkedAt:'2026-10-14T11:00:00.000Z',gpus:Array.from({length:4},(_,index)=>({index,model:'Fixture GPU',utilization:index?0:80,memoryUsedMiB:index?0:1024,memoryTotalMiB:8192,temperatureC:40,processes:[],processesAvailable:true})),disks:[{mountPoint:'/fixture-data',totalBytes:1000,usedBytes:100,availableBytes:900}],tasks:[],gpuq:{connected:true,health:'ok',capabilities:['mig-slice-v1'],migOnDemandMiB:4096,observeOnly:false,schedulableIndices:[0,1,2,3]}}]},operationalMaintenance:{global:null,machines:{}},announcements:{pending:[]},transfers:{}};
  const principal={userId:owner,username:'alice',role,enabled:true},resource=args=>JSON.stringify([args.machine,args.area,args.dataset||args.project,args.ownerId,args.path]);
  if(role==='admin')state.anonymousBusyDisplay=true;
  files.set(JSON.stringify([machine,'dataset','images',undefined,'sample.bin']),Buffer.from('abc'));
  async function rpc(op,args){
   calls.push({op,args});
   if(op==='cloud.info')return {aliyunConnected:cloudConnected,backend:'aliyun',managedExternally:false,disabled:false,status:cloudConnected?'connected':'disconnected'};
   if(op==='cloud.auth.begin')return {id:'fixture-cloud-login',image:'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22240%22 height=%22240%22/%3E'};
   if(op==='cloud.auth.poll'){cloudConnected=true;return {state:'CONFIRMED'};}
   if(op==='cloud.auth.disconnect'){cloudConnected=false;return {disconnected:true};}
   if(op==='state')return {principal,state};
   if(op==='settings.anonymous-busy.set'){state.anonymousBusyDisplay=args.enabled;return {enabled:args.enabled};}
   if(op==='logout')return {loggedOut:true};
   if(op==='storage.snapshot'||op==='storage.refresh'){const checkedAt=new Date().toISOString();return {machines:[{machine,checkedAt,refreshing:false,quota:{volumes:[{kind:'workspace',media:'ssd',usedBytes:12,totalBytes:1000,availableBytes:988},{kind:'datasets',media:'hdd',usedBytes:20,totalBytes:2000,availableBytes:1980}],checkedAt},datasets:{datasets,checkedAt},projects:{projects,checkedAt}}]};}
   if(op==='projects.list')return {projects,environmentModes:['oci']};
   if(op==='projects.status'&&args.diagnoseNetwork)return {network:{dns:'ok',https:'ok'}};
   if(op==='projects.status')return projects.find(row=>row.project===args.project&&(!args.ownerId||row.ownerId===args.ownerId))||{};
   if(op==='projects.create'){const row={project:args.project,ownerId:owner,ownerName:'成员甲',environmentMode:'oci',lifecycle:{state:'ACTIVE'},git:args.repo?{url:args.repo,branch:'main',commit:'def456'}:null};projects.push(row);return row;}
   if(op==='projects.quota')return {volumes:[{kind:'workspace',media:'ssd',usedBytes:12,totalBytes:1000,availableBytes:988},{kind:'datasets',media:'hdd',usedBytes:20,totalBytes:2000,availableBytes:1980}],projectUsage:{size:3,complete:true}};
   if(op==='projects.catalog')return {groups:[]};
   if(op==='datasets.list')return {datasets};
   if(op==='files.list')return {entries:args.path==='.'?[{name:'sample.bin',type:'file',size:3}]:[],hasMore:false};
   if(op==='files.get')return {size:3,offset:args.offset||0,data:Buffer.from('abc').subarray(args.offset||0).toString('base64'),eof:true};
   if(op==='data.upload.begin'){if(!uploads.has(args.key))uploads.set(args.key,{...args,state:'UPLOADING',offset:0,bytes:Buffer.alloc(0)});return uploads.get(args.key);}
   if(op==='data.upload.status')return uploads.get(args.key)||{state:'ABSENT'};
   if(op==='data.upload.chunk'){const row=uploads.get(args.key),bytes=Buffer.from(args.data,'base64');assert.equal(args.offset,row.offset);row.bytes=Buffer.concat([row.bytes,bytes]);row.offset+=bytes.length;return {offset:row.offset,state:'UPLOADING'};}
   if(op==='data.upload.finish'){const row=uploads.get(args.key);assert.equal(row.offset,row.totalSize);row.state='COMPLETE';files.set(resource(row),row.bytes);if(row.area==='dataset'&&!datasets.some(item=>item.dataset===row.dataset))datasets.push({dataset:row.dataset,name:row.dataset,size:row.totalSize,ownerId:owner,ownerName:'成员甲',uploadedBy:'成员甲',modifiedAt:1700000000});return {key:args.key,state:'COMPLETE',size:row.totalSize};}
   if(op==='files.direct-ticket'){const id=randomUUID();grants.set(id,args);return {grantId:id,endpoint:origin,ticket:'isolated-browser-ticket',expiresAt:1791975900,chunkBytes:1024**2,file:{size:files.get(resource(args))?.length||3}};}
   if(op==='datasets.delete'){datasets=datasets.filter(row=>row.dataset!==args.dataset);const row={...args,kind:'dataset',state:'TRASHED',retainUntil:1792580400,actor:{userId:owner},originalPath:args.dataset};trash.push(row);return row;}
   if(op==='outputs.delete'){const row={key:args.key,kind:'output',ownerId:peer,project:'vision',jobId:args.jobId,state:'TRASHED',originalPath:args.path,actor:{userId:owner},retainUntil:1792580400};trash.push(row);return row;}
   if(op==='projects.retire.list')return {items:trash};
   if(op==='projects.retire.restore'){const row=trash.find(row=>row.key===args.key);assert.equal(args.kind,row.kind);if(row.kind==='dataset')datasets.push({dataset:row.dataset,name:row.dataset,size:3,ownerName:'成员乙'});trash.splice(trash.indexOf(row),1);return {state:'RESTORED',key:args.key};}
   if(op==='projects.retire.purge'){const row=trash.find(row=>row.key===args.key);trash.splice(trash.indexOf(row),1);return {state:'PURGED',key:args.key};}
   if(op==='cloud.import.list')return {imports};
   if(op==='cloud.import.start')return {operationId:args.key,state:'QUEUED'};
   if(op==='transfers.list')return {transfers:[],nextCursor:null};
   if(op==='community.posts.list')return {posts:[{id:'post-pinned',kind:'discussion',pinned:true,title:'今晚 23:00 起 3090 下线维护',body:'新任务会自动排到其他三台。',author:{id:peer,name:'成员乙'},createdAt:'2026-10-14T10:40:00.000Z',commentCount:2},{id:'post-a',kind:'feedback',status:'open',title:'5090 上 tensorboard 端口怎么映射？',body:'求助',author:{id:owner,name:'成员甲'},createdAt:'2026-10-14T09:00:00.000Z',commentCount:0}],nextCursor:null};
   if(op==='community.chat.list')return {messages:[{id:'m1',body:'今晚谁要用 4090-8？',author:{id:peer,name:'成员乙'},createdAt:'2026-10-14T10:50:00.000Z'},{id:'m2',body:'我 9 点后跑两张卡，大概三小时。',author:{id:owner,name:'成员甲'},createdAt:'2026-10-14T10:52:00.000Z'}],nextCursor:null};
   if(op==='community.notes.list')return {notes:[],nextCursor:null};
   if(op==='community.rooms.list')return {rooms:[],canCreate:false};
   if(op==='invites.list')return {invites:[]};
   if(op==='policy.save'){const user=users.find(row=>row.id===args.userId);Object.assign(user,{total:args.total,limits:args.limits,approvedAt:'2026-10-14T11:00:00.000Z',policyVersion:(user.policyVersion||0)+1});return user;}
   if(op==='policy.full'){const user=users.find(row=>row.id===args.userId);Object.assign(user,{total:4,limits:{[machine]:4},approvedAt:'2026-10-14T11:00:00.000Z'});return user;}
   if(op==='maintenance.set'){if(args.scope==='all')state.operationalMaintenance.global=args.enabled?{reason:args.reason,since:'2026-10-14T11:00:00.000Z'}:null;return state.operationalMaintenance;}
   if(op==='jobs.watch')return {state:'RUNNING',nativeObservation:{state:'RUNNING'}};
   if(op==='jobs.submit')return {id:'22222222-2222-4222-8222-222222222222',state:'PENDING',key:args.key};
   if(op==='jobs.logs')return {text:'fixture log\n'};
   if(op==='jobs.diagnostics')return {state:'RUNNING'};
   throw Error('Unexpected RPC '+op);
  }
  const context=await browser.newContext({viewport:{width,height:1000},acceptDownloads:true,reducedMotion:'reduce'});await context.addInitScript(()=>{const RealDate=Date;globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[1791975600000]));}static now(){return 1791975600000;}};});const page=await context.newPage();page.setDefaultTimeout(10000);page.setDefaultNavigationTimeout(10000);page.on('pageerror',error=>{errors.push(error.stack);console.error(error.stack);});page.on('console',message=>{if(message.type()==='error'&&/Content Security Policy/.test(message.text()))errors.push('CSP: '+message.text());});
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());if(url.origin!==origin){requests.push(url.href);return route.abort();}
   try{
    if(url.pathname==='/'){
     const html=await readFile(join(root,'index.html'),'utf8');
     return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':"style-src 'self'"},body:staticDemo?html:html.replace('<script>globalThis.GPUQ_LOCAL_API=false;</script>','<script src="/runtime.js"></script>')});
    }
    if(url.pathname==='/runtime.js')return route.fulfill({contentType:'text/javascript',body:`globalThis.GPUQ_LOCAL_API=true;globalThis.GPUQ_PRODUCTION=true;globalThis.GPUQ_HAS_SESSION=${sessionActive};globalThis.GPUQ_CENTRAL_IDENTITY=${JSON.stringify(identityConfigured?{portal:identityOrigin}:null)};`});
    if(url.pathname==='/auth/login')return route.fulfill({contentType:'text/html; charset=utf-8',body:'统一门户登录'});
    if(url.pathname==='/guide')return route.fulfill({contentType:'text/html',body:await guidePage(null,origin)});
    if(url.pathname==='/machines.js')return route.fulfill({contentType:'text/javascript',body:'export const MACHINES='+JSON.stringify(state.machines)});
    if(url.pathname==='/capabilities'){probes++;return campusReachable?route.fulfill({contentType:'application/json',body:'{}'}):route.abort('connectionrefused');}
    if(url.pathname.startsWith('/api/')){
     const body=request.postDataJSON();
     if(body.operation==='cloud.import.resume'){
      calls.push({op:body.operation,args:body.args});
      return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({ok:false,error:'批量数据只能导入为数据集；请用数据集名称重新导入，不能保存到项目工作区。'})});
     }
     const result=await rpc(body.operation,body.args||{});return route.fulfill({contentType:'application/json',body:JSON.stringify(body.operation==='state'?result:{ok:true,result})});
    }
    if(url.pathname.startsWith('/v1/files/')){const parts=url.pathname.split('/'),args=grants.get(parts[3]),offset=Number(url.searchParams.get('offset'));assert.ok(args);if(parts[4]==='put'){const bytes=request.postDataBuffer(),row=uploads.get(args.uploadId);assert.equal(offset,row.offset);assert.ok(bytes.length<=1024**2);row.bytes=Buffer.concat([row.bytes,bytes]);row.offset+=bytes.length;return route.fulfill({contentType:'application/json',body:JSON.stringify({ok:true,result:{key:row.key,offset:row.offset,state:'UPLOADING'}})});}const bytes=files.get(resource(args))||Buffer.from('abc');return route.fulfill({contentType:'application/octet-stream',headers:{'x-gpuq-file-metadata':Buffer.from(JSON.stringify({size:bytes.length,offset})).toString('base64url')},body:bytes.subarray(offset)});}
    const path=resolve(root,'.'+url.pathname);if(!path.startsWith(root+'/'))throw Error('Outside static root');
    if(process.env.AISPACE_THEME==='1'&&url.pathname==='/app.js')return route.fulfill({contentType:'text/javascript',body:(await readFile(path,'utf8'))+'\nwindow.mountAISpace=()=>mountAISpace({store});window.aispaceAdapter=aispace;'});
    return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.html'?'text/html; charset=utf-8':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});
   }catch(error){errors.push(error.stack);console.error(error.stack);await route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:error.message})});}
  });
  await page.goto(origin);await page.locator('[data-nav=resources][aria-current=page]').waitFor();await page.locator('[data-nav=work]').click();await page.locator('[name=workspace-project] option[data-owner-id="member-b"]').waitFor({state:'attached'}).catch(async error=>{console.error(JSON.stringify({errors,calls,requests,body:(await page.locator('body').innerText()).slice(0,500)}));throw error;});
  if(!await page.locator('#pr-switch-sheet[open]').count())await page.locator('#pr-switch').click();await page.locator('[name=workspace-project]').selectOption({label:'共享实验 · 成员乙 · OCI 容器 · '+machine});
  await page.waitForFunction(()=>!document.querySelector('[name=workspace-project]').disabled);
  assert.match(await page.locator('#project-status-detail').textContent(),/abc123/);assert.equal(await page.locator('#project-publish').count(),0);assert.equal(await page.locator('[name=release]').count(),0);
  // Reopening an unfinished draft keeps its choice. Switching projects must clear it.
  const openDraft=async()=>{await page.evaluate(()=>document.dispatchEvent(new CustomEvent('gpuq-open-submit')));await page.locator('#work-submit[open]').waitFor();};
  const closeDraft=async()=>{await page.locator('#close-submit').click();await page.locator('#work-submit').waitFor({state:'hidden'});};
  await openDraft();await page.locator('#train-form [name=cards]').fill('2');await closeDraft();
  await openDraft();assert.equal(await page.locator('#train-form [name=cards]').inputValue(),'2');await closeDraft();
  if(!await page.locator('#pr-switch-sheet[open]').count())await page.locator('#pr-switch').click();await page.locator('#project-create>summary').click();await page.locator('[name=new-project]').fill('git-test');await page.locator('[name=new-project-repo]').fill('https://example.test/team/new.git');await page.locator('#project-create-form [type=submit]').click();await page.waitForFunction(()=>document.querySelector('#project-status-detail').textContent.includes('def456'));
  await openDraft();assert.equal(await page.locator('#train-form [name=cards]').inputValue(),'');await closeDraft();
  assert.equal(calls.find(row=>row.op==='projects.create').args.repo,'https://example.test/team/new.git');if(!await page.locator('#pr-switch-sheet[open]').count())await page.locator('#pr-switch').click();await page.locator('[name=workspace-project]').selectOption({label:'共享实验 · 成员乙 · OCI 容器 · '+machine});await page.waitForFunction(()=>!document.querySelector('[name=workspace-project]').disabled);await page.locator('#pr-switch-sheet').waitFor({state:'hidden'});
  await page.evaluate(()=>document.fonts.ready);await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-work.png'),fullPage:true});
  // Exercise the existing project training entry, including prefilled jobs.
  const train=page.locator('#train-form'),cards=train.locator('[name=cards]'),cpu=train.locator('[name=cpu-only]');
  const launch=train.locator('[type=submit]'),cmd=()=>train.locator('#submit-command').textContent();
  const openTraining=async config=>{
    await page.evaluate(trainingConfig=>document.dispatchEvent(new CustomEvent('gpuq-open-submit',{detail:{trainingConfig}})),config);
    await page.locator('#work-submit[open]').waitFor();
  };
  const noChoice=async()=>{
    assert.equal(await cards.inputValue(),'');assert.equal(await launch.isDisabled(),true);
    assert.equal(await train.locator('#submit-summary').textContent(),'请选择仅 CPU、半张卡或卡数');
    assert.equal(await cmd(),'');assert.equal(await train.locator('#copy-submit-command').isDisabled(),true);
  };
  await openTraining();await noChoice();
  const radius=process.env.AISPACE_THEME==='1'?'3px':'6px'; // The opt-in test layout supplies its own radius.
  assert.deepEqual(await launch.evaluate(n=>[n.offsetHeight,getComputedStyle(n).borderRadius,getComputedStyle(n).opacity]),[44,radius,'1']);
  if(width<760)assert.ok(await cpu.evaluate(n=>n.labels[0].offsetHeight>=43.99));
  await train.locator('[name=name]').press('Enter');
  assert.equal(await cards.evaluate(n=>n===document.activeElement),true);
  await cards.fill('0');assert.equal(await cpu.isChecked(),true);assert.equal(await launch.isEnabled(),true);
  assert.match(await cmd(),/-g 0 /);assert.doesNotMatch(await cmd(),/--min-vram|--gpu|--interactive/);
  await cards.fill('2');assert.equal(await cpu.isChecked(),false);assert.match(await cmd(),/-g 2 /);
  await cards.fill('5');assert.equal(await launch.isDisabled(),true);assert.equal(await cmd(),'');
  await cards.fill('');await noChoice();
  await train.locator('[name=memory]').fill('5');await train.locator('[name=interactive]').check();
  await cpu.check();assert.equal(await cards.inputValue(),'0');assert.equal(await train.locator('[name=interactive]').isChecked(),false);
  assert.equal(await train.locator('[name=memory]').inputValue(),'0');
  await cpu.uncheck();await noChoice();
  await train.locator('[name=slice]').check();assert.match(await cmd(),/-g 1 --slice/);
  await train.locator('[name=slice]').uncheck();await noChoice();
  await openTraining({command:'python prepare.py',cards:2});assert.match(await cmd(),/-g 2 /);
  await openTraining({command:'python prepare.py'});await noChoice();
  await openTraining({command:'python prepare.py',cards:0});assert.equal(await cards.inputValue(),'0');
  assert.match(await cmd(),/-g 0 .*python prepare/);
  const notify=train.getByLabel('结束时在钉钉群通知我');
  assert.equal(await notify.isChecked(),false);await notify.check();
  assert.match(await cmd(),/--dingtalk/);
  await launch.click();await page.waitForFunction(()=>document.querySelector('#submit-summary').textContent.includes('已提交'));
  const zero=calls.find(row=>row.op==='jobs.submit').args;
  assert.equal(zero.dingtalk,true);assert.equal(await notify.isChecked(),false);
  assert.deepEqual([zero.cards,zero.cpuOnly,zero.minVramGiB,zero.slice,zero.placement],[0,true,0,undefined,undefined]);
  assert.equal(await cards.inputValue(),'');assert.equal(await launch.isDisabled(),true);
  await page.locator('#close-submit').click();await page.locator('#work-submit').waitFor({state:'hidden'});
  await page.locator('[data-pt=settings]').click();await page.locator('#project-network-check').click();await page.locator('#project-network-result').filter({hasText:'https'}).waitFor();await page.screenshot({path:join(shots,role+'-'+width+'-settings.png'),animations:'disabled',fullPage:true});await page.locator('[data-pt=files]').click();await page.screenshot({path:join(shots,role+'-'+width+'-files.png'),animations:'disabled'});
  await page.locator('[data-nav=jobs]').click();await page.locator('.jr-empty').waitFor();await page.screenshot({path:join(shots,role+'-'+width+'-jobs-empty.png'),animations:'disabled'});
  await page.locator('[data-empty-new]').click();
  await page.locator('.jr-sheet.on [name=priority]').selectOption('idle');
  assert.match(await page.locator('.jr-sheet.on [data-yield-note]').innerText(),/自动重排.*从头运行/);
  assert.equal(await page.locator('.jr-sheet.on [data-yield-note]').isVisible(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
  await page.screenshot({path:join(shots,role+'-'+width+'-idle-requeue.png'),animations:'disabled'});
  await page.locator('.jr-sheet.on [name=priority]').selectOption('normal');
  assert.equal(await page.locator('.jr-sheet.on [data-yield-note]').isVisible(),false);
  assert.equal(await page.locator('[name=restart-policy]').inputValue(),'');
  const interactivePolicies=await page.evaluate(async()=>{
   const {schedulingFromForm}=await import('/scheduling-ui.js'),results=[];
   for(const yielding of ['now','save']){
    const form=new FormData(document.querySelector('#train-form'));
    for(const [key,value] of Object.entries({'custom-policy':'on','queue-rank':'P1','yield-policy':yielding,'interactive':'on','restart-policy':''}))form.set(key,value);
    if(yielding==='save')form.set('checkpointable','on');
    const policy=schedulingFromForm(form);form.set('restart-policy','on-preempt');let error='';try{schedulingFromForm(form);}catch(value){error=value.message;}
    results.push({yielding,restart:policy.restartPolicy,error});
   }return results;
  });
  for(const value of interactivePolicies){assert.equal(value.restart,'never');assert.match(value.error,/交互终端不能自动重放/);}
  assert.equal(await page.locator('.jr-sheet.on [type=submit]').isDisabled(),true);
  await page.locator('.jr-sheet.on [data-step="1"]').click();
  await page.locator('.jr-sheet.on [type=submit]').click();await page.locator('.jr-sheet.on').waitFor({state:'detached'});
  const submitted=calls.findLast(row=>row.op==='jobs.submit').args;assert.deepEqual(submitted.argv,['/bin/bash','-c','python train.py --data /datasets --output /outputs']);assert.equal(submitted.cards,1);assert.ok(submitted.project&&submitted.machine===machine&&submitted.key);
  await page.locator('[data-scope=all]').click();await page.locator('.jr-row[data-job="'+jobId+'"]').click();await page.locator('.jr-drawer.on [data-log]').filter({hasText:'fixture log'}).waitFor();
  if(process.env.AISPACE_THEME==='1')await (await import('./aispace-layout-checks.mjs')).checkLayout({page,shots,role,width,job:state.jobs[0]});
  await page.keyboard.press('Escape');
  Object.assign(state.jobs[0],{state:'PENDING',after:[{id:'22222222-2222-4222-8222-222222222222',name:'母模型 <canary>'}],queueReason:'等待依赖：母模型 <canary>'});
  await refreshVisible(page);await page.locator('.jr-row[data-job="'+jobId+'"]').filter({hasText:'等待依赖'}).waitFor();await page.locator('.jr-row[data-job="'+jobId+'"]').click();
  assert.match(await page.locator('.jr-drawer.on .jr-dr-b').innerText(),/依赖：母模型 <canary>.*等待依赖/);
  assert.equal(await page.locator('.jr-drawer.on canary').count(),0);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
  await page.screenshot({path:join(shots,role+'-'+width+'-after-pending.png'),animations:'disabled'});
  await page.keyboard.press('Escape');Object.assign(state.jobs[0],{state:'CANCELED',reason:'依赖作业 母模型 失败/已取消，未运行',queueReason:null});
  await refreshVisible(page);await page.locator('.jr-row[data-job="'+jobId+'"]').click();assert.match(await page.locator('.jr-drawer.on .jr-dr-b').innerText(),/依赖作业 母模型 失败\/已取消，未运行/);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
  await page.screenshot({path:join(shots,role+'-'+width+'-after-canceled.png'),animations:'disabled'});
  await page.keyboard.press('Escape');Object.assign(state.jobs[0],{state:'RUNNING',reason:null,queueReason:null});await refreshVisible(page);await page.locator('.jr-row[data-job="'+jobId+'"]').click();await page.locator('.jr-drawer.on [data-log]').filter({hasText:'fixture log'}).waitFor();
  await page.screenshot({path:join(shots,role+'-'+width+'-jobs.png'),animations:'disabled'});
  await page.locator('[data-tab=out]').click();await page.locator('[data-out-delete="sample.bin"]').waitFor();
  assert.equal(await page.locator('#workspace-upload').isVisible(),false);assert.equal(await page.locator('[name=files]').isVisible(),false);
  await page.screenshot({path:join(shots,role+'-'+width+'-outputs.png'),animations:'disabled'});
  const outputDownloaded=page.waitForEvent('download');await page.locator('[data-out-download="sample.bin"]').click();const outputDownload=await outputDownloaded;assert.deepEqual(await readFile(await outputDownload.path()),Buffer.from('abc'));
  assert.ok(calls.some(row=>row.op==='files.direct-ticket'&&row.args.area==='output'&&row.args.runId===jobId));assert.equal(calls.some(row=>row.op==='files.get'&&row.args.area==='output'),false);
  const deleteTarget=page.locator('[data-out-delete="sample.bin"]');assert.ok((await deleteTarget.boundingBox()).height>=43.99);await deleteTarget.click();await deleteTarget.click();await page.waitForFunction(()=>document.body.innerText.includes('已删除，7 天内可在项目回收站恢复'),null,{timeout:10000});
  assert.equal(calls.filter(row=>row.op==='outputs.delete').length,1);assert.equal(trash[0].kind,'output');
  await page.keyboard.press('Escape');await page.locator('.jr-drawer.on').waitFor({state:'detached'}).catch(()=>{});

  await page.locator('[data-nav=datasets]').click();await page.locator('[data-dataset-open=images]').waitFor();assert.match(await page.locator('[data-dataset-list]').textContent(),/成员乙/);
  await page.locator('[data-dataset-open=images]').click();await page.locator('[data-file-path="sample.bin"]').waitFor();
  if(!await page.locator('#dataset-upload[open]').count())await page.locator('#dr-upload-open').click();
  const drop=page.locator('[data-upload-drop]');
  await drop.evaluate(n=>{
    const dataTransfer=new DataTransfer();
    dataTransfer.items.add(new File(['fixture'],'dropped.txt',{type:'text/plain'}));
    n.dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
  });
  await page.locator('[data-upload-preview]').filter({hasText:'images/dropped.txt'}).waitFor();
  await page.locator('[data-upload-overwrite]').waitFor();
  await page.locator('[name=upload-files]').setInputFiles({name:'new.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(1024**2+3,11)});
  await page.locator('#dataset-upload-form [type=submit]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent.includes('上传完成'));
  assert.equal([...uploads.values()][0].bytes.length,1024**2+3);assert.ok(calls.filter(row=>row.op==='data.upload.begin').every(row=>row.args.area==='dataset'&&row.args.dataset==='images'));
  const via=()=>page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith('dataset-upload:')&&key.endsWith(':via')).map(key=>localStorage.getItem(key)));assert.deepEqual(await via(),[],'finished uploads leave no route memory');assert.equal(probes,1);assert.equal(calls.filter(row=>row.op==='data.upload.chunk').length,0);
  campusReachable=false;const portalChunks=calls.filter(row=>row.op==='data.upload.chunk').length,uploadsBefore=uploads.size;if(!await page.locator('#dataset-upload[open]').count())await page.locator('#dr-upload-open').click();await page.locator('[name=upload-files]').setInputFiles({name:'again.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(1024**2+3,12)});await page.locator('#dataset-upload-form [type=submit]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent.includes('数据集只走校园网直连'));assert.equal(probes,2);assert.equal(uploads.size,uploadsBefore);assert.equal(calls.filter(row=>row.op==='data.upload.chunk').length,portalChunks);assert.equal(await page.locator('#dataset-upload[open]').count(),1,'a failed upload keeps the sheet open to retry');
  await page.screenshot({path:join(shots,role+'-'+width+'-datasets-campus-offline.png'),fullPage:true,animations:'disabled'});
  campusReachable=true;await page.locator('#dataset-upload-form [type=submit]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent.includes('上传完成'));assert.equal(probes,3);assert.equal(uploads.size,uploadsBefore+1);assert.equal([...uploads.values()].at(-1).bytes.length,1024**2+3);
  const folder=join(temporary,'samples'),sub=join(folder,'nested');
  await mkdir(sub,{recursive:true});await writeFile(join(sub,'image.jpg'),'abc');await writeFile(join(folder,'a.txt'),'text');
  await page.locator('#dr-upload-open').click();await page.locator('[name=upload-dataset]').fill('');
  await page.locator('[name=upload-folder]').setInputFiles(folder);
  await page.locator('[data-upload-preview]').filter({hasText:'/datasets/samples/a.txt'}).waitFor();
  assert.equal(await page.locator('[name=upload-dataset]').inputValue(),'samples');
  assert.match(await page.locator('[data-upload-estimate]').textContent(),/300 Mbps/);
  await page.locator('.dr-more summary').click();
  const keep=page.locator('.dr-keep');await keep.waitFor();
  assert.deepEqual(await keep.evaluate(n=>[n.offsetHeight>=44,n.querySelector('input').offsetHeight]),[true,18]);
  await keep.click();await page.locator('[data-upload-preview]').filter({hasText:'samples/samples/a.txt'}).waitFor();
  await keep.click();await page.locator('[data-upload-preview]').filter({hasText:'/datasets/samples/a.txt'}).waitFor();
  const folderSubmit=page.locator('#dataset-upload-form [type=submit]');
  const checkPause=role==='member'&&width===1440;
  if(checkPause){
   const held=Promise.withResolvers(),received=Promise.withResolvers();
   const block=async route=>{
    const url=new URL(route.request().url()),grant=grants.get(url.pathname.split('/')[3]);
    if(grant?.path!=='nested/image.jpg')return route.fallback();
    received.resolve();await held.promise;await route.abort();
   };
   const match=/\/v1\/files\/[^/]+\/put\?/;
   await page.route(match,block);
   await folderSubmit.click();await received.promise;
   const firstKeys=[...uploads.values()].filter(r=>r.dataset==='samples').map(r=>r.key);
   assert.equal(firstKeys.length,2);
   assert.ok((await page.locator('[data-upload-pause]').boundingBox()).height>=43.99);
   await page.locator('[data-upload-pause]').click();held.resolve();
   await page.locator('[data-upload-status]').filter({hasText:'已暂停'}).waitFor();
   await page.unroute(match,block);
   await page.locator('[name=upload-folder]').setInputFiles(folder);
   await folderSubmit.click();await page.locator('#dataset-upload').waitFor({state:'hidden'});
   assert.deepEqual([...uploads.values()].filter(r=>r.dataset==='samples').map(r=>r.key),firstKeys);
  }else{
   await folderSubmit.click();await page.locator('#dataset-upload').waitFor({state:'hidden'});
  }
  assert.equal(probes,checkPause?5:4,'one probe per directory attempt');
  assert.deepEqual([...uploads.values()].filter(r=>r.dataset==='samples').map(r=>r.path),['a.txt','nested/image.jpg']);
  assert.match(await page.locator('[data-dataset-status]').textContent(),/上传完成.*datasets\/samples/);
  const fileDownloaded=page.waitForEvent('download');await page.locator('[data-file-path="sample.bin"]').click();const fileDownload=await fileDownloaded;assert.deepEqual(await readFile(await fileDownload.path()),Buffer.from('abc'));
  const directoryDownloaded=page.waitForEvent('download');await page.locator('[data-dataset-download=images]').click();const directoryDownload=await directoryDownloaded;const tar=await readFile(await directoryDownload.path());assert.ok(tar.includes(Buffer.from('sample.bin')));assert.ok(tar.includes(Buffer.from('abc')));
  await page.locator('[data-dataset-delete=images]').click();await page.locator('.sg-confirm [data-confirm-go]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent.includes('7 天'));
  await page.locator('[data-storage-trash]').click();await page.locator('#page-datasets [data-trash-restore]').last().click();await page.locator('[data-dataset-open=images]').waitFor();
  await page.waitForFunction(()=>document.querySelectorAll('#page-datasets [data-trash-restore]').length===1);
  await page.locator('#page-datasets [data-trash-restore]').first().click();await page.waitForFunction(()=>document.querySelector('#page-datasets [data-trash-status]')?.textContent==='回收站为空。');assert.ok(calls.some(row=>row.op==='projects.retire.restore'&&row.args.kind==='output'));await page.locator('#dr-trash-sheet [data-sheet-close]').click();await page.locator('#dr-trash-sheet').waitFor({state:'hidden'});
  if(role==='admin'){
   await page.locator('[data-dataset-delete=images]').click();await page.locator('.sg-confirm [data-confirm-go]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent.includes('7 天'));await page.locator('[data-storage-trash]').click();await page.locator('#page-datasets [data-trash-refresh]').click();await page.locator('#page-datasets [data-trash-purge]').waitFor();page.once('dialog',dialog=>dialog.accept());await page.locator('#page-datasets [data-trash-purge]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent==='已彻底删除。',null,{timeout:2000});
   assert.equal(datasets.some(row=>row.dataset==='images'),false,'purged data stays absent from the catalog');
   await page.locator('#dr-trash-sheet [data-sheet-close]').click();await page.locator('#dr-trash-sheet').waitFor({state:'hidden'});searchDataset='search-images';if(!await page.locator('#dataset-upload[open]').count())await page.locator('#dr-upload-open').click();await page.locator('[name=upload-dataset]').fill(searchDataset);
   await page.locator('[name=upload-files]').setInputFiles({name:'sample.bin',mimeType:'application/octet-stream',buffer:Buffer.from('abc')});
   await page.locator('#dataset-upload-form [type=submit]').click();await page.waitForFunction(()=>document.querySelector('[data-dataset-status]').textContent.includes('上传完成'));
   await page.locator('[data-dataset-open="'+searchDataset+'"]').waitFor();assert.equal(datasets.some(row=>row.dataset===searchDataset),true,'the upload creates a real catalog entry for subsequent search');
   const uploaded=[...uploads.values()].find(row=>row.dataset===searchDataset);assert.deepEqual(uploaded.bytes,Buffer.from('abc'));
  }
  await page.locator('#dr-import-open').click();
  assert.equal(await page.locator('[name=cloud-target-area],[name=cloud-target-owner]').count(),0);
  assert.equal(await page.locator('#cloud-import-form').innerText().then(text=>text.includes('项目工作区')),false);
  await page.locator('[name=cloud-target-name]').fill('images');await page.locator('[name=cloud-url]').fill('https://example.test/payload.bin');await page.locator('[name=cloud-path]').fill('payload.bin');await page.locator('#cloud-import-form [type=submit]').click();await page.waitForTimeout(50);const imported=calls.find(row=>row.op==='cloud.import.start');assert.equal(imported.args.area,'dataset');assert.equal(imported.args.dataset,'images');
  assert.equal(Object.hasOwn(imported.args,'project'),false);
  await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-import.png')});
  imports=[{operationId:jobId,path:'old-project-data.bin',state:'PAUSED',project:'vision',canResume:true}];await page.locator('#cloud-import-refresh').click();await page.locator('[data-import-resume]').click();await page.locator('#cloud-import-status').filter({hasText:'数据集名称重新导入'}).waitFor();
  await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-import-rejected.png')});await page.locator('#dr-import-sheet [data-sheet-close]').click();await page.locator('#dr-import-sheet').waitFor({state:'hidden'});
  await page.evaluate(()=>document.fonts.ready);await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-datasets.png'),fullPage:true});
  await page.locator('[data-nav=resources]').click();await page.evaluate(()=>document.fonts.ready);await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-resources.png'),fullPage:true});
  await page.locator('[data-nav=community]').click();await page.waitForTimeout(50);await page.evaluate(()=>document.fonts.ready);await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-community.png'),fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'no horizontal page overflow at '+width);
  await page.evaluate(()=>{location.hash='#admin';});await page.locator('#page-admin').waitFor();
  assert.deepEqual(await page.locator('#admin-content>[data-admin-section]').evaluateAll(nodes=>nodes.map(node=>node.dataset.adminSection)),role==='admin'?['members','maintenance','cloud','server-display']:[],'members see no console sections');
  if(role==='admin'){
   await page.evaluate(()=>{location.hash='#admin/members';});await page.locator('[data-adm-user="'+peer+'"]').waitFor();
   // The ⓘ note stays open when a refresh rebuilds the members table (returning to the tab here, so no click closes it).
   // A refresh with nothing new leaves the table as it is, so a member joins in between.
   const quotaInfo=page.locator('[data-admin-section=members] details.ui-info');await quotaInfo.locator('summary').click();await quotaInfo.locator('.ui-info-content').waitFor();
   users.push({id:'member-joined',username:'carol',name:'成员丙',role:'member',enabled:true,approvedAt:'2026-10-14T11:00:00.000Z',total:1,limits:{[machine]:1}});
   await rebuilt(page,'[data-admin-section=members] details.ui-info',()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange'))));
   assert.equal(await quotaInfo.evaluate(node=>node.open),true);await quotaInfo.locator('summary').click();
   assert.equal(await page.locator('.adm-lede a').getAttribute('href'),identityOrigin+'/manage');
   assert.equal(await page.locator('[data-adm-user]').first().getAttribute('data-adm-user'),'pending-member');
   const peerRow=page.locator('[data-adm-user="'+peer+'"]');await peerRow.locator('[data-adm-edit]').click();const quotaSheet=page.locator('dialog.adm-sheet[aria-label="服务器额度"]');await quotaSheet.waitFor();
   const limit=quotaSheet.locator('[data-adm-limit]'),total=quotaSheet.locator('[data-adm-total]'),save=quotaSheet.locator('[data-adm-save]');
   assert.equal(await limit.inputValue(),'2','editing preserves the saved limit');
   const savesBefore=calls.filter(row=>row.op==='policy.save').length;
   await limit.fill('1');await total.fill('2');await save.click();
   const error=quotaSheet.locator('[data-adm-error]');
   assert.match(await error.innerText(),/当前 1 张.*调高每台的「最多」/);
   assert.ok(await error.evaluate(node=>node.getBoundingClientRect().bottom<=node.closest('dialog').getBoundingClientRect().bottom+1));
   assert.equal(calls.filter(row=>row.op==='policy.save').length,savesBefore);
   await limit.fill('3');assert.equal(await error.isVisible(),false);await save.click();await quotaSheet.waitFor({state:'hidden'});
   const edited=calls.filter(row=>row.op==='policy.save').at(-1).args;
   assert.equal(edited.userId,peer);assert.equal(edited.total,2);assert.deepEqual(edited.limits,{[machine]:3});
   assert.equal(users.find(row=>row.id===peer).limits[machine],3);

   await page.locator('[data-adm-user=pending-member] [data-adm-edit]').click();
   assert.equal(await limit.isDisabled(),true);
   await quotaSheet.locator('[data-adm-machine]').check();
   assert.equal(await limit.inputValue(),'4','a newly selected server starts with all its cards');
   assert.equal(await total.inputValue(),'0','the administrator chooses the simultaneous cap');
   await quotaSheet.locator('[data-sheet-close]').first().click();await quotaSheet.waitFor({state:'hidden'});
   await page.locator('[data-adm-user=pending-member] [data-adm-full]').click();await page.locator('.sg-confirm [data-confirm-go]').click();await page.locator('.sg-confirm').waitFor({state:'detached'});
   assert.equal(calls.filter(row=>row.op==='policy.full').length,1);assert.equal(users.find(row=>row.id==='pending-member').total,4);await page.locator('[data-adm-user=pending-member] [data-adm-full]').waitFor({state:'detached'});
   await page.evaluate(()=>{location.hash='#admin/maintenance';});const globalToggle=page.locator('[data-adm-scope=all] [data-maintenance-settings]');await globalToggle.waitFor();
   await globalToggle.click();await page.locator('#maintenance-settings-reason').fill('隔离测试维护');
   await page.locator('#maintenance-settings-dialog [type=submit]').click();await page.locator('#maintenance-settings-dialog').waitFor({state:'hidden'});
   assert.equal(state.operationalMaintenance.global.reason,'隔离测试维护');assert.equal(await globalToggle.getAttribute('aria-checked'),'true');
   await globalToggle.click();await page.locator('.sg-confirm [data-confirm-go]').click();await page.locator('.sg-confirm').waitFor({state:'detached'});assert.equal(state.operationalMaintenance.global,null);
   await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-adm-scope=all] [data-maintenance-settings]'));
   assert.equal(await globalToggle.getAttribute('aria-checked'),'false');assert.equal(await globalToggle.evaluate(node=>document.activeElement===node),true);
   await globalToggle.click();await page.evaluate(()=>{location.hash='#resources';});
   await page.locator('#maintenance-settings-dialog').waitFor({state:'detached'});assert.equal(await page.locator('[data-nav=resources][aria-current=page]').count(),1,'leaving admin also closes and removes its maintenance dialog');
   await page.evaluate(()=>{location.hash='#admin/maintenance';});await globalToggle.waitFor();await globalToggle.click();await page.locator('#maintenance-settings-dialog [data-sheet-close]').first().click();await page.locator('#maintenance-settings-dialog').waitFor({state:'hidden'});
   await page.evaluate(()=>{location.hash='#admin/cloud';});await page.locator('#admin-section-cloud').filter({hasText:'未连接'}).waitFor();
   for(let round=0;round<2;round++){await page.locator('#cloud-auth-begin').click();await page.locator('#cloud-auth-check').click();await page.waitForFunction(()=>document.querySelector('#cloud-auth-status')?.textContent==='云盘已连接。');await page.locator('#cloud-auth-disconnect').click();await page.waitForFunction(()=>document.querySelector('#cloud-auth-status')?.textContent==='已断开。');}
   await page.evaluate(()=>{location.hash='#admin/server-display';});
   const switcher=page.getByRole('switch',{name:'未开通服务器显示匿名忙碌数据'});
   await switcher.waitFor();
   assert.equal(await switcher.getAttribute('aria-checked'),'true');
   await switcher.press('Space');
   await page.locator('[data-anonymous-busy][aria-checked=false]').waitFor();
   assert.equal(await switcher.evaluate(node=>document.activeElement===node),true);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
   await page.screenshot({path:join(shots,role+'-'+width+'-server-display.png'),animations:'disabled'});
   await switcher.click();
   await page.locator('[data-anonymous-busy][aria-checked=true]').waitFor();
   assert.deepEqual(calls.filter(row=>row.op==='settings.anonymous-busy.set').map(row=>row.args.enabled),[false,true]);
   await page.evaluate(()=>document.fonts.ready);await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-admin.png'),fullPage:true});
   for(const room of ['members','cloud']){await page.evaluate(room=>{location.hash='#admin/'+room;},room);await page.screenshot({animations:'disabled',path:join(shots,role+'-'+width+'-admin-'+room+'.png'),fullPage:true});}
  }
  const ownJob={machine,userId:owner,ownerId:owner,username:'alice',project:'vision',cards:1,createdAt:'2026-10-14T11:00:00.000Z',argv:['true'],placement:{gpuIndices:[0],shared:true,vramMiB:256}};
  state.jobs.push({...ownJob,id:'33333333-3333-4333-8333-333333333333',name:'短',state:'RUNNING',assignedIndices:[0]},
   {...ownJob,id:'44444444-4444-4444-8444-444444444444',nodeJobId:'J444444444444',name:'节点排队',state:'PENDING',assignedIndices:[]},
   {...ownJob,id:'55555555-5555-4555-8555-555555555555',name:'平台等待',state:'SUBMITTING',dispatchPending:true,cards:4,placement:undefined,assignedIndices:[]});
  await refreshVisible(page);
  await page.locator('#account-menu-toggle').click();await page.locator('[data-shell-action=quota]').waitFor();assert.equal(await page.locator('[data-shell-action=admin]').isVisible(),role==='admin');
  await page.screenshot({path:join(shots,role+'-'+width+'-account.png'),fullPage:true,animations:'disabled'});
  await page.locator('[data-shell-action=quota]').click();await page.locator('#quota-ledger').waitFor();
  const occupied=page.locator('#quota-ledger .wb-ledger-groups>details').filter({has:page.locator('summary>span',{hasText:/^占用额度$/})});
  const waiting=page.locator('#quota-ledger .wb-ledger-groups>details').filter({hasText:'等待额度（不占额度）'});
  // The cards are counted once, in the heading; each list says how many tasks it holds.
  assert.match(await page.locator('#me-content '+(role==='admin'?'.qt-dial':'.wb-ledger-head strong')).innerText(),role==='admin'?/已占用\s*1\s*张/:/^1 \/ \d+ 张$/);
  assert.match(await occupied.locator('summary>b').innerText(),/^2 个任务$/);assert.match(await waiting.locator('summary>b').innerText(),/^1 个任务$/);
  // The lists are open to begin with: which tasks hold the quota is what this page is for.
  await occupied.getByText('已派发，等待显卡',{exact:true}).waitFor();await waiting.getByText('平台等待',{exact:true}).waitFor();
  // Every refresh rebuilds the ledger (the 15 s poll does the same); a group closed by hand stays closed, the other stays open.
  await occupied.locator('summary').click();
  await rebuilt(page,'#quota-ledger',()=>refreshVisible(page));
  assert.deepEqual(await page.locator('#quota-ledger .wb-ledger-groups>details').evaluateAll(nodes=>nodes.map(node=>node.open)),[false,true]);
  await occupied.locator('summary').click();await waiting.getByText('平台等待',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,'quota ledger fits '+width);
  await page.screenshot({path:join(shots,role+'-'+width+'-quota.png'),fullPage:true,animations:'disabled'});
  if(role==='member'){
   // Full-page screenshots can reset touch emulation. Read the media query with the sizes.
   const device=await context.newCDPSession(page),viewport=page.viewportSize(),w=Math.min(width,1024);
   try{
    if(w!==width)await page.setViewportSize({...viewport,width:w});
    await device.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
    const quota=await page.locator('#page-me :is(button,summary,a[href]):visible').evaluateAll(nodes=>({
     width:innerWidth,coarse:matchMedia('(pointer:coarse)').matches,
     jobs:nodes.filter(n=>n.hasAttribute('data-job-detail')).length>=3,
     small:nodes.flatMap(n=>{const {width,height}=n.getBoundingClientRect();
      return width<43.99||height<43.99?[[n.tagName,n.textContent.trim(),width,height]]:[];})
    }));
    assert.deepEqual(quota,{width:w,coarse:true,jobs:true,small:[]},'expanded member quota '+w);
   }finally{
    await device.detach();if(w!==width)await page.setViewportSize(viewport);
   }
  }
  assert.deepEqual(await page.locator('#room-nav [data-nav]').evaluateAll(nodes=>nodes.map(n=>n.dataset.nav)),['resources','work','jobs','datasets','community']);assert.equal(await page.locator('[data-shell-action=control]').count(),1);assert.equal(await page.locator('#control-strip,#mobile-control,#shell-context').count(),0);
  const touch=await page.locator('#room-nav a,#account-menu-toggle,.command-trigger').evaluateAll(nodes=>nodes.map(node=>{const r=node.getBoundingClientRect();return r.width>=43.99&&r.height>=43.99;}));assert.ok(touch.every(Boolean));
  await page.locator('.command-trigger').click();await page.locator('#control-command').fill('火星');await page.locator('.egg-mars').waitFor();
  await page.screenshot({path:join(shots,role+'-'+width+'-palette.png'),animations:'disabled'});
  await page.locator('#control-command').fill('月球');await page.locator('.egg-moon').waitFor();await page.keyboard.press('Escape');assert.equal(await page.locator('.command-trigger').evaluate(node=>node===document.activeElement),true);
  await page.keyboard.press('Control+k');await page.locator('#control-command').fill('团队训练');await page.locator('[data-command-id="job:'+jobId+'"]').waitFor();await page.keyboard.press('Enter');await page.locator('.jr-drawer.on').waitFor();await page.keyboard.press('Escape');await page.locator('.jr-drawer.on').waitFor({state:'detached'});
  await page.locator('.command-trigger').click();await page.locator('#control-command').fill('新建任务');await page.locator('[data-command-id=submit]').click();await page.locator('.jr-sheet.on [data-sheet-close]').waitFor();await page.screenshot({path:join(shots,role+'-'+width+'-submit.png'),animations:'disabled'});await page.locator('.jr-sheet [data-sheet-close]').click();await page.locator('.jr-sheet.on').waitFor({state:'detached'});
  await page.locator('.command-trigger').click();await page.locator('#control-command').fill('共享实验');await page.locator('[data-command-id^="project:"]').click();await page.locator('[data-nav=work][aria-current=page]').waitFor();
  await page.locator('.command-trigger').click();await page.locator('#control-command').fill(searchDataset);await page.locator('[data-command-id="dataset:'+machine+':'+searchDataset+'"]').click();await page.locator('[data-nav=datasets][aria-current=page]').waitFor();await page.locator('[data-dataset-current]').filter({hasText:searchDataset}).waitFor();await page.locator('[data-dataset-files]').waitFor({state:'visible'});await page.locator('[data-file-path="sample.bin"]').waitFor();assert.equal(await page.locator('[name=dataset-machine]').inputValue(),machine);
  assert.ok(await page.evaluate(()=>document.getAnimations().every(animation=>animation.playState!=='running')),'reduced motion disables animation');
  await page.goto(origin+'/guide');await page.evaluate(()=>document.fonts.ready);await page.screenshot({path:join(shots,role+'-'+width+'-guide.png'),fullPage:true,animations:'disabled'});
  await page.route(identityOrigin+'/**',route=>route.fulfill({contentType:'text/html',body:'统一门户'}));
  await page.goto(origin+'/#resources');await page.locator('#account-menu-toggle').click();
  // Leaving for the main site keeps this tab's place, and the address says where we come from, so it can offer the way back.
  await page.evaluate(()=>{location.hash='jobs';});await page.locator('[data-nav=jobs][aria-current=page]').waitFor();await page.locator('#account-menu').evaluate(node=>{node.open=true;});
  await page.locator('#edit-profile').click();await page.waitForURL(identityOrigin+'/account?from=amax');
  await page.goto(origin+'/#resources');assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),RESUME_STORAGE_KEY),'/#jobs');await page.locator('#account-menu-toggle').click();assert.equal(await page.locator('#switch-label').innerText(),'退出 STARGATE');
  // Top left there is only this site's own mark; the other sites, in the same order as there, are behind the avatar. The
  // menu has one way out and names what it leaves signed in; it lands on our own signed-out page.
  assert.equal(await page.locator('#brand').getAttribute('href'),'#resources');assert.equal(await page.locator('#pass-devices').getAttribute('href'),identityOrigin+'/account?from=amax#network');
  assert.deepEqual(await page.locator('#sites a').evaluateAll(rows=>rows.map(row=>[row.dataset.site,row.getAttribute('href'),row.getAttribute('aria-current')])),[['portal',identityOrigin+'/?from=amax',null],['amax','#resources','page'],['mission',identityOrigin+'/account?from=amax#mission',null]]);
  assert.ok((await page.locator('#sites a').evaluateAll(rows=>rows.map(row=>row.getBoundingClientRect().height))).every(height=>height>=43.99),'every site is a full touch target');
  await page.locator('#sites [aria-current]').click();assert.equal(await page.locator('#account-menu').getAttribute('open'),null,'the current site only closes the panel');
  await page.keyboard.press('Enter');assert.ok(await page.locator('#sites [data-site=portal]').isVisible());// Walking to another site takes a moment; Esc meanwhile stays here, with the panel open and the keyboard where it was.
  await page.emulateMedia({reducedMotion:'no-preference'});await page.locator('#sites [data-site=portal] img').evaluate(picture=>picture.decode());await page.locator('#sites [data-site=portal]').focus();await page.evaluate(()=>{document.activeElement.click();const walking=document.querySelectorAll('.walk').length;document.querySelector('.walk')?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));if(walking!==1)throw Error('no walk');});
  assert.deepEqual(await page.evaluate(()=>[document.querySelectorAll('.walk').length,document.activeElement.dataset.site,document.querySelector('#account-menu').open]),[0,'portal',true]);await page.waitForTimeout(450);assert.equal(await page.locator('#account-menu').evaluate(menu=>menu.open),true,'and nothing is opened later');
  await page.emulateMedia({reducedMotion:'reduce'});await page.keyboard.press('Escape');assert.ok(await page.locator('#account-menu-toggle').evaluate(node=>node===document.activeElement&&!node.parentElement.open));
  await page.locator('#account-menu-toggle').click();
  assert.equal(await page.locator('#pass-scope').textContent(),'只退出 STARGATE，其他网站已有的登录不受影响。');
  await page.locator('#switch-account').click();await page.waitForURL(origin+'/signed-out.html');assert.equal(calls.filter(row=>row.op==='logout').length,1);
  await page.locator('#so-portal').waitFor();assert.equal(await page.locator('#so-portal').getAttribute('href'),identityOrigin+'/?left=amax');assert.equal(await page.locator('#so-account').getAttribute('href'),identityOrigin+'/account');
  assert.equal(await page.locator('#so-switch').getAttribute('href'),'/auth/login?prompt=login');await page.screenshot({path:join(shots,role+'-'+width+'-signed-out.png'),fullPage:true,animations:'disabled'});
  if(role==='admin'&&width===1440){
   identityConfigured=false;
   for(const demo of [false,true]){
    staticDemo=demo;
    await page.goto(origin+'/#admin/members');await page.locator('[data-adm-user]').first().waitFor();
    assert.equal(await page.locator('.adm-lede a').count(),0);
    await page.locator('#account-menu-toggle').click();assert.ok(await page.locator('#edit-profile').isHidden());
    assert.equal(await page.locator('#sites a').count(),0);assert.ok(await page.locator('#sites').isHidden());assert.ok(await page.locator('#pass-devices').isHidden());assert.equal(await page.locator('#pass-scope').textContent(),'只退出这个网站。');
    await page.locator('#switch-account').click();await page.waitForURL(origin+'/auth/login');
    assert.equal(calls.filter(row=>row.op==='logout').length,2,'static demo only signs out of its local fixture');
   }
   staticDemo=false;
  }
  // A linked browser can retry an unconfirmed sign-out, without losing the
  // current account or being sent to the local success page.
  identityConfigured=true;
  const end=identityOrigin+'/application/o/compute/end-session/?client_id=web';
  let exits=0;
  await page.route(origin+'/api/call',route=>{
    const {operation}=route.request().postDataJSON();
    if(operation==='state')return route.fulfill({json:{principal,state,logoutTogether:true}});
    if(operation!=='logout')return route.fallback();
    return ++exits===1?route.fulfill({status:503,json:{error:'暂时无法退出，请稍后再试'}}):
      route.fulfill({json:{result:{loggedOut:true,endSession:end}}});
  });
  await page.goto(origin+'/#resources');await page.locator('#account-menu-toggle').click();
  const leave=page.getByRole('button',{name:'退出登录',exact:true});
  await leave.waitFor();
  assert.equal(await page.locator('#pass-scope').textContent(),'主站、STARGATE 和 Mission 会一起退出。其他设备、命令行和正在跑的任务不受影响。');
  const box=await leave.boundingBox();
  assert.ok(box.width>=43.99&&box.height>=43.99&&box.x>=0&&box.x+box.width<=width+0.5);
  await leave.click();await page.locator('#toast.visible').filter({hasText:'暂时无法退出，请稍后再试'}).waitFor();
  assert.equal(exits,1);assert.equal(new URL(page.url()).origin,origin);
  if(!await leave.isVisible())await page.locator('#account-menu-toggle').click();
  await leave.click();await page.waitForURL(end);assert.equal(exits,2);
  sessionActive=false;
  await page.goto(origin);await page.waitForURL(origin+'/auth/login');assert.equal(await page.locator('#login-dialog,#register-dialog').count(),0);await page.evaluate(()=>document.fonts.ready);await page.screenshot({path:join(shots,role+'-'+width+'-login.png'),fullPage:true,animations:'disabled'});
  assert.deepEqual(errors,[]);assert.deepEqual(requests,[]);await context.close();console.log(role+' '+width+' PASS');
 }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
