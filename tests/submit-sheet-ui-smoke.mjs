// New-task sheet: each card says what is on it, picking cards sets the count, the count stops at the
// server's cards, one line says what will be submitted, and a free card on the resources page opens
// the same sheet with that card chosen. The submit call and its checks are unchanged.
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
const origin='https://submit-sheet.test',root=resolve(import.meta.dirname,'../dist'),temporary=await mkdtemp(join(tmpdir(),'submit-sheet-ui-'));
const shots=process.env.UI_SCREENSHOTS||temporary;await mkdir(shots,{recursive:true});
const machines=[{id:'node-a',cards:8,model:'Fixture 5090',memory:'32 GB'},{id:'node-b',cards:4,model:'Fixture 4090',memory:'24 GB'}];
const checkedAt=new Date().toISOString(),userId='member-a',mineJob='job-mine';
// node-a: 0–1 another member, 2 mine, 3 MIG, 4–6 free, 7 not reported (unknown).
const gpu=(index,{task=null,mig=false}={})=>({index,model:'Fixture 5090',memoryUsedMiB:task?16384:0,memoryTotalMiB:32768,utilization:task?60:0,processesAvailable:true,processes:task?[{pid:null,memoryUsedMiB:16384,task}]:[],...(mig?{mig:{enabled:true}}:{})});
const other={id:'job-other',source:'portal',name:'other-run',submitter:{name:'成员乙'}};
const hostA={id:'node-a',reachable:true,checkedAt,samplingStale:false,gpuq:{connected:true,health:'ok',jobs:[]},tasks:[],disks:[],gpus:[gpu(0,{task:other}),gpu(1,{task:other}),gpu(2,{task:{id:mineJob,source:'portal',name:'mine-run'}}),gpu(3,{mig:true}),gpu(4),gpu(5),gpu(6)]};
const hostB={id:'node-b',reachable:true,checkedAt,samplingStale:false,gpuq:{connected:true,health:'ok',jobs:[]},tasks:[],disks:[],gpus:[0,1,2,3].map(index=>gpu(index))};
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
try{
 for(const width of [1440,390,320]){
  const calls=[],errors=[];
  const users=[{id:userId,username:'alice',name:'成员甲',role:'member',enabled:true,approvedAt:checkedAt,total:6,limits:{'node-a':4,'node-b':2}}];
  const state={machines,users,jobs:[{id:mineJob,userId,username:'alice',name:'mine-run',machine:'node-a',project:'vision',cards:1,state:'RUNNING',createdAt:checkedAt}],executionEnabled:true,execution:{},operationalMaintenance:{global:null,machines:{}},gpuq:{stale:false,checkedAt,hosts:[hostA,hostB]}};
  const projects=machine=>[{project:'vision',ownerId:userId,ownerName:'成员甲',displayName:'视觉 '+machine,environmentMode:'oci',lifecycle:{state:'ACTIVE'}}];
  async function rpc(op,args){
   calls.push({op,args});
   if(op==='state')return {principal:{userId,username:'alice',role:'member'},state};
   if(op==='projects.list')return {projects:projects(args.machine),environmentModes:['oci']};
   if(op==='projects.status')return projects(args.machine)[0];
   if(op==='projects.catalog')return {groups:[]};
   if(op==='projects.retire.list')return {items:[]};
   if(op==='datasets.list')return {datasets:[]};
   if(op==='storage.snapshot')return {machines:[]};
   if(op==='cloud.info')return {aliyunConnected:false,backend:'aliyun',managedExternally:false,disabled:false,status:'disconnected'};
   if(op==='cloud.import.list')return {imports:[]};
   if(op==='transfers.list')return {transfers:[],nextCursor:null};
   if(op==='jobs.logs')return {text:''};
   if(op==='jobs.submit')return {id:'job-new',state:'PENDING',key:args.key};
   throw Object.assign(Error('Unexpected RPC '+op),{status:404});
  }
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.stack));
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
   if(url.pathname==='/'){let html=await readFile(join(root,'index.html'),'utf8');html=html.replace('globalThis.GPUQ_LOCAL_API=false;','globalThis.GPUQ_LOCAL_API=true;').replace('<head>','<head><script>window.GPUQ_PRODUCTION=true;window.GPUQ_HAS_SESSION=true;</script>');return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':"style-src 'self'"},body:html});}
   if(url.pathname==='/machines.js')return route.fulfill({contentType:'text/javascript',body:'export const MACHINES='+JSON.stringify(machines)});
   if(url.pathname.startsWith('/api/')){const body=request.postDataJSON();try{const result=await rpc(body.operation,body.args||{});return route.fulfill({contentType:'application/json',body:JSON.stringify(body.operation==='state'?result:{ok:true,result})});}catch(error){return route.fulfill({status:error.status||500,contentType:'application/json',body:JSON.stringify({error:error.message})});}}
   const path=resolve(root,'.'+url.pathname);if(!path.startsWith(root+'/'))return route.abort();
   try{return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});}catch{return route.fulfill({status:404,body:''});}
  });
  const sheet=page.locator('.jr-sheet.on'),chip=i=>sheet.locator(`[data-gpu="${i}"]`),summary=()=>sheet.locator('[data-summary]').textContent();
  await page.goto(origin);await page.locator('[data-nav=resources][aria-current=page]').waitFor();
  // A free card on the resources page starts a task on that card.
  await page.locator('.resource-chassis-bays .resource-tower[data-resource-card="5"]').click();
  await page.locator('#resource-sheet[open] [data-new-job-server="node-a"][data-new-job-gpu="5"]').click();
  await sheet.locator('[data-gpus] [data-gpu]').first().waitFor();
  assert.equal(await page.locator('#resource-sheet[open]').count(),0,'the card detail closes first');
  assert.equal(await chip(5).getAttribute('aria-pressed'),'true');assert.equal(await sheet.locator('[data-cards]').textContent(),'1');
  assert.deepEqual(await sheet.locator('[data-gpus] [data-gpu]').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),
    ['GPU 0 · 在用','GPU 1 · 在用','GPU 2 · 我的','GPU 3 · MIG','GPU 4 · 空闲','GPU 5 · 空闲','GPU 6 · 空闲','GPU 7 · 未知']);
  assert.match(await sheet.locator('.jr-gpu-legend').textContent(),/空闲 3 · 我的 1 · 在用 2 · MIG 1 · 未知 1/);
  assert.equal(await summary(),'将提交到 node-a · 1 张卡（GPU 5） · 普通优先级');
  for(const box of await sheet.locator('[data-gpus] [data-gpu]').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON())))assert.ok(box.width>=44&&box.height>=44,'card chip touch target '+JSON.stringify(box));
  // Picking cards sets the count; a busy card is said to wait.
  await chip(6).click();assert.equal(await sheet.locator('[data-cards]').textContent(),'2');
  await chip(0).click();assert.equal(await sheet.locator('[data-cards]').textContent(),'3');
  assert.equal(await summary(),'将提交到 node-a · 3 张卡（GPU 0、5、6） · 普通优先级。所选的卡现在不空，提交后排队等待。');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll at '+width);
  const submit=sheet.locator('.jr-actions [type=submit]'),box=await submit.boundingBox();assert.ok(box&&box.y+box.height<=900,'submit on screen at '+width);
  await page.screenshot({path:join(shots,`submit-sheet-${width}.png`),animations:'disabled'});
  await chip(0).click();await submit.click();await page.waitForFunction(()=>!document.querySelector('.jr-sheet.on'));
  const sent=calls.find(call=>call.op==='jobs.submit').args;
  assert.equal(sent.machine,'node-a');assert.equal(sent.cards,2);assert.match(JSON.stringify(sent.placement),/5.*6/);
  // The count stops at the server's own cards.
  await page.goto(origin+'/#jobs');await page.locator('#jobs-new').click();await sheet.locator('[data-gpus] [data-gpu]').first().waitFor();
  const optionB=await sheet.locator('[name=project] option',{hasText:'node-b'}).getAttribute('value');await sheet.locator('[name=project]').selectOption(optionB);
  for(let i=0;i<6;i++)await sheet.locator('[data-step="1"]').click();
  assert.equal(await sheet.locator('[data-cards]').textContent(),'4');assert.match(await summary(),/^将提交到 node-b · 4 张卡 · 普通优先级$/);
  await sheet.locator('[data-sheet-close]').click();
  assert.deepEqual(errors,[]);await context.close();console.log('submit sheet '+width+' PASS');
 }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
