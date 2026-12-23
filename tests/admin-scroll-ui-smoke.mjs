// The admin console stays where you scrolled while the page refreshes every 15 s. Each refresh used to rebuild the
// whole member section (and the 维护模式 table); Safari (WebKit) then threw the page back toward the top. Now a
// refresh with nothing new leaves them alone and one with a member change swaps only that row. Real Portal + temporary SQLite, our site
// and a team on its own host, fictional members, 1440 and 390. Runs in Chrome, and in WebKit as well when that
// browser is installed (`npx playwright install webkit`); Chrome never jumped, so the test also checks that the
// table and the rows on screen are still the same elements after a refresh. Opening #admin/<section> on purpose
// still scrolls there. No real nodes.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {createServer as netServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';

const dir=await mkdtemp(join(tmpdir(),'stargate-admin-scroll-'));
const reserve=netServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
const home=`http://gpu.example.localhost:${port}`,team=`http://vision.amax.example.localhost:${port}`;
const bootstrap=join(dir,'bootstrap.json'),homePassword='Admin-Scroll-Local-Fixture-2026!',leadPassword='Admin-Scroll-Lead-Fixture-2026!',memberPassword='Admin-Scroll-Member-Fixture-2026!';
await writeFile(bootstrap,JSON.stringify({username:'admin',password:homePassword}));
const bridge=async(_machine,operation)=>operation==='projects.list'?{projects:[],environmentModes:['oci']}:operation==='datasets.list'?{datasets:[]}:{};
const {server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),bootstrap,secure:false,origin:home,bridge,
  teams:[{id:'vision',name:'视觉组',origin:team,machines:[MACHINES[0].id],bridge}]});
const teamService=service.portals[1];
for(const portal of service.portals){clearInterval(portal.executionTimer);portal.reconcile=async()=>{};}
await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
// Enough fictional members that the table is taller than the window.
const homeAdmin=await service.login('admin',homePassword);
const {password:operatorPassword}=JSON.parse(await readFile(join(dir,'teams/vision/bootstrap.json'),'utf8'));
const operator=await teamService.login('admin',operatorPassword);
await teamService.invoke(operator.token,'users.create',{username:'lead',password:leadPassword,role:'admin'});
// Quotas are set as an administrator would; members with a quota are not waiting for approval, so the order holds.
const sessions={home:[service,homeAdmin,MACHINES[1].id],team:[teamService,operator,MACHINES[0].id]};
const setQuota=async(name,user,total)=>{
  const [portal,session,machine]=sessions[name];
  const policyVersion=portal.state(session.principal).users.find(row=>row.id===user.id).policyVersion;
  await portal.invoke(session.token,'policy.save',{userId:user.id,policyVersion,limits:{[machine]:total},total});
};
const members={};
for(const name of ['home','team']){
  const [portal,session]=sessions[name];members[name]=[];
  for(let index=1;index<=24;index++){
    const user=(await portal.invoke(session.token,'users.create',{username:'member'+String(index).padStart(2,'0'),password:memberPassword,name:'成员'+index})).result;
    await setQuota(name,user,1);members[name].push(user);
  }
}

const engines=[['chromium',chromium,{args:['--host-resolver-rules=MAP *.example.localhost 127.0.0.1'],...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})}]];
if(existsSync(webkit.executablePath()))engines.push(['webkit',webkit,{}]);else console.log('WebKit is not installed here; checking in Chrome only.');
const errors=[],browsers=[];
try{
  let total=0;
  for(const [engine,type,options] of engines){
    const browser=await type.launch({headless:true,...options});browsers.push(browser);
    for(const [name,origin,username,password] of [['home',home,'admin',homePassword],['team',team,'lead',leadPassword]])for(const width of [1440,390]){
      const what=`${engine} ${name} ${width}`;
      const context=await browser.newContext({viewport:{width,height:800},reducedMotion:'reduce'}),page=await context.newPage();
      page.setDefaultTimeout(20000);page.on('pageerror',error=>{if(!/^ResizeObserver loop/.test(error.message))errors.push(what+': '+error.message);});
      await page.clock.install();
      await page.goto(origin+'/auth/login');
      await page.locator('input[name=username]').fill(username);await page.locator('input[name=password]').fill(password);
      await page.locator('#login button:not([type=button])').click();await page.waitForURL(origin+'/');
      await page.locator('#startup-wordmark').waitFor({state:'hidden'});
      await page.evaluate(()=>{for(const dialog of document.querySelectorAll('dialog[open]'))dialog.close();location.hash='#admin/members';});
      await page.locator(`[data-adm-user="${members[name][23].id}"]`).waitFor();
      // Sit in the middle of the member table.
      const target=await page.locator('#admin-section-members').evaluate(section=>{const box=section.getBoundingClientRect();return Math.round(box.top+scrollY+box.height/2-innerHeight/3);});
      await page.evaluate(y=>scrollTo(0,y),target);
      const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      await settle();const before=await page.evaluate(()=>scrollY);
      assert.ok(before>100&&before<await page.evaluate(()=>document.documentElement.scrollHeight-innerHeight-100),`${what}: the page sits mid-table (${before})`);
      // One refresh: the clock passes the 15 s poll and the sync label shows the new time once the page is redrawn.
      const poll=async()=>{
        const label=await page.locator('#sync-label').textContent();await page.clock.fastForward(16000);
        await page.waitForFunction(label=>{const text=document.querySelector('#sync-label').textContent;return text!==label&&text.startsWith('已同步');},label);await settle();
      };
      const mark=()=>page.evaluate(()=>{const table=document.querySelector('#admin-section-members .adm-tbl');table.dataset.kept='1';
        const rows=[...table.querySelectorAll('tbody>tr')].filter(row=>{const box=row.getBoundingClientRect();return box.bottom>0&&box.top<innerHeight;});for(const row of rows)row.dataset.kept='1';return rows.map(row=>row.dataset.admUser);});
      const kept=()=>page.evaluate(()=>({table:!!document.querySelector('#admin-section-members .adm-tbl[data-kept]'),rows:[...document.querySelectorAll('#admin-section-members tr[data-kept]')].map(row=>row.dataset.admUser)}));
      // Nothing new: the page stays put and the section is left as it was.
      const onScreen=await mark();await poll();
      assert.equal(await page.evaluate(()=>scrollY),before,`${what}: a refresh with nothing new keeps the page where it was`);
      assert.deepEqual(await kept(),{table:true,rows:onScreen},`${what}: a refresh with nothing new leaves the table alone`);
      // A quota changed elsewhere: the next refresh shows it and still keeps the page and the table in place.
      // Another administrator changes one member's quota between two refreshes.
      const quota=2-total++%2,changed=members[name][11].id;await setQuota(name,members[name][11],quota);await poll();
      assert.equal((await page.locator(`[data-adm-user="${changed}"] td:nth-child(3)`).innerText()).trim(),`${quota} 张`,`${what}: the refresh shows the new quota`);
      assert.equal(await page.evaluate(()=>scrollY),before,`${what}: a refresh with a change keeps the page where it was`);
      assert.deepEqual(await kept(),{table:true,rows:onScreen.filter(id=>id!==changed)},`${what}: only the changed row is swapped`);
      // The same lower down, on 维护模式.
      const low=await page.locator('#admin-section-maintenance').evaluate(section=>Math.min(document.documentElement.scrollHeight-innerHeight,Math.round(section.getBoundingClientRect().top+scrollY-innerHeight/3)));
      await page.evaluate(y=>scrollTo(0,y),low);await settle();const lower=await page.evaluate(()=>scrollY);
      await page.locator('#admin-section-maintenance .adm-tbl').evaluate(table=>{table.dataset.kept='1';});await poll();
      assert.equal(await page.evaluate(()=>scrollY),lower,`${what}: a refresh keeps the page on 维护模式 too`);
      assert.equal(await page.locator('#admin-section-maintenance .adm-tbl[data-kept]').count(),1,`${what}: a refresh with nothing new leaves 维护模式 alone`);
      // Choosing a section on purpose still brings it to the top.
      await page.evaluate(()=>{location.hash='#admin/maintenance';});await settle();
      // … and to the point where its title is readable: below the sticky header, not under it.
      const {top,y,max,header}=await page.locator('#admin-section-maintenance').evaluate(section=>({top:section.getBoundingClientRect().top,y:scrollY,max:document.documentElement.scrollHeight-innerHeight,header:document.querySelector('#app-topbar').getBoundingClientRect().bottom}));
      assert.ok(top>=header-1&&(top<=header+48||y>=max-2),`${what}: #admin/maintenance scrolls to that section (top ${top}, header ${header}, y ${y} of ${max})`);
      await context.close();
    }
  }
  assert.deepEqual(errors,[]);
  console.log('admin scroll UI smoke passed:',engines.map(([engine])=>engine).join(' + '));
}finally{
  for(const browser of browsers)await browser.close();
  await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});
}
