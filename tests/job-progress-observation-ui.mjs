import {refreshVisible} from './starbase-workflows.mjs';
// Real PortalService / SQLite / cookie HTTP / actual static asset routing.
// Native node observations are controlled; no real GPUs, SSH or training starts.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';

const dir=await mkdtemp(join(tmpdir(),'gpuq-real-progress-ui-')),password='Real-Progress-Browser-2026!',errors=[],calls=[],readCalls=[],failedAssets=[];
let server,service,browser,state='RUNNING',memberId;
// A hung training loop whose reporter still beats: updated_at is the 5-second-old heartbeat, but
// progress last advanced 30 minutes earlier (the node's advanced_at, given as progress_age_seconds).
const beat=Date.now()/1000-5;
const progress={reported:true,stale:true,heartbeat_age_seconds:5,progress_age_seconds:1805,snapshot:{sequence:1,phase:'train',epochs_completed:3,epochs_total:10,steps_completed:null,steps_total:null,metrics:{loss:0.5},eta_seconds:60,severity:'error',message:'<img src=x onerror=window.XSS=1>',updated_at:beat}};
try{
  const bootstrap=join(dir,'bootstrap');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));const origin='http://127.0.0.1:'+port;
  ({server,service}=await createPortalServer({database:join(dir,'db'),bootstrap,origin,secure:false,bridge:async(machine,operation,args)=>{
    if(operation==='datasets.list'){
      assert.ok(MACHINES.some(item=>item.id===machine));assert.deepEqual(args,{userId:'builtin-admin',hostAdmin:true});
      readCalls.push(operation);return {datasets:[]};
    }
    if(operation==='datasets.capacity'){
      assert.equal(machine,'gpu-1');assert.deepEqual(args,{userId:memberId,hostAdmin:false});
      readCalls.push(operation);return {available:true,filesystemBytes:4096,availableBytes:2048,reserveBytes:512,usableBytes:1536};
    }
    if(operation==='transfers.capabilities'){
      assert.equal(machine,'gpu-1');assert.deepEqual(args,{userId:memberId});
      readCalls.push(operation);return {protocol:'lan-transfer-v1',enabled:false,sourceReady:false,sources:[]};
    }
    if(operation==='projects.list'){
      assert.equal(machine,'gpu-1');assert.deepEqual(args,{userId:memberId});
      readCalls.push(operation);return {projects:[]};
    }
    calls.push(operation);assert.ok(['sync','watch'].includes(operation));return {nodeJobId:'Jbrowser',state,assignedIndices:[0],progress,latestAttempt:{id:'Abrowser',ordinal:1,state,exit_code:state==='FAILED'?1:null,failure_reason:state==='FAILED'?'native confirmed failure':null}};
  }}));
  clearInterval(service.executionTimer);await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  const admin=await service.login('admin',password),user=(await service.invoke(admin.token,'users.create',{username:'alice',password})).result;
  memberId=user.id;
  const policyVersion=service.state(admin.principal).users.find(item=>item.id===user.id).policyVersion;
  await service.invoke(admin.token,'policy.save',{userId:user.id,policyVersion,limits:{'gpu-1':1},total:1});
  const id=randomUUID();service.store.jobs.push({id,userId:user.id,username:'alice',name:'real-progress-job',machine:'gpu-1',cards:1,state:'RUNNING',spec:{id,argv:['python','train.py']}});service.save();await service.reconcile();
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});const page=await browser.newPage({viewport:{width:390,height:920}});page.on('pageerror',e=>errors.push(e.message));page.on('response',response=>{if(response.url().startsWith(origin)&&response.status()>=400&&!response.url().includes('/api/'))failedAssets.push(response.url());});
  const response=await page.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:'alice',password,client:'browser'}});assert.equal(response.ok(),true,'browser login HTTP '+response.status());
  await page.goto(origin+'/#jobs');await page.locator('[data-nav=jobs][aria-current=page]').waitFor();
  const row=page.locator('.jr-row').filter({hasText:'real-progress-job'});await row.waitFor();assert.match(await row.textContent(),/上次轮次 3\/10/);assert.match(await row.textContent(),/进度停滞/);assert.equal(await row.locator('.jr-dot.run').count(),1);assert.equal(await row.locator('[role=progressbar]').count(),0);assert.equal(await row.locator('img,script').count(),0);
  // Stopped progress keeps its last value greyed, not a live bar, and says when progress stopped: from the
  // advance time, not from the heartbeat (that would say 5 秒前).
  assert.equal(await row.locator('.jr-tape.dim').count(),1);assert.match(await row.locator('.jr-stale').innerText(),/^\s*30 分前停住\s*$/);
  await row.click();const drawer=page.locator('.jr-drawer.on');await drawer.waitFor();
  const stopped=await page.evaluate(t=>{const d=new Date(t*1000);return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');},beat-1800);
  assert.match(await drawer.locator('.jr-ro .jr-stale').innerText(),new RegExp('进度停在 (\\d\\d-\\d\\d )?'+stopped+' · 30 分前'));
  assert.match(await drawer.textContent(),new RegExp('进度从 (\\d\\d-\\d\\d )?'+stopped+' 起没有前进'));
  await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));assert.equal(await page.evaluate(()=>window.XSS),undefined);
  progress.stale=false;progress.progress_age_seconds=5;progress.snapshot.updated_at=Date.now()/1000;progress.snapshot.epochs_completed=10;await service.reconcile();await refreshVisible(page);await page.waitForFunction(()=>document.querySelector('.jr-row [role=progressbar]')?.getAttribute('aria-valuenow')==='100');assert.equal(await page.locator('.jr-row .jr-pct').textContent(),'100%','the bar shows its percentage');
  const checkedAt=Date.now()/1000-300,stored=service.store.jobs[0];stored.progressCheckedAt=new Date(checkedAt*1000).toISOString();service.save();
  const before=JSON.stringify(stored);await refreshVisible(page);
  await page.waitForFunction(()=>document.querySelector('#jobs-room .jr-rows').textContent.includes('进度快照已过期'));
  assert.equal(await row.locator('[role=progressbar]').count(),0);assert.equal(await row.locator('.jr-dot.run').count(),1);assert.equal(await row.locator('.jr-tape.dim').count(),1);
  assert.doesNotMatch(await row.textContent(),/训练上报超时/);assert.equal(JSON.stringify(stored),before);
  // Only the Portal's check is old (the node reports no stall): the grey value is timed from that check and
  // says whether progress still advances is unknown; it never says progress stopped.
  assert.match(await row.locator('.jr-stale').innerText(),/^\s*5 分前核验\s*$/);assert.doesNotMatch(await row.textContent(),/停住|停在/);
  await row.click();await drawer.waitFor();
  const checked=await page.evaluate(t=>{const d=new Date(t*1000);return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');},checkedAt);
  assert.match(await drawer.locator('.jr-ro .jr-stale').innerText(),new RegExp('上次核验 (\\d\\d-\\d\\d )?'+checked+' · 5 分前'));
  assert.match(await drawer.textContent(),new RegExp('节点 (\\d\\d-\\d\\d )?'+checked+' 之后没有更新进度快照；进度是否仍在前进未知。'));
  assert.doesNotMatch(await drawer.textContent(),/停住|进度停在|没有前进/);
  await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));
  assert.equal(await page.locator('body img[src="x"]').count(),0);assert.deepEqual(errors,[]);
  const screenshot=join(dir,'job-progress-390.png');
  await page.screenshot({path:screenshot,animations:'disabled'});
  console.log(JSON.stringify({status:'passed',checks:['real SQLite/cookie HTTP/assets','390px cached progress shows expired observation','no stale live percentage','original lifecycle and receipt unchanged','fresh native report stays fresh','no starts/cancel/retry'],screenshot}));
}finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
