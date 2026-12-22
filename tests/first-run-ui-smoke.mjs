// Browser smoke test: first-run preparation hint, preparation failure reason, and submitter display name at 1440/390/320.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';

const dir=await mkdtemp(join(tmpdir(),'gpuq-first-run-ui-')),password='First-Run-UI-Password-2026!',errors=[];
let server,service,browser;
try{
  const bootstrap=join(dir,'bootstrap');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));
  const origin='http://127.0.0.1:'+port;
  ({server,service}=await createPortalServer({database:join(dir,'db'),bootstrap,origin,secure:false,bridge:async(machine,operation)=>{
    if(operation==='projects.list')return {projects:[]};
    if(operation==='datasets.list')return {datasets:[]};
    return {};
  }}));
  clearInterval(service.executionTimer);await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));

  const admin=await service.login('admin',password);
  const named=(await service.invoke(admin.token,'users.create',{username:'simtest-6aea',name:'模拟测试（临时）',password})).result;
  const plain=(await service.invoke(admin.token,'users.create',{username:'plain-member',password})).result;
  for(const u of [named,plain]){
    const policyVersion=service.state(admin.principal).users.find(item=>item.id===u.id).policyVersion;
    await service.invoke(admin.token,'policy.save',{userId:u.id,policyVersion,limits:{'gpu-1':2},total:2});
  }
  const at=minutes=>new Date(Date.now()-minutes*60000).toISOString();
  const make=(user,name,state,extra={})=>{
    const id=randomUUID();
    return {id,userId:user.id,username:user.username,submitterName:user.name,name,machine:'gpu-1',project:'demo',cards:1,state,createdAt:at(20),spec:{id,argv:['nvidia-smi']},...extra};
  };
  const prepJob=make(named,'first-run-prep','RUNNING',{
    startedAt:at(5),
    preparation:{state:'PREPARING',step:'pull_image',attempt:2,maxAttempts:7,message:'正在准备运行环境，第一次可能要十几分钟（下载基础镜像，第 2 次尝试）'},
    progress:{reported:false,stale:false,snapshot:null},
    latestAttempt:{id:'A1',ordinal:1,state:'RUNNING',startedAt:Date.now()/1000-300,finishedAt:null,exitCode:null,failureReason:null},
  });
  const failJob=make(named,'first-run-failed','FAILED',{
    startedAt:at(15),finishedAt:at(10),
    error:'下载基础镜像失败（已重试 6 次），可直接重试。',
    preparation:{state:'FAILED',step:'pull_image',retryable:true,message:'下载基础镜像失败（已重试 6 次），可直接重试。'},
    latestAttempt:{id:'A2',ordinal:1,state:'EXITED_FAILURE',exitCode:125,failureReason:'command exit status 125',startedAt:Date.now()/1000-900,finishedAt:Date.now()/1000-600},
  });
  const plainJob=make(plain,'plain-user-job','SUCCEEDED',{startedAt:at(30),finishedAt:at(25)});
  service.store.jobs.push(prepJob,failJob,plainJob);service.save();

  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  for(const width of [1440,390,320]){
    const context=await browser.newContext({viewport:{width,height:820}}),page=await context.newPage();
    page.on('pageerror',error=>errors.push(error.message));
    const login=await page.request.post(origin+'/api/login',{headers:{Origin:origin},data:{username:'simtest-6aea',password,client:'browser'}});
    assert.equal(login.ok(),true);
    await page.goto(origin+'/#jobs');
    await page.locator('[data-nav=jobs][aria-current=page]').waitFor();
    await page.locator('[data-scope=all]').click();
    await page.locator('.jr-row').nth(2).waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll at '+width);

    // 1. Preparing job shows clear first-run notice, NOT 运行中 or 未上报.
    const prepRow=page.locator('.jr-row',{hasText:'first-run-prep'});
    const prepText=await prepRow.innerText();
    assert.match(prepText,/准备环境中/);
    assert.match(prepText,/正在准备运行环境，第一次可能要十几分钟/);
    assert.doesNotMatch(prepText,/未上报/);
    if(width===1440){
      assert.match(prepText,/模拟测试（临时）/);
      assert.doesNotMatch(prepText,/simtest-6aea|成员未知/);
    }
    await prepRow.click();
    const drawer=page.locator('.jr-drawer.on');
    await drawer.waitFor();
    const drawerText=await drawer.innerText();
    assert.match(drawerText,/准备环境中/);
    assert.match(drawerText,/正在准备运行环境，第一次可能要十几分钟/);
    assert.match(drawerText,/模拟测试（临时）/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));

    // 2. Failed preparation shows step and retryability, NOT generic exit 125 only.
    const failRow=page.locator('.jr-row',{hasText:'first-run-failed'});
    assert.match(await failRow.innerText(),/下载基础镜像失败（已重试 6 次），可直接重试/);
    await failRow.click();
    await drawer.waitFor();
    assert.match(await drawer.innerText(),/下载基础镜像失败（已重试 6 次），可直接重试/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));

    // 3. Member without separate display name falls back to login username.
    if(width===1440){
      const plainText=await page.locator('.jr-row',{hasText:'plain-user-job'}).innerText();
      assert.match(plainText,/plain-member/);
      assert.doesNotMatch(plainText,/成员未知/);
    }
    await context.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS first-run UI smoke 1440/390/320: env prep notice, failure retryability, submitter display name & username fallback');
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
