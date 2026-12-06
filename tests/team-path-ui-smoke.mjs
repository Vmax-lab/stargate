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
const origin='http://127.0.0.1:'+port,team=origin+'/vision',bootstrap=join(dir,'bootstrap.json'),statusPath=join(dir,'status.json');
await writeFile(bootstrap,JSON.stringify({username:'admin',password:'Team-Path-Local-Fixture-Only-2026!'}));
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
const admin=await teamService.login('admin',password);
const {item}=(await teamService.invoke(admin.token,'workshop.publish',{key:randomUUID(),package:pluginPackage})).result;
await teamService.invoke(admin.token,'workshop.install',{id:item.id,version:item.version,permissions:['jobs.read']});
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
  await page.locator('input[name=username]').fill('admin');await page.locator('input[name=password]').fill(password);
  await page.locator('#login button').click();
  await page.waitForURL(team+'/');
  await page.locator('#startup-wordmark').waitFor({state:'hidden'});
  await page.locator('#room-nav').waitFor();
  const cookies=await context.cookies(origin);
  assert.deepEqual(cookies.map(cookie=>cookie.name),['team_session_vision']);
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
  // The team login is not a login to our own site, which keeps its own sign-in page.
  await page.goto(origin+'/');await page.waitForURL(origin+'/auth/login');
  assert.deepEqual(errors,[]);
  console.log('Team path UI passed: /vision redirect, sign-in, workspace, guide links, workshop frame, separate login, 1440/390/320.');
}finally{
  await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});
}
