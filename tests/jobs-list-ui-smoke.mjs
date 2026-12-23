// Task list layout and keyboard use on the real portal (SQLite, cookie HTTP, static assets).
// No node is contacted: the bridge answers reads with empty results and nothing starts.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import {waitForMotion} from './layout-geometry.mjs';
import {createPortalServer} from '../portal-server.mjs';

const dir=await mkdtemp(join(tmpdir(),'gpuq-jobs-list-ui-')),password='Jobs-List-Browser-2026!',errors=[];
let server,service,browser;
try{
  const bootstrap=join(dir,'bootstrap');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));const origin='http://127.0.0.1:'+port;
  ({server,service}=await createPortalServer({database:join(dir,'db'),bootstrap,origin,secure:false,bridge:async(machine,operation)=>{
    if(operation==='projects.list')return {projects:[{project:'vision',ownerId:service.store.users.find(user=>user.username==='alice')?.id}]};
    if(operation==='datasets.list')return {datasets:[]};
    if(operation==='transfers.capabilities')return {protocol:'lan-transfer-v1',enabled:false,sourceReady:false,sources:[]};
    return {};
  }}));
  clearInterval(service.executionTimer);await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  const admin=await service.login('admin',password),user=(await service.invoke(admin.token,'users.create',{username:'alice',password,name:'成员甲'})).result;
  const policyVersion=service.state(admin.principal).users.find(item=>item.id===user.id).policyVersion;
  await service.invoke(admin.token,'policy.save',{userId:user.id,policyVersion,limits:{'gpu-1':2},total:2});
  const at=minutes=>new Date(Date.now()-minutes*60000).toISOString();
  const job=(name,state,extra={})=>{const id=randomUUID();return {id,userId:user.id,username:'alice',name,machine:'gpu-1',project:'vision',cards:1,state,createdAt:at(90),spec:{id,argv:['python','train.py']},...extra};};
  const jobs=[
    job('long-running-name-that-would-push-columns-around',"RUNNING",{startedAt:at(40),gpuRelease:{reason:'idle',attemptId:'A1',releasedAt:Date.now()/1000-600},assignedIndices:[],latestAttempt:{id:'A1',ordinal:1,state:'RUNNING',startedAt:Date.now()/1000-2400,finishedAt:null,exitCode:null,failureReason:null}}),
    job('queued',"PENDING",{queueReason:'等待 1 张空闲显卡。'}),
    job('finished',"SUCCEEDED",{startedAt:at(60),finishedAt:at(30)}),
    job('failed',"FAILED",{startedAt:at(60),finishedAt:at(10),error:'CUDA out of memory',exitCode:137}),
    job('unconfirmed',"UNKNOWN",{startedAt:at(20)}),
    job('checking',"SUBMITTING",{dispatchPending:false}),
    job('refused',"FAILED",{notSubmitted:true,finishedAt:at(2),failureCode:'SHARED_VRAM_LIMIT',
      error:'GPU 0 申请共享显存 24481 MiB，超过上限 24448 MiB。请调低显存或改用整卡。'})];
  service.store.jobs.push(...jobs);service.save();const failedId=jobs[3].id;
  // Only transform and opacity move (visibility only flips at the end of the drawer's slide).
  const movingProperties=()=>[...document.querySelectorAll('#jobs-room *,.jr-layer *,#jobs-new')].flatMap(el=>[getComputedStyle(el),getComputedStyle(el,'::before'),getComputedStyle(el,'::after')]
    .flatMap(style=>{const durations=style.transitionDuration.split(', ');return style.transitionProperty.split(', ').filter((name,i)=>parseFloat(durations[i%durations.length])>0&&!['transform','translate','scale','opacity','visibility'].includes(name));}).map(name=>String(el.className||el.tagName)+': '+name));
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  for(const width of [1440,390,320]){
    const context=await browser.newContext({viewport:{width,height:820}}),page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
    const login=await page.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:'alice',password,client:'browser'}});assert.equal(login.ok(),true);
    await page.goto(origin+'/#jobs');await page.locator('[data-nav=jobs][aria-current=page]').waitFor();await page.locator('.jr-row').nth(4).waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll at '+width);
    // Beside the title: every task the horizon counts. Over the list: whose tasks it shows, and as many as it has rows.
    const total=await page.locator('.jr-tele b').evaluateAll(nodes=>nodes.reduce((sum,node)=>sum+Number(node.textContent),0)),shown=async()=>[await page.locator('#page-eyebrow').textContent(),await page.locator('.jr-scope').textContent()].join(' / ');
    assert.equal(await shown(),`全部 ${total} 个任务 / 我提交的 ${await page.locator('.jr-row').count()} 个`);
    await page.locator('[data-scope=all]').click();assert.equal(await shown(),`全部 ${total} 个任务 / 全部 ${total} 个`);
    await page.locator('[data-scope=mine]').click();
    // Every state sits in the same right-hand column; on wide screens the header lines up with each row.
    const rights=await page.locator('.jr-row .jr-state').evaluateAll(nodes=>nodes.map(node=>Math.round(node.getBoundingClientRect().right)));
    assert.equal(new Set(rights).size,1,'state column at '+width+': '+rights);
    if(width===1440){
      // The status dot (column one) is drawn 2px larger for unknown; the text columns must match exactly.
      const head=await page.locator('.jr-head > span').evaluateAll(nodes=>nodes.slice(1).map(node=>Math.round(node.getBoundingClientRect().left)));
      for(const lefts of await page.locator('.jr-row').evaluateAll(rows=>rows.map(row=>[...row.children].slice(1).map(cell=>Math.round(cell.getBoundingClientRect().left)))))assert.deepEqual(lefts,head,'columns line up');
    }else assert.equal(await page.locator('.jr-head').isVisible(),false);
    assert.match(await page.locator('.jr-row',{hasText:'finished'}).innerText(),/用时 30:00/);
    assert.match(await page.locator('.jr-row',{hasText:'unconfirmed'}).locator('.jr-word').innerText(),/状态待核对/);
    const released=page.locator('.jr-row',{hasText:'long-running'});
    await released.getByText('已释放显卡：30 分钟没有用到显卡，任务继续以仅 CPU 运行',{exact:true}).waitFor();
    await released.click();
    const note=page.locator('.jr-drawer.on .jr-hint').filter({hasText:'已释放显卡'});
    await note.waitFor();
    await page.locator('.jr-drawer.on [data-cancel]').click();
    const confirm=page.locator('.sg-confirm[open]');
    await confirm.locator('[data-confirm-go]').waitFor();
    assert.ok(await confirm.evaluate(n=>{
      const back=n.querySelector('[data-confirm-back]'),a=back.getBoundingClientRect(),b=n.querySelector('[data-confirm-go]').getBoundingClientRect();
      return document.activeElement===back&&(b.left-a.right>=7||b.top-a.bottom>=7);
    }),'the safe default and its focus ring stay clear of the destructive action');
    await confirm.locator('[data-confirm-back]').click();await confirm.waitFor({state:'hidden'});
    assert.match(await note.innerText(),/任务继续以仅 CPU 运行.*原申请1 张/);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.keyboard.press('Escape');
    await page.locator('.jr-drawer.on').waitFor({state:'detached'});
    // Count band: one number per state mark, over every task in the list.
    const band=()=>page.locator('.jr-tele li').evaluateAll(items=>items.map(item=>item.innerText.replace(/\s+/g,' ').trim()));
    assert.deepEqual(await band(),['1 运行中','1 排队中','2 待核对','2 失败','1 已完成','0 取消 · 让位']);
    const checking=page.locator('.jr-row',{hasText:'checking'});
    assert.match(await checking.locator('.jr-word').innerText(),/待核对/);
    await checking.click();
    const check=page.locator('.jr-drawer.on');
    assert.doesNotMatch(await check.locator('.jr-hud').innerText(),/已等待|排队中|等待调度器/);
    assert.match(await check.locator('.jr-next').innerText(),/按原编号查询/);
    assert.equal(await check.locator('.jr-trk li.unk .jr-k').innerText(),'排队');
    assert.equal(await check.locator('[data-priority]').count(),0);
    await page.keyboard.press('Escape');
    const refusal=page.locator('.jr-row',{hasText:'refused'});
    assert.match(await refusal.locator('.jr-word').innerText(),/未派发/);
    await refusal.click();
    const detail=page.locator('.jr-drawer.on');
    assert.match(await detail.locator('.jr-next').innerText(),/24481 MiB.*24448 MiB/);
    // Stop at submission. On phones a full failure caption here would overlap the next stage.
    const track=detail.locator('.jr-trk');
    assert.equal(await track.locator('li:first-child.end-err').count(),1);
    assert.ok(await track.evaluate(node=>{
      const [submit,queue]=[...node.querySelectorAll('.jr-k')].map(label=>label.getBoundingClientRect());
      return submit.right<=queue.left;
    }),'submission and queue labels fit '+width);
    assert.equal(await detail.locator('.jr-sky .ahead').count(),0);
    await detail.locator('[data-log]').filter({hasText:'没有运行日志'}).waitFor();
    assert.doesNotMatch(await detail.locator('.jr-next').innerText(),/日志末尾/);
    await detail.locator('[data-tab=diag]').click();
    await detail.locator('.diagnostic-summary').waitFor();
    assert.match(await detail.locator('.diagnostic-summary').innerText(),/24448 MiB/);
    await detail.locator('[data-recover="jobs.watch"]').click();
    await detail.locator('[data-native-observation]').filter({hasText:'未运行训练'}).waitFor();
    await detail.locator('[data-recover="jobs.completion"]').click();
    assert.match(await detail.locator('[data-job-completion]').innerText(),/未派发.*24448 MiB/);
    assert.ok(await detail.evaluate(node=>node.scrollWidth<=node.clientWidth),'refusal fits '+width);
    await page.keyboard.press('Escape');
    // A search narrows the rows, not the band.
    await page.locator('.jr-search').fill('queued');await page.waitForFunction(()=>document.querySelectorAll('.jr-row').length===1);
    assert.deepEqual(await band(),['1 运行中','1 排队中','2 待核对','2 失败','1 已完成','0 取消 · 让位']);
    await page.locator('.jr-search').fill('');await page.waitForFunction(()=>document.querySelectorAll('.jr-row').length===7);
    // Progress column: unconfirmed is hatched and says 未知, never 0 %; a task that reports nothing says so; queued has none.
    const progress=label=>page.locator('.jr-row',{hasText:label}).locator('.jr-progress');
    assert.match(await progress('unconfirmed').innerText(),/未知/);assert.equal(await progress('unconfirmed').locator('.jr-tape.unknown').count(),1);
    assert.match(await progress('long-running').innerText(),/未上报/);
    assert.equal(await progress('queued').evaluate(node=>node.classList.contains('na')),true);
    assert.match(await page.locator('.jr-row',{hasText:'long-running'}).locator('.jr-when').innerText(),/^T\+00:40:\d\d$/);
    // Key controls are at least 44px at every width; a running dot beats once per new sample, so nothing on the page repeats without end.
    await waitForMotion(page);assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('#jobs-room .jr-seg button,#jobs-room .jr-search,#jobs-new,#jobs-history-trash,#jobs-room .jr-row')].filter(el=>el.offsetParent&&(el.getBoundingClientRect().height<43.99||el.getBoundingClientRect().width<43.99)).map(el=>el.textContent.trim()||el.className)),[],'small targets at '+width);
    assert.deepEqual(await page.evaluate(()=>document.getAnimations().filter(motion=>motion.effect.getTiming().iterations===Infinity).map(motion=>motion.animationName)),[]);
    // Keyboard: the row shows a ring, Enter opens the drawer with focus inside and the page behind inert; Escape gives focus back.
    const row=page.locator('.jr-row',{hasText:'failed'});await row.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
    assert.match(await row.evaluate(node=>getComputedStyle(node).boxShadow),/2px/);
    await page.keyboard.press('Enter');await page.locator('.jr-drawer.on').waitFor();
    assert.ok(await page.evaluate(()=>document.querySelector('.jr-drawer').contains(document.activeElement)),'focus moves into the drawer');
    assert.equal(await page.evaluate(()=>document.querySelector('.shell').inert),true);
    // Drawer: readouts and a track instead of arcs (no SVG circles), a plain scrim, 44px controls, only transform and opacity move.
    const drawer=page.locator('.jr-drawer.on');await drawer.evaluate(node=>Promise.all(node.getAnimations({subtree:true}).filter(motion=>motion.effect.getTiming().iterations!==Infinity).map(motion=>motion.finished)));
    assert.equal(await drawer.locator('circle').count(),0);assert.equal(await drawer.locator('.jr-ro').count(),1,'a finished task has its duration and no empty readings');
    assert.match(await drawer.locator('.jr-trk li.end-err').innerText(),/结束 · 失败/);
    assert.equal(await page.locator('.jr-scrim').evaluate(node=>getComputedStyle(node).backdropFilter),'none');
    assert.deepEqual(await drawer.evaluate(node=>[...node.querySelectorAll('.jr-dr-acts button,.jr-tabs button,.jr-next button')].filter(el=>el.getBoundingClientRect().height<43.99||el.getBoundingClientRect().width<43.99).map(el=>el.textContent.trim()||el.getAttribute('aria-label'))),[]);
    assert.deepEqual([...new Set(await page.evaluate(movingProperties))],[]);
    assert.equal(await drawer.evaluate(node=>getComputedStyle(node).transitionProperty),'transform');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll with the drawer open at '+width);
    // The server's name comes first and leads to its cards; then the copy-link button, which shows a focus ring, and copies the task's own address.
    await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>'seeServer' in (document.activeElement?.dataset||{})),true);
    await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>'copyLink' in (document.activeElement?.dataset||{})),true);
    assert.match(await page.evaluate(()=>{const style=getComputedStyle(document.activeElement);return style.outlineStyle+' '+style.outlineWidth;}),/solid 2px/);
    await page.evaluate(()=>{window.copied=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:text=>{window.copied.push(text);return Promise.resolve();}}});});
    await page.keyboard.press('Enter');await page.waitForFunction(()=>window.copied?.length===1);
    assert.equal(await page.evaluate(()=>window.copied[0]),origin+'/#jobs/'+failedId);
    // The task drawer uses ordinary Tab stops, unlike the diagnostics sheet's roving tabindex.
    await drawer.locator('[data-tab=log]').focus();
    await page.keyboard.press('Tab');
    const output=drawer.locator('[data-tab=out]');
    assert.ok(await output.evaluate(n=>{
      const s=getComputedStyle(n);
      return n.matches(':focus-visible')&&s.outlineStyle==='solid'&&parseFloat(s.outlineWidth)>=2&&s.outlineColor==='rgb(237, 238, 240)';
    }));
    await page.keyboard.press('Enter');assert.equal(await output.getAttribute('aria-selected'),'true');
    await page.keyboard.press('Shift+Tab');await page.keyboard.press('Enter');
    assert.equal(await drawer.locator('[data-tab=log]').getAttribute('aria-selected'),'true');
    await page.keyboard.press('Escape');await page.locator('.jr-drawer.on').waitFor({state:'detached'}).catch(()=>{});
    await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));
    assert.equal(await page.evaluate(()=>document.activeElement?.closest('.jr-row')?.textContent.includes('failed')),true,'focus returns to the row');
    assert.equal(await page.evaluate(()=>document.querySelector('.shell').inert),false);
    // The submit button of the new-task sheet stays on screen at every width.
    await page.locator('#jobs-new').click();const submit=page.locator('.jr-sheet.on .jr-actions .jr-btn.primary');await submit.waitFor();
    await page.locator('.jr-sheet.on').evaluate(node=>Promise.all(node.getAnimations().map(motion=>motion.finished.catch(()=>{}))));
    const box=await submit.boundingBox();assert.ok(box&&box.y+box.height<=820&&box.x+box.width<=width,'submit visible at '+width+': '+JSON.stringify(box));
    if(process.env.UI_SCREENSHOTS)await page.screenshot({path:join(process.env.UI_SCREENSHOTS,`jobs-sheet-${width}.png`)});
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-sheet.on'));
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'jobs-new','focus returns to the new-task button');
    await context.close();
    // Reduced motion: the run pulse stands still as a faint halo and the drawer arrives without a transition.
    const still=await browser.newContext({viewport:{width,height:820},reducedMotion:'reduce'}),quiet=await still.newPage();quiet.on('pageerror',error=>errors.push(error.message));
    assert.equal((await quiet.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:'alice',password,client:'browser'}})).ok(),true);
    await quiet.goto(origin+'/#jobs');await quiet.locator('.jr-row').nth(4).waitFor();
    assert.deepEqual(await quiet.locator('.jr-row .jr-dot.run').evaluate(node=>{const style=getComputedStyle(node,'::after');return [style.animationName,style.opacity];}),['none','0.3']);
    await quiet.locator('.jr-row',{hasText:'failed'}).click();await quiet.locator('.jr-drawer.on').waitFor();
    assert.equal(await quiet.locator('.jr-drawer').evaluate(node=>getComputedStyle(node).transitionDuration),'0s');
    assert.ok(await quiet.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll, reduced motion, at '+width);
    await still.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS jobs list 1440/390/320: count band, progress column, aligned columns, fixed state column, eyebrow follows filter, 44px targets, readout drawer and copy link, focus into drawer and back, inert page, submit on screen, motion on and reduced');
}finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
