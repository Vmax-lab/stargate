// Playwright UI check for local dataset import across 1440, 390 and 320 widths.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {credential} from '../dist/service.js';
import {MACHINES} from '../dist/model.js';

const temporary=await mkdtemp(join(tmpdir(),'local-import-ui-'));
const G=1024**3,password='Synthetic-LocalImport-UI-2026!';
const statusPath=join(temporary,'status.json'),bootstrap=join(temporary,'bootstrap.json');
const status=()=>{const checkedAt=new Date().toISOString();return {checkedAt,hosts:MACHINES.map(m=>({id:m.id,checkedAt,reachable:true,gpus:[],gpuq:{connected:true,health:'ok',jobs:[]}}))};};
const refresh=async()=>{await writeFile(statusPath+'.new',JSON.stringify(status()));await rename(statusPath+'.new',statusPath);};
await refresh();await writeFile(bootstrap,JSON.stringify({username:'admin',password}));

const m1=MACHINES[0].id,m2=MACHINES[1].id;
const importsByMachine={[m1]:[],[m2]:[]};
const datasetsByMachine={[m1]:[{dataset:'existing_ds',name:'existing_ds',size:50*G,complete:true,uploadedBy:'builtin-admin',modifiedAt:1792000000}],[m2]:[]};
const inboxItems={[m1]:[
  {name:'tiles_uniform_full',size:290*G,complete:true,modifiedAt:1792000000,possiblyCopying:false},
  {name:'copying_batch',size:12*G,complete:true,modifiedAt:Date.now()/1000-20,possiblyCopying:true},
]};
const calls=[],errors=[],external=[];
const bridge=async(machine,operation,args)=>{
  calls.push({machine,operation,args});
  if(operation==='projects.storage.limits.sync')return {synced:true};
  if(operation==='transfers.list')return {transfers:[]};
  if(operation==='projects.retire.list')return {items:[]};
  if(operation==='projects.quota')return {volumes:[{kind:'shared',media:'hdd',fs:'1',usedBytes:400*G,totalBytes:2000*G,availableBytes:1600*G}]};
  if(operation==='datasets.list')return {datasets:structuredClone(datasetsByMachine[machine]||[]),complete:true};
  if(operation==='projects.list'){
    const disk={mountPoint:'/fixture/data1',roles:['workspace','datasets'],media:'hdd',totalBytes:2000*G,usedBytes:400*G,availableBytes:1600*G,accounting:'quota',
      items:[{kind:'dataset',name:'existing_ds',bytes:50*G},{kind:'inbox',bytes:302*G},{kind:'platform',bytes:8*G},{kind:'untracked',bytes:20*G},{kind:'filesystem',bytes:20*G}]};
    return args.includeUsage?{projects:[],disks:[disk],checkedAt:new Date().toISOString(),complete:true}:{projects:[]};
  }
  if(operation==='datasets.import.sources'){
    if(machine===m2)return {inbox:{available:false,path:'/other/数据集入口',reason:'数据集入口与数据集库不在同一块数据盘上，无法同盘直接移动；本节点暂不提供入口。',items:[],complete:true},usb:[{mountId:'media:BACKUP_USB',name:'BACKUP_USB',totalBytes:512*G,usedBytes:100*G,availableBytes:412*G}]};
    return {inbox:{available:true,path:'/fixture/data1/数据集入口',reason:null,items:structuredClone(inboxItems[m1]),complete:true},usb:[{mountId:'media:LAB_USB',name:'LAB_USB',totalBytes:1024*G,usedBytes:256*G,availableBytes:768*G}]};
  }
  if(operation==='datasets.import.usb.list'){
    if(!args.path)return {mountId:args.usbMount,name:'LAB_USB',path:'',entries:[{name:'2026_scans',path:'2026_scans',type:'directory',size:null},{name:'README.txt',path:'README.txt',type:'file',size:128}]};
    return {mountId:args.usbMount,name:'LAB_USB',path:args.path,entries:[{name:'train.bin',path:args.path+'/train.bin',type:'file',size:4096}]};
  }
  if(operation==='datasets.import.list')return {imports:structuredClone(importsByMachine[machine]||[])};
  if(operation==='datasets.import.start'){
    const row={operationId:args.key,sourceKind:args.sourceKind,mode:args.mode,dataset:args.dataset,userId:args.userId,
      path:args.sourceKind==='inbox'?args.sourceName:args.sourcePath||'LAB_USB',
      state:args.sourceKind==='inbox'?'SUCCEEDED':'RUNNING',
      bytes:args.sourceKind==='inbox'?290*G:128*G,totalBytes:args.sourceKind==='inbox'?290*G:256*G,
      filesDone:args.sourceKind==='inbox'?10:5,filesTotal:10,currentFile:args.sourceKind==='usb'?'train.bin':null,
      canResume:false,
      ...(args.mode==='merge'?{mergedBy:args.userId,skippedDuplicates:2,conflicts:[{sourcePath:'labels.csv',savedAs:'labels.conflict-1.csv',sourceSize:2048,existingSize:1024}]}:{})};
    importsByMachine[machine].unshift(row);
    if(args.sourceKind==='inbox'&&args.mode==='new'){
      datasetsByMachine[machine].push({dataset:args.dataset,name:args.dataset,size:290*G,complete:true,uploadedBy:args.userId,modifiedAt:Date.now()/1000});
    }
    return structuredClone(row);
  }
  if(operation==='datasets.import.cancel'){
    const row=importsByMachine[machine].find(r=>r.operationId===args.operationId);
    if(row){row.state='CANCELED';row.canResume=true;}
    return structuredClone(row);
  }
  if(operation==='datasets.import.resume'){
    const row=importsByMachine[machine].find(r=>r.operationId===args.operationId);
    if(row){row.state='SUCCEEDED';row.bytes=row.totalBytes;row.filesDone=row.filesTotal;row.canResume=false;}
    return structuredClone(row);
  }
  if(operation==='datasets.import.discard'){
    const list=importsByMachine[machine],index=list.findIndex(r=>r.operationId===args.operationId);
    if(index>=0)list.splice(index,1);
    return {operationId:args.operationId,discarded:true,state:'SUCCEEDED'};
  }
  throw Object.assign(Error('未模拟节点操作：'+operation),{status:503});
};

let server,browser,timer;
try{
  const reserved=createServer();await new Promise(resolve=>reserved.listen(0,'127.0.0.1',resolve));const port=reserved.address().port;await new Promise(resolve=>reserved.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const created=await createPortalServer({database:join(temporary,'portal.sqlite'),bootstrap,origin,secure:false,statusPath,bridge,fileLanEndpoints:'{}',directUploadOrigins:'[]'});
  server=created.server;const service=created.service;clearInterval(service.executionTimer);
  const allLimits=Object.fromEntries(MACHINES.map(m=>[m.id,m.cards]));
  Object.assign(service.store.users[0],{name:'管理员乙',limits:allLimits,total:30,approvedAt:new Date().toISOString()});
  const granted={id:'member-granted',username:'member',name:'成员甲',role:'member',enabled:true,total:8,limits:{[m1]:4,[m2]:4},approvedAt:new Date().toISOString()};
  const blocked={id:'member-blocked',username:'blocked',name:'未开通成员',role:'member',enabled:true,total:0,limits:{}};
  for(const u of [granted,blocked]){service.store.users.push(u);service.accounts.insert(u,await credential(password,600000));}
  service.accounts.rename('builtin-admin','管理员乙');service.refreshAccounts();service.save();
  for(const row of MACHINES)service.scheduleStorageRefresh(row.id,0);await service.refreshStorage();
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  timer=setInterval(()=>refresh().catch(()=>{}),2000);
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});

  // Ungranted member sees no servers and gets 403 on local import API.
  {
    const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'}),page=await context.newPage();
    const login=await context.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:'blocked',password,client:'browser'}});assert.equal(login.ok(),true);
    await page.goto(origin+'/#datasets');await page.locator('.dr-none').waitFor({state:'visible'});
    assert.equal(await page.locator('[data-storage-local-import]').count(),0);
    const denied=await context.request.post(origin+'/api/call',{headers:{Origin:origin},data:{operation:'cloud.import.sources',args:{machine:m1}}});
    assert.equal(denied.status(),403);
    await context.close();
  }

  for(const role of ['member','admin'])for(const width of [1440,390,320]){
    importsByMachine[m1]=[];importsByMachine[m2]=[];
    for(const row of MACHINES)service.scheduleStorageRefresh(row.id,0);await service.refreshStorage();
    const context=await browser.newContext({viewport:{width,height:1000},reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',msg=>{if(msg.type()==='error'&&/Content Security Policy/.test(msg.text()))errors.push('CSP: '+msg.text());});
    await page.route('**/*',route=>{if(new URL(route.request().url()).origin!==origin){external.push(route.request().url());return route.abort();}return route.continue();});
    const login=await context.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:role==='admin'?'admin':'member',password,client:'browser'}});assert.equal(login.ok(),true);
    await page.goto(origin+'/#datasets');await page.locator('[data-nav=datasets][aria-current=page]').waitFor();
    await page.waitForFunction(()=>[...document.querySelectorAll('[data-storage-machine]')].every(node=>node.dataset.loading==='false'));

    // Disk mix includes 数据集入口 as its own item.
    const mixText=await page.locator(`[data-storage-machine=${m1}] [data-storage-mix]`).innerText();
    assert.match(mixText,/数据集入口/);

    // Both entry points keep the selected destination.
    await page.locator('#dr-upload-open').click();
    await page.locator('[data-upload-local]').click();
    assert.equal(await page.locator('#dataset-upload[open]').count(),0);
    assert.equal(await page.locator('[data-local-import-machine]').getAttribute('title'),m1);
    const dialog=page.locator('#dr-local-import-sheet');await dialog.waitFor({state:'visible'});
    await dialog.locator('[data-inbox-item=tiles_uniform_full]').waitFor();
    assert.match(await dialog.locator('[data-inbox-item=copying_batch]').innerText(),/可能还在拷贝/);
    assert.equal(await dialog.locator('[data-pick-inbox=copying_batch]').isDisabled(),false,'copying badge does not block import');

    // Check layout: zero horizontal overflow and >=44px touch targets at 1440/390/320.
    const checkLayout=async label=>{
      const info=await page.evaluate(()=>({
        width:innerWidth,
        scrollWidth:document.documentElement.scrollWidth,
        dialogOverflow:(()=>{const d=document.querySelector('#dr-local-import-sheet');return d?.open?d.scrollWidth>d.clientWidth+2:false;})(),
        undersized:[...document.querySelectorAll('#dr-local-import-sheet button')].filter(b=>{
          if(!b.getClientRects().length)return false;
          const min=innerWidth<760?43:(b.classList.contains('jr-x')?31:43);
          return b.getBoundingClientRect().height<min;
        }).map(b=>b.textContent),
      }));
      assert.equal(info.scrollWidth,width,`${role} ${width} ${label} page overflow`);
      assert.equal(info.dialogOverflow,false,`${role} ${width} ${label} dialog overflow`);
      assert.deepEqual(info.undersized,[],`${role} ${width} ${label} button height`);
    };
    await checkLayout('sources');
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText:async value=>{window.copiedInbox=value;},
    }}));
    await dialog.locator('[data-copy-inbox]').click();
    await dialog.locator('#local-import-status').filter({hasText:'Ctrl+L'}).waitFor();
    assert.equal(await page.evaluate(()=>window.copiedInbox),'/fixture/data1/数据集入口');
    if(process.env.UI_SCREENSHOTS)await page.screenshot({path:join(process.env.UI_SCREENSHOTS,role+'-'+width+'-drive.png')});

    if(role==='member'&&width===320){
      // An unconfirmed start locks the draft, but leaves both recovery actions reachable.
      const requests=[];
      await page.route('**/api/call',async route=>{
        const {operation,args}=route.request().postDataJSON();
        if(operation!=='cloud.import.start')return route.fallback();
        requests.push(args);
        if(requests.length>1)return route.fallback(); // The fixture completes the retry.
        await route.fulfill({json:{ok:true,result:{state:'UNKNOWN'}}});
      });
      await dialog.locator('[data-pick-inbox=tiles_uniform_full]').click();
      const submit=dialog.locator('#local-import-form [type=submit]');
      await submit.click();await dialog.locator('#local-import-retry:enabled').waitFor();
      assert.equal(await submit.isDisabled(),true);
      assert.equal(await submit.evaluate(n=>getComputedStyle(n).opacity),'1');
      await dialog.locator('#local-import-pending summary').click();await checkLayout('unknown');
      assert.ok(await dialog.locator('#local-import-check').isEnabled());
      await dialog.locator('#local-import-retry').click();
      await dialog.locator('#local-import-status').filter({hasText:'已导入数据集 tiles_uniform_full'}).waitFor();
      assert.equal(requests.length,2);assert.ok(requests[0].key);assert.deepEqual(requests[1],requests[0]);
      await page.unroute('**/api/call');
    }
    if(role==='member'&&width===1440){
      // 1) Inbox new dataset import.
      await dialog.locator('[data-pick-inbox=tiles_uniform_full]').click();
      assert.equal(await dialog.locator('[name=local-import-dataset]').inputValue(),'tiles_uniform_full');
      await dialog.locator('#local-import-form [type=submit]').click();
      await dialog.locator('#local-import-status').filter({hasText:'已导入数据集 tiles_uniform_full'}).waitFor();

      // 2) Inbox merge existing dataset -> shows conflicts and trash note.
      await dialog.locator('[data-pick-inbox=copying_batch]').click();
      await dialog.locator('[name=local-import-mode]').selectOption('merge');
      await dialog.locator('[name=local-import-existing]').selectOption('existing_ds');
      await dialog.locator('#local-import-form [type=submit]').click();
      await dialog.locator('.dr-local-conflicts').filter({hasText:'labels.conflict-1.csv'}).waitFor();
      assert.match(await dialog.locator('#local-import-list').innerText(),/跳过重复 2 个（已入 7 天回收站）/);

      // 3) USB read-only subfolder browse -> start copy -> progress -> cancel -> resume.
      await dialog.locator('[data-usb-browse="media:LAB_USB"]').click();
      await dialog.locator('[data-usb-enter="2026_scans"]').waitFor();
      await dialog.locator('[data-usb-enter="2026_scans"]').click();
      await dialog.locator('[data-local-usb-entries]').filter({hasText:'train.bin'}).waitFor();
      await dialog.locator('#local-usb-pick-current').click();
      assert.equal(await dialog.locator('[name=local-import-dataset]').inputValue(),'2026_scans');
      await dialog.locator('#local-import-form [type=submit]').click();
      await dialog.locator('#local-import-list progress').waitFor();
      assert.match(await dialog.locator('#local-import-list').innerText(),/请勿拔盘/);
      await dialog.locator('[data-local-cancel]').first().click();
      await dialog.locator('[data-local-resume]').first().waitFor();
      await dialog.locator('[data-local-resume]').first().click();
      await dialog.locator('#local-import-list').filter({hasText:'安全弹出'}).waitFor();
      assert.match(await dialog.locator('#local-import-list').innerText(),/datasets\/2026_scans/);

      // A copy can finish after closing, changing servers and temporarily losing visibility.
      await dialog.locator('[data-pick-usb-root="media:LAB_USB"]').click();
      await dialog.locator('[name=local-import-dataset]').fill('background');
      await dialog.locator('[data-local-target]').filter({hasText:'团队共用 /datasets/background'}).waitFor();
      await dialog.locator('#local-import-form [type=submit]').click();
      const row=dialog.locator('.dr-local-task').filter({hasText:'background'});
      await row.locator('progress').waitFor();
      await dialog.locator('[data-sheet-close]').click();
      await page.locator(`[data-gauge=${m2}]`).click();
      await page.evaluate(()=>{
        Object.defineProperty(document,'hidden',{value:true,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
      });
      Object.assign(importsByMachine[m1][0],{state:'SUCCEEDED',filesDone:10,bytes:256*G});
      await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
      await page.locator('#toast').filter({hasText:'安全弹出'}).waitFor();
      await page.locator(`[data-storage-machine=${m1}] [data-dataset-open=background]`).waitFor({state:'attached'});
      assert.equal(await page.locator(`[data-storage-machine=${m2}] [data-dataset-open=background]`).count(),0);
      await page.locator(`[data-gauge=${m1}]`).click();
      await page.locator(`[data-storage-machine=${m1}] [data-storage-local-import]`).click();
      await row.filter({hasText:'安全弹出'}).waitFor();
    }else{
      // Exercise confirm form & USB browser layout on 390 and 320 widths too.
      await dialog.locator('[data-usb-browse="media:LAB_USB"]').click();
      await dialog.locator('[data-pick-usb-dir="2026_scans"]').click();
      await dialog.locator('[name=local-import-mode]').selectOption('merge');
      await checkLayout('usb-and-form');
    }

    await dialog.locator('[data-sheet-close]').click();await dialog.waitFor({state:'hidden'});

    // Switch to m2 where inbox is on another disk -> shows clear reason while USB still appears.
    await page.locator(`[data-gauge=${m2}]`).click();
    await page.locator(`[data-storage-machine=${m2}] [data-storage-local-import]`).click();
    await dialog.waitFor({state:'visible'});
    await dialog.locator('[data-local-inbox-reason]').filter({hasText:'不在同一块数据盘'}).waitFor();
    assert.equal(await dialog.locator('[data-copy-inbox]').isVisible(),false);
    await dialog.locator('[data-usb-drive="media:BACKUP_USB"]').waitFor();
    await checkLayout('cross-disk-reason');
    await dialog.locator('[data-sheet-close]').click();await dialog.waitFor({state:'hidden'});

    await context.close();
    console.log(role+' '+width+' local-import PASS');
  }

  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
}finally{
  clearInterval(timer);await browser?.close();
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await rm(temporary,{recursive:true,force:true});
}
