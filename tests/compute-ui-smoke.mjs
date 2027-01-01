import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../dist'),origin='https://compute-fixture.test';
const temporary=await mkdtemp(join(tmpdir(),'compute-ui-')),shots=process.env.UI_SCREENSHOTS||temporary;
await mkdir(shots,{recursive:true});
const machines=[{id:'fixture-node-eight',cards:8,model:'Fixture GPU'},{id:'fixture-node-six',cards:6,model:'Fixture GPU'},{id:'fixture-node-unknown',cards:1,model:'Fixture GPU'}];
const task=(id,name,username)=>({id,name,source:'portal',submitter:{name:username,username}});
const own=task('own-job','我的训练','成员甲'),peer=task('peer-job','团队训练','成员乙');
const training=(identity,userId,etaSeconds)=>({...identity,userId,state:'RUNNING',latestAttempt:{ordinal:1,startedAt:1000},
  progress:{reported:true,stale:false,error:null,snapshot:{phase:'train',stepsCompleted:30,stepsTotal:100,
    epochsCompleted:null,epochsTotal:null,etaSeconds,updatedAt:1600,severity:'info',message:null}}});
function host(machine,index){
  return {id:machine.id,reachable:index!==2,checkedAt:'2026-10-15T18:00:00Z',gpuq:{connected:true,health:'ok',schedulableIndices:Array.from({length:machine.cards-3},(_,i)=>i+3)},
    gpus:Array.from({length:machine.cards},(_,index)=>({index,model:'Fixture GPU',memoryUsedMiB:index<3?4096:0,memoryTotalMiB:8192,utilization:index<3?75:0,temperatureC:42,powerDrawW:100,powerLimitW:350,processesAvailable:index!==3,
      processes:index===0?[{pid:101,name:'python',owner:'fixture-user',memoryUsedMiB:4096,task:own}]:index===1?[{pid:102,memoryUsedMiB:1024,task:own},{pid:103,memoryUsedMiB:3072,task:peer}]:index===2?[{pid:104,memoryUsedMiB:4096,task:peer}]:[]})),
    disks:(index===0?['ssd','hdd']:['ssd']).map(name=>({mountPoint:'/fixture/'+name,media:index===1?'hdd':name,roles:index===1?['workspace','datasets']:[name==='ssd'?'workspace':'datasets'],totalBytes:1024**4,usedBytes:256*1024**3,availableBytes:768*1024**3})),
    tasks:[{...peer,state:'QUEUED',priority:'normal',gpuCount:2,assignedGpuIndices:[],updatedAt:'2026-10-15T18:00:00Z'}]};
}
const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}});
try{
  for(const role of ['member','admin'])for(const width of [1440,390,320]){
    const context=await browser.newContext({viewport:{width,height:1000},reducedMotion:'reduce'}),page=await context.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(10000);
    const data={machines,principal:{userId:'member-a',role},users:[{id:'member-a',role,enabled:true,limits:{'fixture-node-eight':1,'fixture-node-six':1},total:0}],jobs:[training(own,'member-a',1500),training(peer,'member-b',null)],gpuq:{stale:false,checkedAt:'2026-10-15T18:00:00Z',hosts:machines.map(host)}};
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());assert.equal(url.origin,origin);
      if(url.pathname==='/')return route.fulfill({contentType:'text/html; charset=utf-8',headers:{'Content-Security-Policy':"style-src 'self'"},body:`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${['fonts.css','starbase.css','shell.css','workbench.css','maintenance-experience.css','engine.css','resources.css','portal-shell.css'].map(name=>'<link rel="stylesheet" href="/'+name+'">').join('')}</head><body class="sb"><main id="main-content"><div class="page-heading"><div><h1 id="page-title">算力</h1></div><div class="heading-actions"></div></div><section id="page-resources"><span id="resource-summary"></span><p id="monitor-status"></p><div id="machine-grid"></div></section></main><script type="module">
        import {resourcesUI} from '/resources-ui.js';
        const fixture=${JSON.stringify(data)};let room='resources',auth;
        const store={principal:fixture.principal,users:fixture.users,jobs:fixture.jobs,production:true,data:{gpuq:fixture.gpuq},usage:()=>0,onAuthChange:callback=>{auth=callback;}};
        const render=resourcesUI(store,{machines:fixture.machines,getPage:()=>room,navigate:page=>{room=page;render();}});
        window.refresh=render;window.fixture=fixture;window.store=store;
        window.leave=()=>{room='work';render();};window.logout=()=>{store.principal=null;auth();};render();
      </script></body></html>`});
      const path=resolve(root,'.'+url.pathname);assert.ok(path.startsWith(root+'/'));
      return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});
    });
    try{
      const row=id=>`[data-resource-machine="${id}"]`,EIGHT=row('fixture-node-eight'),SIX=row('fixture-node-six'),UNKNOWN=row('fixture-node-unknown'),admin=role==='admin';
      const overflow=()=>page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),counts=()=>page.locator('[data-summary]').allTextContents(),detail=page.locator('#resource-detail');
      await page.goto(origin);await page.locator(`${EIGHT} .resource-tower`).first().waitFor();await page.evaluate(()=>document.fonts.ready);
      // The portal CSP blocks inline style attributes; the card strip still forms one column per GPU (four per line on phones).
      assert.equal(await page.locator(`${EIGHT} .resource-towers`).evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(' ').length),width<760?4:8);
      assert.equal(await page.locator(`${EIGHT} .resource-tower`).count(),8);assert.equal(await detail.count(),0,'every server starts folded');
      // D3: totals count opened servers only, card by card; unread cards are their own reading, never free.
      assert.equal(await page.locator('[data-summary]').count(),4);
      assert.deepEqual(await counts(),admin?['6','6','3','2']:['6','6','2','2']);
      assert.equal(await page.locator('[data-summary-excluded]').textContent(),admin?'':'未计入：fixture-node-unknown 未开通');
      assert.match(await page.locator('[data-summary-sample]').textContent(),/^采样 \d\d:\d\d:\d\d$/);
      await page.locator(`${EIGHT} [data-resource-card="1"]`).click();await detail.waitFor();
      assert.equal(await page.locator('#resource-detail .resource-disks .resource-disk').count(),2);
      assert.match(await page.locator('[data-resource-queue-row]').innerText(),/P2 · 2 张/);assert.equal(await page.locator('.resource-queue details').count(),0);
      await page.evaluate(()=>{const sample=structuredClone(window.fixture.gpuq);sample.hosts[0].tasks.push({id:'unconfirmed',state:'UNKNOWN'});window.store.data.gpuq=sample;window.refresh();});
      assert.match(await page.locator('[data-resource-queue-row]').innerText(),/团队训练/);
      assert.match(await page.locator('.resource-queue').innerText(),/另有 1 项任务状态待核对/);
      assert.doesNotMatch(await page.locator('.resource-queue').innerText(),/队列读数未知|提交即开始/);
      assert.equal(await overflow(),false);
      await page.evaluate(()=>{const sample=structuredClone(window.store.data.gpuq);sample.hosts[0].tasks=[{id:'unconfirmed',state:'UNKNOWN'}];window.store.data.gpuq=sample;window.refresh();});
      assert.match(await page.locator('.resource-queue').innerText(),/暂无已确认的排队任务/);
      assert.equal(await page.locator('[data-resource-queue-row]').count(),0);
      await page.evaluate(()=>{window.store.data.gpuq=window.fixture.gpuq;window.refresh();});
      await page.evaluate(()=>{
        const sample=structuredClone(window.fixture.gpuq);sample.hosts[2].reachable=true;
        for(const host of sample.hosts)for(const gpu of host.gpus)gpu.processesAvailable=true;
        sample.hosts[0].disks=sample.hosts[0].disks.map(disk=>({...disk,totalBytes:0,usedBytes:0,availableBytes:0}));
        window.store.data.gpuq=sample;window.refresh();
      });
      assert.deepEqual(await counts(),admin?['8','7','0','3']:['8','6','0','2']);
      await page.evaluate(()=>{const sample=structuredClone(window.store.data.gpuq);sample.hosts[2].reachable=false;window.store.data.gpuq=sample;window.refresh();});
      assert.deepEqual(await counts(),admin?['8','6','1','2']:['8','6','0','2']);assert.equal(/不含|读不到）/.test(await page.locator('body').innerText()),false,'an offline server adds no caveat to the totals');
      assert.equal(await page.locator('.resource-disks .resource-disk.unknown').count(),2);assert.doesNotMatch(await page.locator('.resource-disks').innerText(),/空间不足|0\.0/);
      await page.evaluate(()=>{window.store.data.gpuq=window.fixture.gpuq;window.refresh();});
      const targets=await page.locator('#machine-grid button,#machine-grid summary,.resource-chrome button,.resource-chrome summary,.hero-note summary').evaluateAll(nodes=>nodes.filter(node=>node.getClientRects().length).map(node=>({label:node.getAttribute('aria-label')||node.textContent,width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height})));
      assert.ok(targets.every(r=>r.width>=43.99&&r.height>=43.99),JSON.stringify(targets.filter(r=>r.width<43.99||r.height<43.99)));
      assert.equal(await overflow(),false);
      assert.equal(await page.locator(`${EIGHT} .resource-tower-bar.unknown`).count(),1);
      await page.screenshot({path:join(shots,`compute-${role}-${width}-memory.png`),fullPage:true,animations:'disabled'});
      await page.locator('[data-resource-metric=utilization]').click();assert.equal(await page.locator('[data-resource-metric=utilization]').getAttribute('aria-pressed'),'true');
      assert.equal(await page.locator(`${EIGHT} [data-resource-level]`).first().getAttribute('data-resource-level'),'75');
      assert.equal(await page.locator('#resource-detail [data-resource-gpu]').getAttribute('data-resource-gpu'),'1');assert.match(await detail.innerText(),/我的训练/);assert.match(await detail.innerText(),/团队训练/);
      assert.equal(await page.locator('#resource-detail progress').count(),2);
      assert.equal(await page.getByRole('progressbar',{name:'团队训练 的训练进度',exact:true}).isVisible(),true);
      assert.match(await page.locator('#resource-detail .resource-process-progress').last().innerText(),/30% · 预计剩余 24 分钟（按已用时间估算）/);
      await page.locator(`${EIGHT} [data-resource-card="0"]`).click();assert.equal(await page.locator('#resource-detail [data-resource-gpu]').getAttribute('data-resource-gpu'),'0');
      assert.equal((await detail.innerText()).includes('fixture-user'),admin);
      const bar=page.getByRole('progressbar',{name:'我的训练 的训练进度',exact:true});
      assert.equal(await bar.isVisible(),true);assert.equal(await bar.getAttribute('value'),'30');
      assert.equal(await page.locator('#resource-detail .resource-process-progress small').innerText(),'30% · 预计剩余 25 分钟');
      assert.equal(await bar.evaluate(node=>Math.abs(node.getBoundingClientRect().width-node.parentElement.getBoundingClientRect().width)<1),true);
      for(const scenario of ['estimated','resumed','unreported','invalid','stalled','expired','terminal']){
        await page.evaluate(scenario=>{
          window.store.jobs=structuredClone(window.fixture.jobs);const job=window.store.jobs[0];
          if(scenario==='estimated'||scenario==='resumed'){job.progress.snapshot.etaSeconds=null;job.progress.snapshot.stepsCompleted=50;}
          if(scenario==='resumed')job.latestAttempt.ordinal=2;
          if(scenario==='unreported')job.progress=null;
          if(scenario==='invalid')job.progress={reported:false,error:'invalid progress snapshot'};
          if(scenario==='stalled'||scenario==='expired'){job.progress.stale=true;job.progress.observationStale=scenario==='expired';}
          if(scenario==='terminal')job.state='SUCCEEDED';
          window.refresh();
        },scenario);
        const text=await detail.innerText();
        if(scenario==='estimated'){assert.equal(await bar.getAttribute('value'),'50');assert.match(text,/50% · 预计剩余 10 分钟（按已用时间估算）/);}
        else if(scenario==='resumed'){assert.equal(await bar.isVisible(),true);assert.match(text,/50% · 剩余时间未知/);}
        else{
          assert.equal(await page.locator('#resource-detail progress').count(),0);assert.doesNotMatch(text,/预计剩余/);
          if(scenario==='unreported'||scenario==='invalid')assert.match(text,/进度未上报/);
          if(scenario==='stalled')assert.match(text,/进度停滞（训练上报超时）/);
          if(scenario==='expired')assert.match(text,/进度快照已过期（服务器核验未更新）/);
        }
        assert.equal(await overflow(),false);
      }
      await page.evaluate(()=>{window.store.jobs=structuredClone(window.fixture.jobs);window.refresh();});
      await page.evaluate(()=>window.refresh());assert.equal(await detail.isVisible(),true);
      assert.equal(await overflow(),false);
      await page.screenshot({path:join(shots,`compute-${role}-${width}-gpu.png`),animations:'disabled'});
      // Esc folds the readings and returns focus to the card that opened them.
      await page.keyboard.press('Escape');await detail.waitFor({state:'detached'});assert.equal(await page.locator(`${EIGHT} [data-resource-card="0"]`).evaluate(node=>document.activeElement===node),true);
      await page.locator(`${EIGHT} [data-resource-card="2"]`).click();await detail.waitFor();await page.keyboard.press('Escape');await detail.waitFor({state:'detached'});assert.equal(await page.locator(`${EIGHT} [data-resource-card="2"]`).evaluate(node=>document.activeElement===node),true);
      await page.locator('[data-resource-select="fixture-node-six"]').click();assert.equal(await page.locator(`${SIX} .resource-tower`).count(),6);assert.equal(await page.locator(`${SIX} #resource-detail`).count(),1);
      assert.equal(await page.locator('[data-resource-metric=utilization]').getAttribute('aria-pressed'),'true');assert.equal(await page.locator('.resource-disks .resource-disk').count(),1);
      assert.match(await page.locator('.resource-disks').innerText(),/HDD · 工作区与数据集共用/);assert.doesNotMatch(await page.locator('.resource-disks').innerText(),/SSD/);
      await page.screenshot({path:join(shots,`compute-${role}-${width}-single-disk.png`),fullPage:true,animations:'disabled'});
      // Cards in MIG mode: named in plain words, shown as half cards rather than free, and no scheduler fault.
      await page.evaluate(()=>{const sample=structuredClone(window.fixture.gpuq);for(const [index,instances] of [[4,0],[5,2]])Object.assign(sample.hosts[1].gpus[index],{utilization:null,mig:{enabled:true,instances}});window.store.data.gpuq=sample;window.refresh();});
      assert.deepEqual((await page.locator(`${SIX} .resource-bay-word`).allTextContents()).slice(4),['半卡','半卡']);
      assert.doesNotMatch(await page.locator('body').innerText(),/调度异常/);
      assert.equal(await overflow(),false);
      await page.locator(`${SIX} [data-resource-card="4"]`).click();
      assert.match(await detail.innerText(),/已开启切分但还没切好，暂时用不了/);
      await page.locator(`${SIX} [data-resource-card="5"]`).click();assert.match(await detail.innerText(),/这张卡已切分成 2 个实例（MIG），暂不参与整卡调度/);
      assert.equal(await overflow(),false);
      await page.screenshot({path:join(shots,`compute-${role}-${width}-mig.png`),animations:'disabled'});
      // Card 5 handed to the platform as two half cards, one in use: the card and the totals say so.
      await page.evaluate(()=>{const sample=structuredClone(window.store.data.gpuq);sample.hosts[1].gpuq={...sample.hosts[1].gpuq,capabilities:['mig-slice-v1'],
        migSlices:[{card:5,memoryTotalMiB:42375,memoryUsedMiB:900,jobId:'own-job',state:'busy'},{card:5,memoryTotalMiB:42375,memoryUsedMiB:0,jobId:null,state:'free'}]};
        for(const host of sample.hosts)for(const gpu of host.gpus)gpu.processesAvailable=true;window.store.data.gpuq=sample;window.refresh();});
      assert.match(await detail.innerText(),/切片 1\/2 在用（每片约 41 GiB）/);
      assert.equal(await page.locator('[data-summary-note="free"]').textContent(),'最多在 fixture-node-eight，5 张 · 另有半卡 1 个');
      assert.equal(await overflow(),false);
      await page.screenshot({path:join(shots,`compute-${role}-${width}-slices.png`),animations:'disabled'});
      await page.keyboard.press('Escape');await detail.waitFor({state:'detached'});
      await page.evaluate(()=>{window.store.data.gpuq=window.fixture.gpuq;window.refresh();});
      await page.locator('[data-resource-select="fixture-node-unknown"]').click();assert.equal(await page.locator(`${UNKNOWN} .resource-tower-bar.unknown`).count(),1);assert.match(await page.locator('.resource-disks').innerText(),/未知/);
      await detail.waitFor();await page.evaluate(()=>window.leave());
      assert.equal(await page.locator('.resource-chrome').isHidden(),true);assert.equal(await page.locator('.hero').isHidden(),true);
      await page.evaluate(()=>window.logout());assert.equal(await page.locator('#machine-grid').textContent(),'');
      assert.deepEqual(errors,[]);console.log(`compute ${role} ${width} PASS`);
    }finally{await context.close();}
  }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
