// /resume and preparePortalReturn: same-tab storage, single-use clear, strict same-site target
// validation, dual-tab isolation, disabled-storage fallback, and ordinary team-site isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';
import {RESUME_STORAGE_KEY,resumeTarget,rememberResumeTarget,consumeResumeTarget} from '../dist/navigation.js';
import {identityPortalLink,preparePortalReturn} from '../dist/team-accounts-ui.js';

function memoryStorage(){
  const map=new Map();
  return {
    getItem:key=>map.has(key)?map.get(key):null,
    setItem:(key,value)=>map.set(key,String(value)),
    removeItem:key=>map.delete(key),
    size:()=>map.size,
  };
}

test('resumeTarget allows only read-only views on this site and rejects forged URLs',()=>{
  for(const [input,expected] of [
    ['/','/#resources'],
    ['/#resources','/#resources'],
    ['/#jobs/7c4ada62-ebcc-4bc3-87c6-e6495e632870','/#jobs/7c4ada62-ebcc-4bc3-87c6-e6495e632870'],
    ['/#community/42','/#community/42'],
    ['/#admin/members/user-1','/#admin/members/user-1'],
    ['/guide','/guide'],
    ['/guide/training','/guide/training'],
    ['/guide/training#section-2','/guide/training#section-2'],
  ])assert.equal(resumeTarget(input),expected,input);
  for(const forged of [
    null,undefined,'','https://evil.example/','//evil.example/#jobs','/\\evil.example',
    'javascript:alert(1)','/auth/login','/auth/callback','/auth/enter/vision','/api/call',
    '/resume','/signed-out.html','/gpuctl.mjs','/guide/nope','/guide/../../etc','/#jobs?next=1',
    '/guide/start?from=mission','/#jobs/<b>','/#'+'a'.repeat(200),'/#jobs\nLocation: x',
  ])assert.equal(resumeTarget(forged),null,String(forged));
});

test('remember/consume is single-use, keeps tabs separate, and tolerates disabled storage',()=>{
  const tabA=memoryStorage(),tabB=memoryStorage();
  assert.equal(rememberResumeTarget('/#jobs/job-a',{storage:tabA}),'/#jobs/job-a');
  assert.equal(rememberResumeTarget('/#community/12',{storage:tabB}),'/#community/12');
  assert.equal(consumeResumeTarget({storage:tabA}),'/#jobs/job-a');
  assert.equal(tabA.size(),0);
  assert.equal(consumeResumeTarget({storage:tabA}),'/#resources','second read falls back to resources');
  assert.equal(consumeResumeTarget({storage:tabB}),'/#community/12','other tab kept its own target');

  // Forged value planted in storage is discarded and cleared.
  tabA.setItem(RESUME_STORAGE_KEY,'https://evil.example/');
  assert.equal(consumeResumeTarget({storage:tabA}),'/#resources');
  assert.equal(tabA.size(),0);

  // Disabled storage throws on every call -> never crashes, falls back cleanly.
  const broken={
    getItem(){throw new DOMException('blocked','SecurityError');},
    setItem(){throw new DOMException('blocked','SecurityError');},
    removeItem(){throw new DOMException('blocked','SecurityError');},
  };
  assert.equal(rememberResumeTarget('/#jobs',{storage:broken}),null);
  assert.equal(consumeResumeTarget({storage:broken}),'/#resources');

  // Even a throwing globalThis.sessionStorage getter falls back cleanly.
  const prevDesc=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,get(){throw new DOMException('blocked','SecurityError');}});
  try{
    assert.equal(rememberResumeTarget('/#jobs'),null);
    assert.equal(consumeResumeTarget(),'/#resources');
  }finally{
    if(prevDesc)Object.defineProperty(globalThis,'sessionStorage',prevDesc);
    else delete globalThis.sessionStorage;
  }
});

test('preparePortalReturn records current location with from=amax on main site and stays off on team sites',t=>{
  const orig={own:globalThis.GPUQ_OWN_ACCOUNTS,central:globalThis.GPUQ_CENTRAL_IDENTITY};
  t.after(()=>{globalThis.GPUQ_OWN_ACCOUNTS=orig.own;globalThis.GPUQ_CENTRAL_IDENTITY=orig.central;});
  const storage=memoryStorage();

  globalThis.GPUQ_OWN_ACCOUNTS=false;
  globalThis.GPUQ_CENTRAL_IDENTITY={portal:'https://portal.example'};
  assert.equal(identityPortalLink('/account'),'https://portal.example/account');
  assert.equal(identityPortalLink('/account',{from:true}),'https://portal.example/account?from=amax');
  const href=preparePortalReturn('/account#security',{current:'/#jobs/abc-1',storage});
  assert.equal(href,'https://portal.example/account?from=amax#security');
  assert.equal(storage.getItem(RESUME_STORAGE_KEY),'/#jobs/abc-1');

  // Disabled storage still returns the portal URL with from=amax.
  const broken={setItem(){throw new Error('disabled');}};
  assert.equal(preparePortalReturn('/network',{current:'/#work',storage:broken}),'https://portal.example/network?from=amax');

  // Ordinary team site: never produces a portal link and never writes resume state.
  const teamStorage=memoryStorage();
  globalThis.GPUQ_OWN_ACCOUNTS=true;
  assert.equal(identityPortalLink('/account',{from:true}),null);
  assert.equal(preparePortalReturn('/account',{current:'/#jobs',storage:teamStorage}),null);
  assert.equal(teamStorage.size(),0);
  teamStorage.setItem(RESUME_STORAGE_KEY,'/#jobs');
  assert.equal(consumeResumeTarget({storage:teamStorage,team:true}),'/#resources');
  assert.equal(teamStorage.size(),0);
});

test('main site serves /resume ignoring query params while ordinary team site returns 404',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'stargate-resume-http-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bootstrap=join(dir,'bootstrap.json'),password='Resume-Http-Fixture-2026!';
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const homeOrigin=`http://home.test:${port}`,teamOrigin=`http://team.test:${port}`;
  const {server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),bootstrap,origin:homeOrigin,secure:false,bridge:async()=>({}),
    teams:[{id:'vision',name:'视觉组',origin:teamOrigin,machines:[MACHINES[0].id],bridge:async()=>({})}],
  });
  for(const portal of service.portals)clearInterval(portal.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections?.();server.close(resolve);}));

  const get=(host,path)=>new Promise((resolve,reject)=>{
    import('node:http').then(({default:http})=>{
      const req=http.request({host:'127.0.0.1',port,path,headers:{Host:host}},res=>{
        let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
      });
      req.on('error',reject);req.end();
    });
  });

  const ok=await get(`home.test:${port}`,'/resume?next=https://evil.example');
  assert.equal(ok.status,200);
  assert.match(ok.headers['cache-control'],/no-store/);
  assert.match(ok.text,/<meta name="color-scheme" content="dark"\s*\/?>/);
  assert.match(ok.text,/src="\/resume\.js"/);
  assert.doesNotMatch(ok.text,/evil\.example/);

  const js=await get(`home.test:${port}`,'/resume.js');
  assert.equal(js.status,200);
  assert.match(js.text,/consumeResumeTarget/);

  const teamRes=await get(`team.test:${port}`,'/resume');
  assert.equal(teamRes.status,404);
});
