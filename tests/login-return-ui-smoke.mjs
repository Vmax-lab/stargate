// Signing in brings you back to the page you were on, `#jobs/<id>` opens that task, and a sign-in that
// runs out while you are typing keeps what you typed. Real portal (SQLite, cookie HTTP, static assets);
// no node is contacted: the bridge answers reads with empty results and nothing starts.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';

const dir=await mkdtemp(join(tmpdir(),'gpuq-login-return-ui-')),password='Login-Return-Browser-2026!',errors=[];
const shots=process.env.UI_SCREENSHOTS||join(dir,'shots');await mkdir(shots,{recursive:true});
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
  const failed=job('failed-run','FAILED',{startedAt:at(60),finishedAt:at(10),error:'CUDA out of memory',exitCode:137}),running=job('running-run','RUNNING',{startedAt:at(40)});
  service.store.jobs.push(failed,running);service.save();
  const signIn=async page=>{await page.locator('[name=username]').fill('alice');await page.locator('[name=password]').fill(password);await page.locator('#login button:not([type=button])').click();};
  const hash=page=>page.evaluate(()=>location.hash);
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  for(const width of [1440,390,320]){
    const context=await browser.newContext({viewport:{width,height:820}}),page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
    await page.clock.install();
    // Not signed in: a task link goes through sign-in and lands on that task.
    await page.goto(origin+'/#jobs/'+failed.id);await page.locator('#login').waitFor();assert.equal(new URL(page.url()).pathname,'/auth/login');
    assert.equal(new URL(page.url()).searchParams.get('next'),'#jobs/'+failed.id);
    await signIn(page);await page.locator('.jr-drawer.on').waitFor();
    assert.equal(new URL(page.url()).pathname,'/');assert.equal(await hash(page),'#jobs/'+failed.id);
    assert.match(await page.locator('.jr-drawer.on .jr-dr-title').innerText(),/failed-run/);
    // Closing goes back to #jobs; opening a row puts that task in the address.
    await page.keyboard.press('Escape');await page.waitForFunction(()=>location.hash==='#jobs');
    await page.locator('.jr-row',{hasText:'running-run'}).click();await page.locator('.jr-drawer.on').waitFor();
    assert.equal(await hash(page),'#jobs/'+running.id);await page.keyboard.press('Escape');await page.waitForFunction(()=>location.hash==='#jobs');
    // A link to a task the list does not have says so instead of doing nothing.
    await page.evaluate(()=>{location.hash='#jobs/00000000-gone';});
    await page.locator('#toast',{hasText:'列表里没有任务 00000000'}).waitFor();assert.equal(await page.locator('.jr-drawer.on').count(),0);
    // Already signed in: the sign-in page sends you straight back; an outside address is never followed.
    await page.goto(origin+'/auth/login?next='+encodeURIComponent('#jobs/'+running.id));await page.locator('.jr-drawer.on').waitFor();
    assert.equal(await hash(page),'#jobs/'+running.id);
    await page.goto(origin+'/auth/login?next='+encodeURIComponent('https://elsewhere.example/'));await page.locator('[data-nav=resources][aria-current=page]').waitFor();
    assert.equal(new URL(page.url()).origin,origin);
    // The sign-in runs out while a new task is half typed: the page stays, with a bar instead of a redirect.
    await page.goto(origin+'/#jobs');await page.locator('#jobs-new').click();
    const command=page.locator('.jr-sheet.on [name=command]');await command.fill('python train.py --epochs 3 # 草稿');
    await context.clearCookies();await page.clock.fastForward(16000);
    const bar=page.locator('#session-expired');await bar.waitFor();
    assert.equal(new URL(page.url()).pathname,'/');assert.equal(await command.inputValue(),'python train.py --epochs 3 # 草稿');
    assert.equal(await bar.locator('a').getAttribute('href'),'/auth/login?next=%23jobs');
    for(const box of await bar.locator('a,button').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON())))assert.ok(box.height>=43.99&&box.right<=innerWidthOf(width),'bar action '+JSON.stringify(box));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll at '+width);
    assert.equal(await bar.evaluate(node=>node.inert||!!node.closest('[inert]')),false,'the bar stays usable above the sheet');
    await page.screenshot({path:join(shots,`session-expired-${width}.png`),animations:'disabled'});
    // Signing in on another tab brings this one back as it was.
    const other=await context.newPage();await other.goto(origin+await bar.locator('a').getAttribute('href'));await signIn(other);await other.locator('[data-nav=jobs][aria-current=page]').waitFor();await other.close();
    await page.evaluate(()=>dispatchEvent(new Event('focus')));await bar.waitFor({state:'hidden'});
    await page.locator('#toast',{hasText:'已重新登录'}).waitFor();
    assert.equal(await command.inputValue(),'python train.py --epochs 3 # 草稿');assert.equal(await page.locator('.jr-sheet.on').count(),1);
    // Nothing typed: the sign-in running out goes straight to sign-in and back to the same page.
    await page.keyboard.press('Escape');await page.locator('.jr-sheet').waitFor({state:'hidden'});
    await context.clearCookies();await page.clock.fastForward(16000);await page.locator('#login').waitFor();assert.equal(new URL(page.url()).pathname,'/auth/login');
    assert.equal(new URL(page.url()).searchParams.get('next'),'#jobs');
    await signIn(page);await page.locator('[data-nav=jobs][aria-current=page]').waitFor();assert.equal(await hash(page),'#jobs');
    await context.close();console.log('login return '+width+' PASS');
  }
  assert.deepEqual(errors,[]);
}finally{await browser?.close();server?.close();clearInterval(service?.executionTimer);await rm(dir,{recursive:true,force:true});}
function innerWidthOf(width){return width;}
