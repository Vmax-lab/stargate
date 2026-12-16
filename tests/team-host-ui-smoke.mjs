// Real Portal + temporary SQLite: our site and a team on a host of its own, in Chrome.
// Chrome sends every *.localhost name to this machine and treats it as a secure origin,
// so both hosts are served by the one Portal as in production over HTTPS. The team login
// fits 1440/390/320; our administrator enters the team from our account menu, lands
// signed in there, and comes back. No real nodes.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {createServer as netServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
await writeFile(statusPath,JSON.stringify({version:1,checkedAt:new Date().toISOString(),hosts:MACHINES.map(machine=>({id:machine.id,reachable:true,
  gpus:[{index:0,memoryTotalMiB:24576,memoryUsedMiB:0,utilizationGpu:0,processes:[],processesAvailable:true}],
  gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:[0],jobs:[],capabilities:[]}}))}));
const bridge=async(_machine,operation)=>operation==='projects.list'?{projects:[],environmentModes:['oci']}:operation==='datasets.list'?{datasets:[]}:{};
const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,statusPath,secure:false,origin:home,bridge,
  teams:[{id:'vision',name:'视觉组',origin:team,machines:[MACHINES[0].id],bridge}]});
const teamService=service.portals[1];
for(const portal of service.portals){clearInterval(portal.executionTimer);portal.reconcile=async()=>{};}
await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
// A member of the team, made inside the Portal; the team's first account never signs in by password over the web.
const {password}=JSON.parse(await readFile(join(dir,'teams/vision/bootstrap.json'),'utf8'));
const operator=await teamService.login('admin',password),memberPassword='Team-Host-Member-Fixture-2026!';
const member=(await teamService.invoke(operator.token,'users.create',{username:'seer',password:memberPassword})).result;
await teamService.invoke(operator.token,'policy.save',{userId:member.id,total:1,limits:{[MACHINES[0].id]:1}});
teamService.revokeSession(operator.token);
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
  assert.equal(await page.locator('#brand-site').textContent(),'视觉组','the team site names its team next to the wordmark');
  await page.locator('#account-menu-toggle').click();
  assert.equal(await page.locator('#site-links').isHidden(),true,'a team member sees no other site');
  assert.ok(await page.locator('#edit-profile').isHidden(),'the team does not link to unified account settings');
  assert.equal(await page.locator('#current-account .current-account-role').textContent(),'视觉组 · 成员');
  assert.equal(await page.locator('#pass-portal').isHidden(),true,'no way to our portal from a team site');
  assert.equal(await page.locator('#pass-scope').textContent(),'只退出视觉组。');
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:900});
    const geometry=await inspectGeometry(page,{roots:['#room-nav']});
    assert.deepEqual(geometry.failures,[],JSON.stringify(geometry));
    await page.screenshot({path:join(screenshots,`team-host-workspace-${width}.png`)});
  }
  await page.locator('#switch-account').click();await page.waitForURL(team+'/auth/login');
  assert.deepEqual([...hosts],[new URL(team).host],'the team page only asks its own host');
  await context.close();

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
    assert.equal(await admin.locator('#current-account .current-account-role').textContent(),'视觉组 · 管理员');
  };
  await enterTeam();
  const back=admin.locator('#site-links a',{hasText:'返回主站'});
  assert.ok(await back.isVisible());assert.equal(await back.evaluate(link=>link.href),home+'/');
  for(const width of [1440,390,320]){
    await admin.setViewportSize({width,height:900});
    // Measure once the menu has finished opening.
    await back.evaluate(node=>Promise.all(node.closest('.account-popover').getAnimations().map(animation=>animation.finished)));
    const box=await back.boundingBox();assert.ok(box.height>=44&&box.x>=0&&box.x+box.width<=width,'返回主站 at '+width+': '+JSON.stringify(box));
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
  assert.deepEqual(errors,[]);
  console.log('Team host UI passed: team login 1440/390/320, member workspace on its own host, admin enters from our menu, returns, signs out back to our site.');
}finally{
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});
}
