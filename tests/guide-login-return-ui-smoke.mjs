// Signing in from a protected guide chapter brings you back to that exact chapter (and section
// anchor when present), while forged targets never leave this site and team guides stay public.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';

const dir=await mkdtemp(join(tmpdir(),'stargate-guide-login-ui-')),password='Guide-Login-UI-2026!',errors=[];
let server,service,browser;
try{
  const bootstrap=join(dir,'bootstrap.json');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const home=`http://home.example.localhost:${port}`,team=`http://vision.example.localhost:${port}`;
  ({server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),bootstrap,origin:home,secure:false,bridge:async()=>({}),
    teams:[{id:'vision',name:'视觉组',origin:team,machines:[MACHINES[0].id],bridge:async()=>({})}],
  }));
  for(const portal of service.portals){clearInterval(portal.executionTimer);portal.reconcile=async()=>{};}
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));

  const signIn=async page=>{
    await page.locator('[name=username]').fill('admin');
    await page.locator('[name=password]').fill(password);
    await page.locator('#login button:not([type=button])').click();
  };

  browser=await chromium.launch({headless:true,args:['--host-resolver-rules=MAP *.example.localhost 127.0.0.1'],...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});

  // 1. Signed-out visit to /guide/training#section-2 returns to /guide/training#section-2 after sign-in.
  const ctx=await browser.newContext({viewport:{width:1440,height:820}});
  const page=await ctx.newPage();page.setDefaultTimeout(15000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(home+'/guide/training#section-2');
  await page.locator('#login').waitFor();
  assert.equal(new URL(page.url()).pathname,'/auth/login');
  assert.equal(new URL(page.url()).searchParams.get('next'),'/guide/training');
  assert.equal(new URL(page.url()).hash,'#section-2');
  await signIn(page);
  await page.locator('.guide-article h1',{hasText:'提交训练'}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/guide/training');
  assert.equal(new URL(page.url()).hash,'#section-2');

  // 2. Already signed in: /auth/login?next=/guide/results#section-1 goes straight there.
  await page.goto(home+'/auth/login?next='+encodeURIComponent('/guide/results')+'#section-1');
  await page.locator('.guide-article h1',{hasText:'日志与结果'}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/guide/results');
  assert.equal(new URL(page.url()).hash,'#section-1');

  // 3. Forged guide or external next never leaves this site.
  for(const bad of ['/guide/nope','//evil.example/guide/start','https://evil.example/']){
    await page.goto(home+'/auth/login?next='+encodeURIComponent(bad));
    await page.locator('[data-nav=resources][aria-current=page]').waitFor();
    assert.equal(new URL(page.url()).origin,home,bad);
  }
  await ctx.close();

  // 4. Signed-out visit to a guide alias (/guide/projects -> /guide/development) returns to /guide/development.
  const ctx2=await browser.newContext({viewport:{width:390,height:820}});
  const page2=await ctx2.newPage();page2.setDefaultTimeout(15000);
  page2.on('pageerror',e=>errors.push(e.message));
  await page2.goto(home+'/guide/projects');
  await page2.locator('#login').waitFor();
  assert.equal(new URL(page2.url()).searchParams.get('next'),'/guide/development');
  await signIn(page2);
  await page2.locator('.guide-article h1',{hasText:'项目开发'}).waitFor();
  assert.equal(new URL(page2.url()).pathname,'/guide/development');

  // 5. Ordinary team guide stays directly accessible without signing in.
  await page2.goto(team+'/guide/training');
  await page2.locator('.guide-article h1',{hasText:'提交训练'}).waitFor();
  assert.equal(new URL(page2.url()).pathname,'/guide/training');
  await ctx2.close();

  assert.deepEqual(errors,[]);
  console.log('PASS guide login return UI smoke');
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
