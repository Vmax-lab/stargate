// What moves says what happened, once: a freed card rises, a lost reading flickers, a new sample beats, and then the
// page is still. A hidden page plays nothing and catches up. One card lights in all its places. An open task keeps up
// with its samples without touching the log, and says why it waits. At 1440 and 390.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {chromium} from 'playwright';
import {waitForMotion} from './layout-geometry.mjs';

const root=resolve(import.meta.dirname,'../dist'),origin='https://signals-fixture.test';
const index=await readFile(join(root,'index.html'),'utf8'),sheets=[...index.matchAll(/<link[^>]+href="([^"]+\.css)"/g)].map(match=>match[1].replace(/^\.?\/?/,''));
const html=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${sheets.map(name=>`<link rel="stylesheet" href="/${name}">`).join('')}</head><body class="sb root"><div class="shell"><main id="main-content"><div class="page-heading"><h1 id="page-title">算力</h1><div class="heading-actions"></div></div><section data-page="resources" id="page-resources"><div class="section-kicker"><span id="resource-summary"></span></div><p id="monitor-status"></p><div class="resource-grid" id="machine-grid"></div></section><section data-page="jobs" id="page-jobs" hidden><div id="jobs-room"></div></section></main></div><script type="module">
  import {resourcesUI} from '/resources-ui.js';
  import {jobsRoom} from '/jobs-room.js';
  const machines=['alpha','beta','gamma'].map(id=>({id,model:'Example GPU',cards:8,memory:'24 GB'})),limits=Object.fromEntries(machines.map(({id})=>[id,8]));
  const store={principal:{userId:'me',role:'member'},users:[{id:'me',role:'member',enabled:true,limits,total:24}],jobs:[],production:true,data:{gpuq:{stale:false,hosts:[]},operationalMaintenance:{machines:{}}},usage:()=>0,onAuthChange(){},call:async operation=>{(window.calls??=[]).push(operation);return {};}};
  let page='resources',tick=0;
  window.cards={alpha:'bbffbbbb',beta:'ffffbbbb',gamma:'bbbbbbbb'};
  // b busy, f free; a server that is null has stopped reporting.
  window.sample=()=>{
    const checkedAt=new Date(Date.now()+1000*++tick).toISOString();
    store.data.gpuq={stale:false,checkedAt,hosts:machines.map(({id})=>{const cells=window.cards[id];return cells?{id,reachable:true,checkedAt,tasks:[],disks:[],gpuq:{connected:true,health:'ok',schedulableIndices:[...cells].map((_,i)=>i)},gpus:[...cells].map((cell,i)=>({index:i,model:'Example GPU',memoryUsedMiB:cell==='f'?300:12000+(window.more||0),memoryTotalMiB:24576,utilization:cell==='f'?0:60,temperatureC:41,powerDrawW:80,powerLimitW:300,processesAvailable:true,processes:cell==='f'?[]:[{pid:i+1,memoryMiB:12000}],tasks:[]}))}:{id,reachable:false,checkedAt,gpus:[]};})};
    render();room();
  };
  const at=seconds=>new Date(Date.now()+seconds*1000).toISOString(),attempt={id:'A1',ordinal:1,state:'RUNNING',startedAt:Date.now()/1000-600,finishedAt:null,exitCode:null,failureReason:null};
  const task=(id,state,more)=>({id,userId:'me',username:'me',name:id,machine:'alpha',cards:1,state,createdAt:at(-900),spec:{id,argv:['python','train.py']},...more});
  window.tasks={
    training:task('training','RUNNING',{startedAt:at(-600),assignedIndices:[0],latestAttempt:attempt,progress:{reported:true,stale:false,snapshot:{updatedAt:Date.now()/1000,phase:'train',epochsCompleted:20,epochsTotal:100,metrics:{},etaSeconds:7200}}}),
    waiting:task('waiting','QUEUED',{queueReason:'等待 1 张空闲显卡：前面还有 2 个任务。'}),
    unpacking:task('unpacking','RUNNING',{startedAt:at(-60),assignedIndices:[1],latestAttempt:attempt,preparation:{state:'PREPARING',step:'pull_image'}}),
  };
  store.jobs=Object.values(window.tasks);store.data.jobs=store.jobs;
  const render=resourcesUI(store,{machines,getPage:()=>page,navigate(){}}),room=jobsRoom(store,{toast(){},machines,getPage:()=>page});
  window.show=next=>{page=next;for(const section of document.querySelectorAll('[data-page]'))section.hidden=section.dataset.page!==next;render();room();};
  window.sample();window.ready=true;
</script></body></html>`;

const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}}),errors=[];
try{
  for(const width of [1440,390]){
    const context=await browser.newContext({viewport:{width,height:844}}),page=await context.newPage();page.setDefaultTimeout(15000);
    page.on('pageerror',error=>errors.push(width+' '+error.message));
    await page.route('**/*',async route=>{const path=new URL(route.request().url()).pathname;if(path==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:html});if(path.startsWith('/api/'))return route.fulfill({contentType:'application/json',body:'{}'});
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'}[extname(path)]||'application/octet-stream',body:await readFile(join(root,path)).catch(()=>'')});});
    await page.addInitScript(()=>{
      window.played=[];const animate=Element.prototype.animate;
      Element.prototype.animate=function(frames,options){window.played.push({card:this.dataset?.card,name:this.className?.baseVal??this.className,part:options?.pseudoElement||'',moves:[].concat(frames).some(frame=>'transform' in frame),endless:options?.iterations===Infinity});return animate.call(this,frames,options);};
      window.away=hidden=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});};
    });
    await page.goto(origin);await page.waitForFunction(()=>window.ready,null,{timeout:5000}).catch(error=>{throw new Error(errors.join('\n')||error.message);});
    // How long the page may still move is read from the motions themselves, so a slow runner gets the same limit.
    const calm=async within=>{const left=await page.evaluate(()=>Math.max(0,...document.getAnimations().filter(motion=>motion.playState==='running').map(motion=>motion.effect.getComputedTiming().endTime-(motion.currentTime||0)).filter(Number.isFinite)));assert.ok(left<=within,label+' the page comes to rest within '+within+' ms, not '+left);await waitForMotion(page);};
    const label=String(width),still=()=>page.evaluate(()=>document.getAnimations().filter(motion=>motion.playState==='running').length),reset=()=>page.evaluate(()=>{window.played=[];}),played=()=>page.evaluate(()=>window.played);
    await calm(1600);assert.equal(await still(),0,label+' the page is still when nothing happens');

    // A freed card rises where it stands; a card that was taken settles; nothing else in the drawings moves.
    await reset();await page.evaluate(()=>{window.cards={alpha:'bbffffbb',beta:'bfffbbbb',gamma:'bbbbbbbb'};window.sample();});
    let motions=await played();
    assert.deepEqual([...new Set(motions.filter(motion=>motion.card&&motion.moves).map(motion=>motion.card))].sort(),['alpha:4','alpha:5','beta:0'],label+' exactly the cards that changed move');
    assert.equal(motions.filter(motion=>motion.part==='::after'&&/resource-live/.test(motion.name)).length,3,label+' each server beats once for the new sample');
    assert.equal(motions.some(motion=>motion.endless),false);
    assert.equal(await page.locator('[data-summary=free]').evaluate(node=>node.firstChild.textContent.trim()||node.textContent.trim()),'7');
    await calm(1300);assert.equal(await still(),0,label+' and then the page is still again');

    // A lost reading flickers in place: nobody knows where the card went, so it does not move, and it is not free.
    await reset();await page.evaluate(()=>{window.cards={...window.cards,beta:null};window.sample();});
    motions=(await played()).filter(motion=>motion.card?.startsWith('beta:'));
    assert.equal(motions.length,8);assert.equal(motions.some(motion=>motion.moves),false,label+' a lost reading does not move');
    assert.equal(await page.locator('.plots i.unknown').count(),8);

    // Hidden: nothing plays. Back in front: what happened meanwhile plays once.
    await page.evaluate(()=>window.away(true));await reset();
    await page.evaluate(()=>{window.cards={...window.cards,gamma:'fbbbbbbb'};window.sample();});
    assert.deepEqual(await played(),[],label+' a hidden page plays nothing');
    await page.evaluate(()=>{window.away(false);window.sample();});
    assert.ok((await played()).some(motion=>motion.card==='gamma:0'&&motion.moves),label+' the change shows when the page is back');
    await calm(1300);

    // Every reading moves at once and the page is restyled a handful of times, not once per card.
    const probe=await context.newCDPSession(page);await probe.send('Performance.enable');
    const restyles=async()=>(await probe.send('Performance.getMetrics')).metrics.find(metric=>metric.name==='RecalcStyleCount').value,had=await restyles();
    await page.evaluate(()=>{window.more=4000;window.sample();});const passes=await restyles()-had;assert.ok(passes<=12,label+' one sample restyled the page '+passes+' times');
    await page.waitForTimeout(700);

    // One card, all its places. A mouse aims at one circle; a click opens the server on that card.
    if(width===1440){
      const mark=await page.locator('.plots i[data-card="alpha:3"]').boundingBox();
      await page.mouse.move(mark.x+mark.width/2,mark.y+mark.height/2);
      assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('.lit')].map(node=>node.dataset.card||node.dataset.resourceServer+':'+node.dataset.resourceCard)),['alpha:3','alpha:3','alpha:3','alpha:3'],'the circle, its copies on the line and in the row, and the bay light together');
      assert.match(await page.locator('[data-resource-jump=alpha]').getAttribute('data-point'),/^GPU 3 · 空闲/);
      await page.mouse.down();await page.mouse.up();
      assert.equal(await page.locator('[data-resource-server=alpha][data-resource-card="3"]').getAttribute('aria-pressed')??await page.locator('[data-resource-server=alpha][data-resource-card="3"]').getAttribute('aria-expanded'),'true');
      await page.locator('[data-resource-collapse]').click();
    }

    // Past the drawings the number stays in sight as one line, and leads to every server.
    await waitForMotion(page);
    await page.evaluate(()=>{document.querySelector('#main-content').style.paddingBottom='900px';scrollTo(0,document.querySelector('.resource-row').getBoundingClientRect().top+scrollY-120);});
    const strip=page.locator('.resource-strip');await page.locator('#machine-grid.flat').waitFor();assert.equal(await strip.isVisible(),true,label+' strip');
    assert.equal(await strip.locator('[data-strip-free]').innerText(),'5');
    assert.ok(await strip.locator('[aria-current=true]').count()<=1);
    await waitForMotion(page);assert.deepEqual(await strip.locator('button').evaluateAll(nodes=>nodes.filter(node=>node.getClientRects().length&&(node.getBoundingClientRect().height<43.99||node.getBoundingClientRect().width<43.99)).map(node=>node.textContent)),[],label+' 44px');

    // The open task keeps up: progress and readings change in place, the log is not touched, and time left counts down.
    await page.evaluate(()=>{scrollTo(0,0);window.show('jobs');});
    const open=id=>page.evaluate(id=>document.dispatchEvent(new CustomEvent('sg-open-job',{detail:{id}})),id),drawer=page.locator('.jr-drawer.on');
    await open('training');await drawer.locator('.jr-eta').waitFor();
    assert.match(await drawer.locator('.jr-eta').innerText(),/预计还要\s*(2 小时|1 小时 59 分)[\s\S]*约 \d\d:\d\d 结束 · 训练上报/);
    const share=()=>drawer.locator('.jr-craft').evaluate(node=>node.style.getPropertyValue('--x')),before=await share();
    await page.evaluate(()=>{document.querySelector('.jr-drawer.on [data-tab=log]').dataset.kept='yes';Object.assign(window.tasks.training.progress.snapshot,{epochsCompleted:60});window.sample();});
    assert.notEqual(await share(),before,label+' the light moves on with the new sample');
    assert.equal(await drawer.locator('[data-tab=log]').getAttribute('data-kept'),'yes',label+' the rest of the drawer stays as it is');
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));

    // Waiting says why under the clock and leads to the cards; no empty readings.
    await open('waiting');await drawer.locator('.jr-why').waitFor();
    assert.match(await drawer.locator('.jr-why').innerText(),/等待 1 张空闲显卡：前面还有 2 个任务。\s*看这台的卡位/);
    assert.match(await drawer.locator('.jr-hud').innerText(),/已等待/);assert.equal(await drawer.locator('.jr-dial').count(),0);
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));

    // Unpacking the environment is waiting too, whatever the task's state says.
    await open('unpacking');await drawer.locator('.jr-why').waitFor();
    assert.match(await drawer.locator('.jr-hud').innerText(),/已等待/);assert.doesNotMatch(await drawer.locator('.jr-hud').innerText(),/已运行/);
    const place=await drawer.evaluate(node=>{const box=name=>node.querySelector(name).getBoundingClientRect(),clock=box('.jr-hud .jr-ro-v'),why=box('.jr-why');return {below:why.top-clock.bottom,left:Math.abs(why.left-clock.left)};});
    assert.ok(place.below>=0&&place.left<4,label+' the text stands under the clock, at its left edge: '+JSON.stringify(place));
    assert.ok(await drawer.locator('.jr-why').evaluate(node=>parseFloat(getComputedStyle(node).fontSize))>=14,label+' in a size to read');
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));
    // A short message stays where it is being read while things open and close around it, and only moves off a control.
    await waitForMotion(page);
    const message=await page.evaluate(async()=>{
      const {toastPosition}=await import('/toast-ui.js'),node=document.createElement('div'),at=()=>{const box=node.getBoundingClientRect();return [Math.round(box.left),Math.round(box.top)].join();},settle=()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      node.id='toast';node.className='toast visible';node.innerHTML='<span>已提交，正在排队</span>';const low=document.createElement('button'),wide={position:'fixed',left:'0',top:innerHeight-60+'px',width:innerWidth+'px',height:'44px'};Object.assign(low.style,wide);document.body.append(low,node);toastPosition(node)();await settle();
      const first=at();low.remove();await settle();const kept=at();document.body.append(low);Object.assign(low.style,{width:'44px'});
      const box=node.getBoundingClientRect();Object.assign(low.style,{left:box.left+'px',top:box.top+'px'});document.body.append(document.createElement('i'));await settle();const moved=at(),clear=node.getBoundingClientRect(),under=low.getBoundingClientRect();
      const apart=clear.right<=under.left||clear.left>=under.right||clear.bottom<=under.top||clear.top>=under.bottom;node.remove();low.remove();return {first,kept,moved,apart};});
    assert.equal(message.kept,message.first,label+' the message stays put');assert.ok(message.moved!==message.first&&message.apart,label+' and clears a control under it: '+JSON.stringify(message));
    await calm(1300);assert.equal(await still(),0,label+' the task page is still too');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),label+' no sideways scroll');
    await context.close();
  }
  assert.deepEqual(errors,[]);console.log('live signals PASS');
}finally{await browser.close();}
