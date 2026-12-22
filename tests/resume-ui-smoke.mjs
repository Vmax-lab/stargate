// Browser verification for /resume: single-use return to the left page, dual tabs keeping
// separate targets, forged storage rejection, disabled sessionStorage fallback, and team 404.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';
import {RESUME_STORAGE_KEY} from '../dist/navigation.js';

const dir=await mkdtemp(join(tmpdir(),'stargate-resume-ui-')),password='Resume-UI-Browser-2026!',errors=[];
let server,service,browser;
try{
  const bootstrap=join(dir,'bootstrap.json');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const home=`http://home.example.localhost:${port}`,team=`http://vision.example.localhost:${port}`;
  ({server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),bootstrap,origin:home,secure:false,bridge:async(_m,op)=>op==='projects.list'?{projects:[]}:op==='datasets.list'?{datasets:[]}:{},
    teams:[{id:'vision',name:'视觉组',origin:team,machines:[MACHINES[0].id],bridge:async()=>({})}],
  }));
  for(const portal of service.portals){clearInterval(portal.executionTimer);portal.reconcile=async()=>{};}
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));

  const admin=await service.login('admin',password);
  const jobId=randomUUID();
  service.store.jobs.push({id:jobId,userId:admin.principal.userId,username:'admin',name:'resume-target',machine:MACHINES[0].id,project:'demo',cards:1,state:'RUNNING',createdAt:new Date().toISOString(),spec:{id:jobId,argv:['true']}});
  service.save();

  browser=await chromium.launch({headless:true,args:['--host-resolver-rules=MAP *.example.localhost 127.0.0.1'],...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  const context=await browser.newContext({viewport:{width:1440,height:820}});
  const login=await context.request.post(home+'/api/login',{headers:{Origin:home},data:{username:'admin',password,client:'browser'}});
  assert.equal(login.ok(),true);

  // 1. Dual tabs: Tab A calls preparePortalReturn from #jobs/<id>, Tab B from #community -> each returns to its own target once.
  const tabA=await context.newPage(),tabB=await context.newPage();
  for(const p of [tabA,tabB])p.on('pageerror',e=>errors.push(e.message));
  await tabA.goto(home+'/#jobs/'+jobId);await tabA.locator('.jr-drawer.on').waitFor();
  const hrefA=await tabA.evaluate(async()=>{
    globalThis.GPUQ_CENTRAL_IDENTITY={portal:'https://portal.example'};
    const {preparePortalReturn}=await import('/team-accounts-ui.js');
    return preparePortalReturn('/account');
  });
  assert.equal(hrefA,'https://portal.example/account?from=amax');
  await tabB.goto(home+'/#community');await tabB.locator('[data-nav=community][aria-current=page]').waitFor();
  const hrefB=await tabB.evaluate(async()=>{
    globalThis.GPUQ_CENTRAL_IDENTITY={portal:'https://portal.example'};
    const {preparePortalReturn}=await import('/team-accounts-ui.js');
    return preparePortalReturn('/network');
  });
  assert.equal(hrefB,'https://portal.example/network?from=amax');

  await tabA.goto(home+'/resume');await tabA.locator('.jr-drawer.on').waitFor();
  assert.equal(await tabA.evaluate(()=>location.hash),'#jobs/'+jobId);
  assert.equal(await tabA.evaluate(key=>sessionStorage.getItem(key),RESUME_STORAGE_KEY),null,'consumed once');

  await tabB.goto(home+'/resume');await tabB.locator('[data-nav=community][aria-current=page]').waitFor();
  assert.equal(await tabB.evaluate(()=>location.hash),'#community');

  // 2. Visiting /resume a second time with empty storage lands on #resources.
  await tabA.goto(home+'/resume');await tabA.locator('[data-nav=resources][aria-current=page]').waitFor();
  assert.equal(await tabA.evaluate(()=>location.hash),'#resources');

  // 3. Forged external URL planted in sessionStorage is rejected and cleared -> #resources.
  await tabA.evaluate(key=>sessionStorage.setItem(key,'https://evil.example/steal'),RESUME_STORAGE_KEY);
  await tabA.goto(home+'/resume?next=https://evil.example/query');await tabA.locator('[data-nav=resources][aria-current=page]').waitFor();
  assert.equal(new URL(tabA.url()).origin,home);
  assert.equal(await tabA.evaluate(key=>sessionStorage.getItem(key),RESUME_STORAGE_KEY),null);
  await context.close();

  // 4. Disabled sessionStorage degrades cleanly to #resources with zero page errors.
  const noStorageCtx=await browser.newContext({viewport:{width:1440,height:820}});
  await noStorageCtx.addInitScript(()=>{
    Object.defineProperty(window,'sessionStorage',{get(){throw new DOMException('blocked','SecurityError');}});
  });
  const login2=await noStorageCtx.request.post(home+'/api/login',{headers:{Origin:home},data:{username:'admin',password,client:'browser'}});
  assert.equal(login2.ok(),true);
  const p3=await noStorageCtx.newPage();p3.on('pageerror',e=>errors.push('no-storage: '+e.message));
  await p3.goto(home+'/resume');await p3.locator('[data-nav=resources][aria-current=page]').waitFor();
  assert.equal(await p3.evaluate(()=>location.hash),'#resources');

  // 5. Ordinary team site rejects /resume with 404.
  const teamResp=await noStorageCtx.request.get(team+'/resume');
  assert.equal(teamResp.status(),404);
  await noStorageCtx.close();

  assert.deepEqual(errors,[]);
  console.log('PASS /resume UI smoke: single-use, dual tabs, forged storage, disabled storage, team 404');
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>{server.closeAllConnections?.();server.close(resolve);});
  await rm(dir,{recursive:true,force:true});
}
