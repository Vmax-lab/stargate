// Real Portal + temporary SQLite: a team under a path of our host, in Chrome.
// Sign-in, the workspace, guide links and a workshop plugin all stay below
// /vision/, and the team login does not open our own site. No real nodes.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {createServer as netServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';
import {pluginPackage} from './workshop-test-server.mjs';
import {inspectGeometry} from './layout-geometry.mjs';

const dir=await mkdtemp(join(tmpdir(),'stargate-team-path-')),screenshots=process.env.UI_SCREENSHOTS||join(dir,'shots');
const reserve=netServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
const origin='http://127.0.0.1:'+port,team=origin+'/vision',bootstrap=join(dir,'bootstrap.json'),statusPath=join(dir,'status.json'),homePassword='Team-Path-Local-Fixture-Only-2026!';
await writeFile(bootstrap,JSON.stringify({username:'admin',password:homePassword}));
await writeFile(statusPath,JSON.stringify({version:1,checkedAt:new Date().toISOString(),hosts:MACHINES.map(machine=>({id:machine.id,reachable:true,
  gpus:[{index:0,memoryTotalMiB:24576,memoryUsedMiB:0,utilizationGpu:0,processes:[],processesAvailable:true}],
  gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:[0],jobs:[],capabilities:[]}}))}));
const bridge=async(_machine,operation)=>operation==='projects.list'?{projects:[],environmentModes:['oci']}:operation==='datasets.list'?{datasets:[]}:{};
const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,statusPath,secure:false,origin,bridge,
  teams:[{id:'vision',origin:team,machines:[MACHINES[0].id],bridge}]});
const teamService=service.portals[1];
for(const portal of service.portals){clearInterval(portal.executionTimer);portal.reconcile=async()=>{};}
await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
const {password}=JSON.parse(await readFile(join(dir,'teams/vision/bootstrap.json'),'utf8'));
// The team's first account is ours to enter with; a member of the team signs in by password.
const admin=await teamService.login('admin',password),memberPassword='Team-Path-Member-Fixture-2026!';
const member=(await teamService.invoke(admin.token,'users.create',{username:'seer',password:memberPassword})).result;
await teamService.invoke(admin.token,'policy.save',{userId:member.id,total:1,limits:{[MACHINES[0].id]:1}});
const seer=await teamService.login('seer',memberPassword);
const {item}=(await teamService.invoke(seer.token,'workshop.publish',{key:randomUUID(),package:pluginPackage})).result;
await teamService.invoke(seer.token,'workshop.install',{id:item.id,version:item.version,permissions:['jobs.read']});
await mkdir(screenshots,{recursive:true});

const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
const errors=[],requests=[];
try{
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{const url=new URL(request.url());if(url.origin===origin)requests.push(url.pathname);});
  await page.goto(team);
  await page.waitForURL(team+'/auth/login');
  await page.locator('input[name=username]').fill('seer');await page.locator('input[name=password]').fill(memberPassword);
  await page.locator('#login button').click();
  await page.waitForURL(team+'/');
  await page.locator('#startup-wordmark').waitFor({state:'hidden'});
  await page.locator('#room-nav').waitFor();
  const cookies=await context.cookies(origin);
  assert.deepEqual(cookies.map(cookie=>cookie.name).sort(),['stargate_site','team_session_vision'],'the team session, and which site this browser uses');
  assert.equal(await page.locator('a.guide-top').evaluate(link=>link.href),team+'/guide');
  for(const href of await page.locator('a.copy-help-guide').evaluateAll(links=>links.map(link=>link.href)))assert.ok(href.startsWith(team+'/guide/'),href);
  await page.locator('[data-nav=work]').click();
  const frame=page.frameLocator('#workshop-widgets iframe');
  await frame.locator('#result').filter({hasNotText:'loading'}).waitFor();
  assert.equal(await page.locator('#workshop-widgets iframe').evaluate(node=>node.src),`${team}/workshop/frame/${item.id}/${item.version}`);
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:900});
    const geometry=await inspectGeometry(page,{roots:['#room-nav']});
    assert.deepEqual(geometry.failures,[],JSON.stringify(geometry));
    await page.screenshot({path:join(screenshots,`team-path-${width}.png`)});
  }
  const outside=requests.filter(path=>!path.startsWith('/vision/'));
  assert.deepEqual(outside,['/vision'],'the team page only asked for its own addresses');
  assert.ok(requests.includes('/vision/api/call')&&requests.includes('/vision/runtime.js'));
  // The bare host leads back to the team this browser signed in to.
  await page.goto(origin+'/');await page.waitForURL(team+'/');
  // Switching shows the neutral entrance: no team names, none of our pages.
  await page.goto(origin+'/?switch');await page.locator('form#entrance').waitFor();
  assert.doesNotMatch(await page.content(),/vision|guide|runtime\.js/);
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:900});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'the entrance fits '+width);
    const box=await page.locator('#entrance button').boundingBox();assert.ok(box.height>=44&&box.x>=0&&box.x+box.width<=width,'entrance button at '+width);
    await page.screenshot({path:join(screenshots,`entrance-${width}.png`)});
  }
  await page.locator('input[name=team]').fill('nope');await page.locator('#entrance button').click();
  await page.waitForURL(origin+'/?switch&missing');assert.ok(await page.locator('[role=alert]').isVisible());
  // The team login is not a login to our own site, which keeps its own sign-in page.
  await page.goto(origin+'/auth/login');
  await page.locator('input[name=username]').fill('admin');await page.locator('input[name=password]').fill(homePassword);
  await page.locator('#login button').click();await page.waitForURL(origin+'/');
  await page.locator('#startup-wordmark').waitFor({state:'hidden'});
  // Our administrator enters the team from the account menu, and finds the way back there.
  await page.locator('#account-menu-toggle').click();
  await page.locator('#site-links a',{hasText:'进入团队'}).click();await page.waitForURL(team+'/');
  await page.locator('#startup-wordmark').waitFor({state:'hidden'});
  await page.locator('#account-menu-toggle').click();
  const back=page.locator('#site-links a',{hasText:'返回主站'});
  assert.ok(await back.isVisible());assert.equal(await back.evaluate(link=>link.href),origin+'/');
  await back.click();await page.waitForURL(origin+'/');
  assert.deepEqual(errors,[]);
  console.log('Team path UI passed: /vision redirect, sign-in, workspace, guide links, workshop frame, entrance 1440/390/320, separate login, admin entry, 1440/390/320.');
}finally{
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});
}
