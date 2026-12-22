// Real Portal + temporary SQLite: our site and a team on a host of its own, in Chrome.
// Chrome sends every *.localhost name to this machine and treats it as a secure origin,
// so both hosts are served by the one Portal as in production over HTTPS. The team login
// fits 1440/390/320; our administrator enters the team from our account menu, lands
// signed in there, and comes back. The team's own administrator deletes a stopped member,
// is told why one with unfinished tasks stays, and is never offered the account we enter
// with; our own site keeps its account buttons off. No real nodes.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {createServer as netServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';
import {inspectGeometry} from './layout-geometry.mjs';

const dir=await mkdtemp(join(tmpdir(),'stargate-team-host-')),screenshots=process.env.UI_SCREENSHOTS||join(dir,'shots');
const reserve=netServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
const home=`http://gpu.example.localhost:${port}`,team=`http://vision.amax.example.localhost:${port}`;
const bootstrap=join(dir,'bootstrap.json'),statusPath=join(dir,'status.json'),homePassword='Team-Host-Local-Fixture-Only-2026!';
await writeFile(bootstrap,JSON.stringify({username:'admin',password:homePassword}));
const bridge=async(_machine,operation)=>operation==='projects.list'?{projects:[{project:'demo',ownerId:member.id}],environmentModes:['oci']}:operation==='datasets.list'?{datasets:[]}:{};
const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,statusPath,secure:false,origin:home,bridge,
  teams:[{id:'vision',name:'视觉组',origin:team,machines:[MACHINES[0].id],bridge}]});
const teamService=service.portals[1];
for(const portal of service.portals){clearInterval(portal.executionTimer);portal.reconcile=async()=>{};}
await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
// A member of the team, made inside the Portal; the team's first account never signs in by password over the web.
const {password,id:operatorId}=JSON.parse(await readFile(join(dir,'teams/vision/bootstrap.json'),'utf8'));
const operator=await teamService.login('admin',password),memberPassword='Team-Host-Member-Fixture-2026!';
const member=(await teamService.invoke(operator.token,'users.create',{username:'seer',password:memberPassword})).result;
await teamService.invoke(operator.token,'policy.save',{userId:member.id,total:1,limits:{[MACHINES[0].id]:1}});
// The team's own administrator, a member about to leave, and a stopped member whose task still waits.
const leadPassword='Team-Host-Lead-Fixture-2026!';
await teamService.invoke(operator.token,'users.create',{username:'lead',password:leadPassword,role:'admin'});
const leaver=(await teamService.invoke(operator.token,'users.create',{username:'leaver',password:memberPassword})).result;
const busy=(await teamService.invoke(operator.token,'users.create',{username:'busy',password:memberPassword})).result;
const waiting=randomUUID();
teamService.store.jobs.push({id:waiting,key:waiting,userId:busy.id,ownerId:busy.id,username:'busy',name:'queued-job',machine:MACHINES[0].id,project:'demo',
  spec:{id:waiting,project:'demo',argv:['python','train.py']},state:'PENDING',cards:1,createdAt:new Date().toISOString()});
teamService.save();
await teamService.invoke(operator.token,'users.enabled',{userId:busy.id,enabled:false});
teamService.revokeSession(operator.token);
// The portal has a genuine team queue entry. A waiting loan must never inflate that queue.
const machine=MACHINES[0],borrower=service.store.users[0],loanName='training-'+'X'.repeat(48);
borrower.name='成员甲';
const loan={id:'J123456abcdef',owner:'guest:'+borrower.id,state:'RUNNING',assigned_gpu_indices:[0],name:loanName};
const cards=Array.from({length:machine.cards},(_,index)=>({index,memoryTotalMiB:24576,memoryUsedMiB:index?512:12800,utilization:index?2:73,temperatureC:35,powerDrawW:21,
  processesAvailable:true,processes:index?[]:[{pid:123,name:'hidden-command',memoryUsedMiB:12800,scheduling:{jobId:loan.id,priority:0}}]}));
await writeFile(statusPath,JSON.stringify({checkedAt:new Date().toISOString(),hosts:[{id:machine.id,reachable:true,gpus:cards,
  gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:cards.slice(1).map(g=>g.index),
    jobs:[loan,{...loan,id:'J123456abcd00',state:'PENDING',assigned_gpu_indices:[],name:'hidden-waiting'}]}}]}));
await teamService.refreshGPUQ();
await mkdir(screenshots,{recursive:true});

const browser=await chromium.launch({headless:true,args:['--host-resolver-rules=MAP *.example.localhost 127.0.0.1'],...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
const errors=[],hosts=new Set();
const fits=async(page,width,what)=>{
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${what} has no sideways scroll at ${width}`);
  for(const box of await page.locator('main button:visible, main input:visible').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON())))
    assert.ok(box.height>=44&&box.x>=0&&box.right<=width,`${what} control at ${width}: ${JSON.stringify(box)}`);
};
try{
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>hosts.add(new URL(request.url()).host));
  // The team's own sign-in, on its own host.
  await page.goto(team+'/');
  await page.waitForURL(team+'/auth/login');
  assert.doesNotMatch(await page.content(),/换个团队|gpu\.example/);
  assert.equal(await page.locator('h1 #site').textContent(),'视觉组','the team login names its team');
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:900});
    await fits(page,width,'team login');
    await page.screenshot({path:join(screenshots,`team-host-login-${width}.png`)});
  }
  await page.setViewportSize({width:1440,height:900});
  await page.locator('input[name=username]').fill('seer');await page.locator('input[name=password]').fill(memberPassword);
  await page.locator('#login button').click();
  await page.waitForURL(team+'/');
  await page.locator('#startup-wordmark').waitFor({state:'hidden'});
  await page.locator('#room-nav').waitFor();
  assert.deepEqual((await context.cookies(team)).map(cookie=>cookie.name),['team_session'],'only the team session, kept by the team host');
  assert.deepEqual(await context.cookies(home),[],'nothing of the team reaches our host');
  assert.equal(await page.locator('a.guide-top').evaluate(link=>link.href),team+'/guide');
  assert.equal(await page.locator('#brand-site').textContent(),'视觉组团队站 · 独立账号','the team site says whose it is and that its accounts are its own');
  await page.locator('#account-menu-toggle').click();
  assert.equal(await page.locator('#site-links').isHidden(),true,'a team member sees no other site');
  assert.ok(await page.locator('#edit-profile').isHidden(),'the team does not link to unified account settings');
  assert.equal(await page.locator('#current-account .current-account-role').textContent(),'成员');
  assert.equal(await page.locator('#sites-home').evaluate(link=>link.textContent+link.href),'回团队首页'+team+'/');
  assert.equal(await page.locator('#site-menu').count(),0,'no way to our portal or other sites from a team site');assert.ok(await page.locator('#pass-devices').isHidden());
  assert.equal(await page.locator('#pass-scope').textContent(),'只退出当前团队站。');
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:900});
    const geometry=await inspectGeometry(page,{roots:['#room-nav']});
    assert.deepEqual(geometry.failures,[],JSON.stringify(geometry));
    await page.screenshot({path:join(screenshots,`team-host-workspace-${width}.png`)});
  }
  // The four loan surfaces share real card telemetry. There is no job link or control.
  for(const width of [1440,390,320]){
    const session=await browser.newContext({storageState:await context.storageState(),viewport:{width,height:844},hasTouch:width<760,reducedMotion:'reduce'});
    const screen=await session.newPage(),q=selector=>screen.locator(selector);
    screen.on('pageerror',error=>errors.push(error.message));
    const check=async selector=>{
      const area=q(selector),text=await area.innerText();
      for(const label of ['借用',loanName,'成员甲','GPU 0','12.5 / 24.0 GiB','73%','立即让出'])assert.ok(text.includes(label),selector+' '+label);
      assert.doesNotMatch(text,/hidden-|guest:|J123456/);
      assert.ok(await area.evaluate(el=>el.scrollWidth<=el.clientWidth&&document.documentElement.scrollWidth<=innerWidth),selector+' fits '+width);
    };
    await screen.goto(team+'/#resources');await q('#startup-wordmark').waitFor({state:'hidden'});
    const tower=q('[data-resource-card="0"]');await tower.waitFor();
    assert.equal(await q('[data-summary=free]').innerText(),String(machine.cards-1));
    assert.equal(await q('[data-summary=busy]').innerText(),'1');
    assert.match(await q('[data-summary-note=busy]').innerText(),/可收回 1 张/);
    assert.equal(await q('[data-summary=queued]').innerText(),'1');
    await check('.resource-band');
    assert.equal(await q('.resource-tower.lent').count(),1);
    assert.ok(await tower.evaluate(el=>el.classList.contains('lent')));
    const free=q('[data-resource-card="1"]');
    assert.match(await free.getAttribute('aria-label'),/0\.5 .*2%/);
    await free.click();
    const metrics=await q('[data-resource-gpu="1"] .resource-card-metrics').innerText();
    for(const reading of ['0.5','35','21'])assert.ok(metrics.includes(reading),metrics);
    await tower.click();await check('.resource-gpu-who');
    await q('[data-new-job-gpu="0"]').click();
    const pick=q('.jr-sheet.on [data-gpu="0"]');await pick.waitFor();
    assert.equal(await pick.getAttribute('aria-pressed'),'true');assert.ok(await pick.isEnabled());
    assert.match(await pick.getAttribute('aria-label'),/借用.*成员甲.*73%/);
    assert.equal(await q('.jr-sheet.on .jr-card.s-lent').count(),1);
    assert.ok(await pick.evaluate(el=>el.classList.contains('s-lent')));
    const idle=q('.jr-sheet.on [data-gpu="1"]');
    assert.match(await idle.getAttribute('aria-label'),/空闲.*0\.5 \/ 24\.0 GiB/);
    assert.doesNotMatch(await idle.innerText(),/未知/);
    await check('.jr-sheet.on [data-gpu-note]');
    assert.doesNotMatch(await q('.jr-sheet.on [data-summary]').innerText(),/排队/);
    await screen.keyboard.press('Escape');await screen.evaluate(()=>location.hash='#jobs');
    await q('[data-scope=mine]').click();assert.equal(await q('[data-loan]').count(),0);
    await q('[data-scope=all]').click();await check('[data-loan]');
    assert.match(await q('[data-loan]').innerText(),/只读，不计入本队任务/);
    assert.equal(await q('[data-loan] :is(a,button,input,[tabindex])').count(),0);
    await q('.jr-search').fill('queued-job');assert.equal(await q('[data-loan]').count(),0);
    await q('.jr-search').fill('成员甲');assert.equal(await q('[data-loan]').count(),1);
    if(width===390){
      const original=await readFile(statusPath),sample=JSON.parse(original),host=sample.hosts[0];
      for(let i=1;i<6;i++)host.gpuq.jobs.push({...loan,id:'J123456aaaa0'+i,name:'借用测试'+i,assigned_gpu_indices:[i]});
      host.gpuq.schedulableIndices=host.gpuq.schedulableIndices.filter(i=>i>=6);
      await writeFile(statusPath,JSON.stringify(sample));await teamService.refreshGPUQ();
      await screen.reload();await q('[data-scope=all]').click();await q('.jr-search').fill('');
      const summary=q('[data-loan] summary');await summary.waitFor();
      assert.equal(await summary.innerText(),'6 项借用详情');
      assert.doesNotMatch(await q('[data-loan]').innerText(),/借用测试5/);
      await summary.click();assert.match(await q('[data-loan]').innerText(),/借用测试5/);
      await q('.jr-search').fill('借用测试1');
      assert.match(await q('[data-loan]').innerText(),/借用测试1/);
      assert.doesNotMatch(await q('[data-loan]').innerText(),/借用测试2/);
      await screen.evaluate(()=>location.hash='#resources');
      await q('.resource-band summary').waitFor();
      assert.equal(await q('.resource-tower.lent').count(),6);
      assert.equal(await q('.resource-loans[open]:visible').count(),0);
      await writeFile(statusPath,original);await teamService.refreshGPUQ();
    }
    await session.close();
  }
  await page.locator('#switch-account').click();await page.waitForURL(team+'/auth/login');
  assert.deepEqual([...hosts],[new URL(team).host],'the team page only asks its own host');
  await context.close();

  // The team's own administrator stops a member and deletes them; one whose task still waits stays,
  // with the Portal's own words; the account we enter with is never offered for deletion.
  {
    const leadContext=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'}),lead=await leadContext.newPage();
    lead.on('pageerror',error=>errors.push(error.message));
    await lead.goto(team+'/auth/login');
    await lead.locator('input[name=username]').fill('lead');await lead.locator('input[name=password]').fill(leadPassword);
    await lead.locator('#login button').click();await lead.waitForURL(team+'/');
    await lead.locator('#startup-wordmark').waitFor({state:'hidden'});
    await lead.evaluate(()=>{location.hash='#admin/members';});
    const row=id=>lead.locator(`[data-adm-user="${id}"]`),sheet=lead.locator('.sg-confirm'),go=sheet.locator('[data-confirm-go]');
    await row(leaver.id).waitFor();
    assert.equal(await row(leaver.id).locator('[data-account=delete]').count(),0,'a member still enabled has no 删除');
    assert.equal(await row(operatorId).locator('[data-account]').count(),3,'the account we enter with keeps its three buttons');
    assert.equal(await row(operatorId).locator('[data-account=delete]').count(),0,'the account we enter with is never offered 删除');
    await row(leaver.id).locator('[data-account=enabled]').click();
    assert.equal(await sheet.locator('.jr-confirm-title').textContent(),'停用 leaver？');
    await go.click();await sheet.waitFor({state:'detached'});
    const remove=row(leaver.id).locator('[data-account=delete]');await remove.waitFor();
    assert.equal(await remove.textContent(),'删除');
    assert.match(await remove.getAttribute('class'),/\bdanger\b/,'删除 uses the danger link');
    assert.equal(await row(leaver.id).locator('[data-account=enabled]').evaluate(node=>node.nextElementSibling?.dataset.account),'delete','删除 sits right after 启用');
    for(const width of [1440,390,320]){
      await lead.setViewportSize({width,height:900});
      await remove.scrollIntoViewIfNeeded();
      assert.ok(await lead.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`members page has no sideways scroll at ${width}`);
      const box=await remove.boundingBox();
      assert.ok(box.height>=44&&box.x>=0&&box.x+box.width<=width,`删除 at ${width}: ${JSON.stringify(box)}`);
      await row(leaver.id).locator('[data-account=enabled]').focus();await lead.keyboard.press('Tab');
      assert.deepEqual(await remove.evaluate(node=>[node===document.activeElement,node.matches(':focus-visible'),getComputedStyle(node).outlineStyle]).then(([active,visible,style])=>[active,visible,style!=='none']),[true,true,true],`删除 shows keyboard focus at ${width}`);
      await lead.screenshot({path:join(screenshots,`team-delete-list-${width}.png`)});
    }
    await lead.setViewportSize({width:1440,height:900});
    // A member whose task still waits: one confirmation, then the Portal's refusal as it words it; the row stays.
    await row(busy.id).locator('[data-account=delete]').click();
    assert.equal(await sheet.locator('.jr-confirm-title').textContent(),'删除 busy？');
    await go.click();
    const refusal=sheet.locator('.jr-error');await refusal.waitFor();
    assert.equal(await refusal.textContent(),'只能删除已停用且没有待完成任务的非当前账号。历史任务和文件保留。');
    for(const width of [1440,390,320]){await lead.setViewportSize({width,height:900});await lead.screenshot({path:join(screenshots,`team-delete-refused-${width}.png`)});}
    await lead.setViewportSize({width:1440,height:900});
    await sheet.locator('[data-confirm-back]').click();await sheet.waitFor({state:'detached'});
    assert.ok(await row(busy.id).isVisible(),'the member with a waiting task stays listed');
    assert.ok(teamService.accounts.get(busy.id),'and keeps the account');
    // A stopped member with nothing waiting: one confirmation that says what is kept, then gone from the list.
    await remove.click();
    assert.equal(await sheet.getAttribute('aria-label'),'删除 leaver？');
    assert.equal(await sheet.locator('.jr-confirm-body').textContent(),'删除后不能恢复，这个账号也不能再登录。历史任务和文件会保留。');
    assert.equal(await go.textContent(),'删除');
    for(const width of [1440,390,320]){await lead.setViewportSize({width,height:900});await lead.screenshot({path:join(screenshots,`team-delete-confirm-${width}.png`)});}
    await lead.setViewportSize({width:1440,height:900});
    await go.click();await sheet.waitFor({state:'detached'});
    await row(leaver.id).waitFor({state:'detached'});
    assert.equal(teamService.accounts.get(leaver.id),null,'the account is gone');
    for(const width of [1440,390,320]){await lead.setViewportSize({width,height:900});await lead.screenshot({path:join(screenshots,`team-delete-after-${width}.png`)});}
    // The Portal still refuses the account we enter with, whatever the page offers.
    const {token}=await teamService.login('lead',leadPassword);
    await assert.rejects(teamService.invoke(token,'users.delete',{userId:operatorId}),{message:'这是平台管理员进入团队用的账号，团队不能停用、降级、删除它或改它的密码。'});
    teamService.revokeSession(token);
    await leadContext.close();
  }

  // Our administrator signs in to our site and enters the team from the account menu.
  const ours=await browser.newContext({viewport:{width:1440,height:1000}}),admin=await ours.newPage();
  admin.on('pageerror',error=>errors.push(error.message));
  await admin.goto(home+'/auth/login');
  await admin.locator('input[name=username]').fill('admin');await admin.locator('input[name=password]').fill(homePassword);
  await admin.locator('#login button').click();await admin.waitForURL(home+'/');
  await admin.locator('#startup-wordmark').waitFor({state:'hidden'});
  const enterTeam=async()=>{
    await admin.locator('#account-menu-toggle').click();
    const link=admin.locator('#site-links a',{hasText:'进入团队 · 视觉组'});
    assert.equal(await link.evaluate(node=>node.href),home+'/auth/enter/vision');
    await link.click();await admin.waitForURL(team+'/');
    await admin.locator('#startup-wordmark').waitFor({state:'hidden'});
    await admin.locator('#account-menu-toggle').click();
    assert.equal(await admin.locator('#current-account .current-account-user').textContent(),'@admin','signed in on the team host as its first account');
    assert.equal(await admin.locator('#current-account .current-account-role').textContent(),'管理员');
    assert.equal(await admin.locator('#brand-site').textContent(),'正在代管视觉组');assert.equal(await admin.locator('#switch-label').textContent(),'结束代管并返回');
  };
  await enterTeam();
  const back=admin.locator('#sites-home',{hasText:'返回 STARGATE'});
  assert.ok(await back.isVisible());assert.equal(await back.evaluate(link=>link.href),home+'/');
  for(const width of [1440,390,320]){
    await admin.setViewportSize({width,height:900});
    const box=await back.boundingBox();assert.ok(box.height>=44&&box.x>=0&&box.x+box.width<=width,'返回 STARGATE at '+width+': '+JSON.stringify(box));
  }
  await admin.setViewportSize({width:1440,height:1000});
  await back.click();await admin.waitForURL(home+'/');
  await admin.locator('#startup-wordmark').waitFor({state:'hidden'});
  // Signing out inside the team also leads back to our site, still signed in there.
  await enterTeam();
  await admin.locator('#switch-account').click();await admin.waitForURL(home+'/');
  await admin.locator('#startup-wordmark').waitFor({state:'hidden'});
  await admin.locator('#account-menu-toggle').click();
  assert.ok(await admin.locator('#site-links a',{hasText:'进入团队'}).isVisible(),'back on our site as our administrator');
  // Our own site keeps no account buttons in its console: no 停用, no 删除.
  await admin.keyboard.press('Escape');
  await admin.evaluate(()=>{location.hash='#admin/members';});await admin.locator('[data-adm-user]').first().waitFor();
  assert.equal(await admin.locator('#admin-content [data-account]').count(),0,'our site has no team account buttons');
  assert.deepEqual(errors,[]);
  console.log('Team host UI passed: team login and read-only loan on resources/detail/picker/list at 1440/390/320, member workspace on its own host, team admin deletes a stopped member and sees the refusal for one with a waiting task, admin enters from our menu, returns, signs out back to our site.');
}finally{
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});
}
