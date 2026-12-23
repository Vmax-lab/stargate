// /#admin/members/<business-id> locates that exact member on the admin members table without
// executing any mutation, never falls back to same-name or first-row matches, explains missing
// members and missing permissions clearly, and survives sign-in return and 15 s polling.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {createServer as netServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';

const dir=await mkdtemp(join(tmpdir(),'stargate-admin-member-locate-'));
const reserve=netServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
const origin=`http://127.0.0.1:${port}`;
const bootstrap=join(dir,'bootstrap.json'),password='Admin-Locate-Fixture-2026!';
await writeFile(bootstrap,JSON.stringify({username:'admin',password}));

let server,service,browser;
const errors=[];
try{
  ({server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),bootstrap,origin,secure:false,
    bridge:async(_m,op)=>op==='projects.list'?{projects:[]}:op==='datasets.list'?{datasets:[]}:{},
  }));
  clearInterval(service.executionTimer);service.reconcile=async()=>{};
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));

  const admin=await service.login('admin',password);
  const created=[];
  // Create 20 members including two who share the exact same display name ("同名成员").
  for(let i=1;i<=20;i++){
    const username=`member${String(i).padStart(2,'0')}`;
    const name=i===14||i===15?'同名成员':`成员 ${i}`;
    const user=(await service.invoke(admin.token,'users.create',{username,password,name})).result;
    if(i!==2){
      const pv=service.state(admin.principal).users.find(u=>u.id===user.id).policyVersion;
      await service.invoke(admin.token,'policy.save',{userId:user.id,policyVersion:pv,limits:{[MACHINES[0].id]:1},total:1});
    }
    created.push(user);
  }
  const sameNameA=created[13],sameNameB=created[14],ordinaryMember=created[0];
  const initialPolicyVersion=service.state(admin.principal).users.find(u=>u.id===sameNameB.id).policyVersion;
  const initialTotal=service.state(admin.principal).users.find(u=>u.id===sameNameB.id).total;

  const signIn=async(page,username)=>{
    await page.locator('[name=username]').fill(username);
    await page.locator('[name=password]').fill(password);
    await page.locator('#login button:not([type=button])').click();
  };

  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});

  for(const width of [1440,390,320]){
    // 1. Signed-out admin opening /#admin/members/<id> signs in and lands directly on that exact member.
    const adminCtx=await browser.newContext({viewport:{width,height:760},reducedMotion:'reduce'});
    const page=await adminCtx.newPage();page.setDefaultTimeout(15000);
    page.on('pageerror',e=>{if(!/^ResizeObserver loop/.test(e.message))errors.push(`admin ${width}: `+e.message);});
    const mutations=[];
    page.on('request',req=>{
      if(req.url().endsWith('/api/call')){
        try{
          const op=JSON.parse(req.postData()||'{}').operation;
          if(op&&!/^(state|projects\.list|datasets\.list|cloud\.info|community\.|notifications\.|storage\.|transfers\.|jobs\.)/.test(op))mutations.push(op);
        }catch{}
      }
    });
    await page.clock.install();
    await page.goto(origin+'/#admin/members/'+sameNameB.id);
    await page.locator('#login').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('next'),'#admin/members/'+sameNameB.id);
    await signIn(page,'admin');
    await page.locator(`tr[data-adm-user="${sameNameB.id}"][data-adm-located="true"]`).waitFor();
    assert.equal(await page.evaluate(()=>location.hash),'#admin/members/'+sameNameB.id);

    // Exactly ONE row is marked, matching by business ID (never the same-name sibling or first row).
    assert.equal(await page.locator('tr[data-adm-located="true"]').count(),1);
    assert.equal(await page.locator(`tr[data-adm-user="${sameNameA.id}"][data-adm-located="true"]`).count(),0);
    assert.equal(await page.locator(`tr[data-adm-user="${sameNameB.id}"]`).getAttribute('aria-current'),'true');
    assert.equal(await page.locator('dialog[open]').count(),0,'never opens an edit or approval sheet');
    assert.match(await page.locator('[data-adm-locate-notice]').innerText(),/已定位成员：同名成员（member15）/);
    assert.deepEqual(mutations,[],'zero write operations executed on locate');
    assert.equal(service.state(admin.principal).users.find(u=>u.id===sameNameB.id).policyVersion,initialPolicyVersion);
    assert.equal(service.state(admin.principal).users.find(u=>u.id===sameNameB.id).total,initialTotal);

    // Polling refresh keeps the mark and does not jump the user's scroll position.
    await page.evaluate(()=>scrollTo(0,120));
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const beforeScroll=await page.evaluate(()=>scrollY);
    const label=await page.locator('#sync-label').textContent();
    await page.clock.fastForward(16000);
    await page.waitForFunction(prev=>{const cur=document.querySelector('#sync-label').textContent;return cur!==prev&&cur.startsWith('已同步');},label);
    assert.equal(await page.evaluate(()=>scrollY),beforeScroll,`polling keeps scroll position at ${width}`);
    assert.equal(await page.locator(`tr[data-adm-user="${sameNameB.id}"][data-adm-located="true"]`).count(),1);

    // Pending filter active -> locating an approved member switches back to "全部" and highlights it.
    await page.locator('[data-adm-filter="pending"]').click();
    await page.locator('[data-adm-filter="pending"][aria-pressed="true"]').waitFor();
    await page.evaluate(id=>{location.hash='#admin/members/'+id;},sameNameA.id);
    await page.locator(`tr[data-adm-user="${sameNameA.id}"][data-adm-located="true"]`).waitFor();
    assert.equal(await page.locator('[data-adm-filter="all"]').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('tr[data-adm-located="true"]').count(),1);

    // Missing / not-yet-synced ID -> clear plain-Chinese message and ZERO highlighted rows (never row 0).
    await page.evaluate(()=>{location.hash='#admin/members/missing-user-999';});
    await page.locator('[data-adm-locate-notice][data-adm-locate-state="missing"]').waitFor();
    assert.match(await page.locator('[data-adm-locate-notice]').innerText(),/找不到这位成员.*missing-user-999/);
    assert.equal(await page.locator('tr[data-adm-located="true"]').count(),0);

    // Returning to plain #admin/members clears the locate notice.
    await page.evaluate(()=>{location.hash='#admin/members';});
    await page.locator('[data-adm-locate-notice]').waitFor({state:'detached'});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`no horizontal overflow at ${width}`);
    await adminCtx.close();
  }

  // 2. Non-admin member opening /#admin/members/<existing-id> and /#admin/members/<missing-id>
  // sees the exact same plain-Chinese permission message with zero mounted admin sections.
  const memberCtx=await browser.newContext({viewport:{width:390,height:760},reducedMotion:'reduce'});
  const memberPage=await memberCtx.newPage();memberPage.setDefaultTimeout(15000);
  memberPage.on('pageerror',e=>{if(!/^ResizeObserver loop/.test(e.message))errors.push('member: '+e.message);});
  await memberPage.goto(origin+'/#admin/members/'+sameNameB.id);
  await memberPage.locator('#login').waitFor();
  await signIn(memberPage,ordinaryMember.username);
  await memberPage.locator('#admin-denied [data-admin-denied-note]').waitFor();
  const deniedExisting=await memberPage.locator('#admin-denied [data-admin-denied-note]').innerText();
  assert.match(deniedExisting,/不是管理员/);
  assert.doesNotMatch(deniedExisting,new RegExp(sameNameB.id));
  assert.equal(await memberPage.locator('#admin-content > *').count(),0);

  await memberPage.evaluate(()=>{location.hash='#admin/members/nonexistent-id-404';});
  await memberPage.waitForFunction(()=>location.hash==='#admin/members/nonexistent-id-404');
  assert.equal(await memberPage.locator('#admin-denied [data-admin-denied-note]').innerText(),deniedExisting,'never discloses whether id exists');
  assert.equal(await memberPage.locator('#admin-content > *').count(),0);
  await memberCtx.close();

  assert.deepEqual(errors,[]);
  console.log('PASS admin member locate UI smoke (1440 / 390 / 320 + non-admin + polling)');
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
