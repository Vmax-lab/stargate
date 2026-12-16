// Task list layout and keyboard use on the real portal (SQLite, cookie HTTP, static assets).
// No node is contacted: the bridge answers reads with empty results and nothing starts.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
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
  service.store.jobs.push(
    job('long-running-name-that-would-push-columns-around',"RUNNING",{startedAt:at(40)}),
    job('queued',"PENDING",{queueReason:'等待 1 张空闲显卡。'}),
    job('finished',"SUCCEEDED",{startedAt:at(60),finishedAt:at(30)}),
    job('failed',"FAILED",{startedAt:at(60),finishedAt:at(10),error:'CUDA out of memory',exitCode:137}),
    job('unconfirmed',"UNKNOWN",{startedAt:at(20)}));
  service.save();
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  for(const width of [1440,390,320]){
    const context=await browser.newContext({viewport:{width,height:820}}),page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
    const login=await page.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:'alice',password,client:'browser'}});assert.equal(login.ok(),true);
    await page.goto(origin+'/#jobs');await page.locator('[data-nav=jobs][aria-current=page]').waitFor();await page.locator('.jr-row').nth(4).waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll at '+width);
    // The eyebrow names the filter in use.
    assert.equal(await page.locator('#page-eyebrow').textContent(),'我提交的');
    await page.locator('[data-scope=all]').click();assert.equal(await page.locator('#page-eyebrow').textContent(),'全队共用');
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
    // Keyboard: the row shows a ring, Enter opens the drawer with focus inside and the page behind inert; Escape gives focus back.
    const row=page.locator('.jr-row',{hasText:'failed'});await row.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
    assert.match(await row.evaluate(node=>getComputedStyle(node).boxShadow),/2px/);
    await page.keyboard.press('Enter');await page.locator('.jr-drawer.on').waitFor();
    assert.ok(await page.evaluate(()=>document.querySelector('.jr-drawer').contains(document.activeElement)),'focus moves into the drawer');
    assert.equal(await page.evaluate(()=>document.querySelector('.shell').inert),true);
    await page.keyboard.press('Escape');await page.locator('.jr-drawer.on').waitFor({state:'detached'}).catch(()=>{});
    await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));
    assert.equal(await page.evaluate(()=>document.activeElement?.closest('.jr-row')?.textContent.includes('failed')),true,'focus returns to the row');
    assert.equal(await page.evaluate(()=>document.querySelector('.shell').inert),false);
    // The submit button of the new-task sheet stays on screen at every width.
    await page.locator('#jobs-new').click();const submit=page.locator('.jr-sheet.on .jr-actions .jr-btn.primary');await submit.waitFor();
    const box=await submit.boundingBox();assert.ok(box&&box.y+box.height<=820&&box.x+box.width<=width,'submit visible at '+width+': '+JSON.stringify(box));
    if(process.env.UI_SCREENSHOTS)await page.screenshot({path:join(process.env.UI_SCREENSHOTS,`jobs-sheet-${width}.png`)});
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-sheet.on'));
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'jobs-new','focus returns to the new-task button');
    await context.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS jobs list 1440/390/320: aligned columns, fixed state column, eyebrow follows filter, focus into drawer and back, inert page, submit on screen');
}finally{await browser?.close();if(server)await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
