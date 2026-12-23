// 算力页 v2: the header counts only servers opened to this member and only confirmed
// cards (D3); maintenance, unknown and not-opened servers each have their own drawing and
// none of them reads as free; temperature and power say 「未知」 when a node does not report
// them. Checked at 1440/390/320 with reduced motion on and off.
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
import {toTheEnd} from './horizon-geometry.mjs';
import {waitForMotion} from './layout-geometry.mjs';

const root=resolve(import.meta.dirname,'../dist'),origin='https://resources-v2-fixture.test';
const temporary=await mkdtemp(join(tmpdir(),'resources-v2-')),shots=process.env.UI_SCREENSHOTS||temporary;
await mkdir(shots,{recursive:true});
const machines=[{id:'node-open',cards:4,model:'Example GPU',memory:'24GB'},{id:'node-paused',cards:2,model:'Example GPU',memory:'24GB'},
  {id:'node-closed',cards:2,model:'Example GPU',memory:'24GB'},{id:'node-silent',cards:2,model:'Example GPU',memory:'24GB'}];
const own={id:'own-job',name:'示例训练',source:'portal',submitter:{name:'成员甲',username:'member'}},peer={id:'peer-job',name:'团队训练',source:'portal',submitter:{name:'成员乙',username:'peer'}};
const checkedAt='2026-12-05T08:00:00Z';
const gpu=(index,{processes=[],...rest}={})=>({index,model:'Example GPU',memoryUsedMiB:processes.length?8192:300,memoryTotalMiB:24576,utilization:processes.length?70:0,temperatureC:41,powerDrawW:80,powerLimitW:300,processesAvailable:true,processes,...rest});
const anonymous=index=>gpu(index,{temperatureC:null,powerDrawW:null,powerLimitW:null,processes:[{pid:null,name:'匿名任务',owner:'匿名用户',memoryUsedMiB:8192,task:{id:'anonymous-'+index,source:'anonymous',name:'匿名任务',submitter:{name:'匿名用户',username:'匿名用户'}}}]});
const hosts=[
  {id:'node-open',reachable:true,checkedAt,gpuq:{connected:true,health:'ok',schedulableIndices:[1,2]},tasks:[],disks:[],
    gpus:[gpu(0,{processes:[{pid:11,memoryUsedMiB:8192,task:own}]}),gpu(1,{temperatureC:null,powerDrawW:null,powerLimitW:null}),gpu(2),gpu(3,{processesAvailable:false})]},
  {id:'node-paused',reachable:true,checkedAt,gpuq:{connected:true,health:'ok',schedulableIndices:[0]},tasks:[],disks:[],gpus:[gpu(0),gpu(1,{processes:[{pid:12,memoryUsedMiB:8192,task:peer}]})]},
  {id:'node-closed',displayMasked:true,reachable:true,checkedAt,samplingStale:false,tasks:[],disks:[],gpuq:{connected:true,observeOnly:false,health:'ok',jobs:[]},gpus:[anonymous(0),anonymous(1)]},
  {id:'node-silent',reachable:false,checkedAt,gpus:[]},
];
const data={machines,principal:{userId:'member-a',role:'member'},users:[{id:'member-a',role:'member',enabled:true,limits:{'node-open':2,'node-paused':1,'node-silent':1},total:4}],
  jobs:[{...own,userId:'member-a',state:'RUNNING'}],gpuq:{stale:false,checkedAt,hosts},maintenance:{machines:{'node-paused':{reason:'更换风扇',since:checkedAt}}}};
const row=id=>`[data-resource-machine="${id}"]`;
const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}});
try{
  for(const motion of ['reduce','no-preference'])for(const width of [1440,390,320]){
    const context=await browser.newContext({viewport:{width,height:900},reducedMotion:motion}),page=await context.newPage(),errors=[],events=[];
    page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(10000);
    page.on('console',message=>{if(message.text().startsWith('sg-new-job '))events.push(message.text().slice(11));});
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());assert.equal(url.origin,origin);
      if(url.pathname==='/')return route.fulfill({contentType:'text/html; charset=utf-8',headers:{'Content-Security-Policy':"style-src 'self'"},body:`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${['fonts.css','starbase.css','shell.css','workbench.css','maintenance-experience.css','sky.css','resources.css','portal-shell.css'].map(name=>'<link rel="stylesheet" href="/'+name+'">').join('')}</head><body class="sb"><main id="main-content"><div class="page-heading"><div><h1 id="page-title">算力</h1></div><div class="heading-actions"></div></div><section id="page-resources"><span id="resource-summary"></span><p id="monitor-status"></p><div id="machine-grid"></div></section></main><script type="module">
        import {resourcesUI} from '/resources-ui.js';
        const fixture=${JSON.stringify(data)};let room='resources';
        const store={principal:fixture.principal,users:fixture.users,jobs:fixture.jobs,production:true,data:{gpuq:fixture.gpuq,operationalMaintenance:fixture.maintenance},usage:()=>0,onAuthChange:()=>{}};
        document.addEventListener('sg-new-job',event=>console.log('sg-new-job '+JSON.stringify(event.detail)));
        const render=resourcesUI(store,{machines:location.search==='?empty'?[]:fixture.machines,getPage:()=>room,navigate:page=>{room=page;render();}});
        window.refresh=render;window.room=()=>room;render();
      </script></body></html>`});
      const path=resolve(root,'.'+url.pathname);assert.ok(path.startsWith(root+'/'));
      return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});
    });
    const label=`${width} motion=${motion}`,overflow=()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),detail=page.locator('#resource-detail');
    try{
      await page.goto(origin);await page.locator(`${row('node-open')} .resource-tower`).first().waitFor();await page.evaluate(()=>document.fonts.ready);
      // D3: four readings over opened servers only, card by card; what is left out is named with the sample time.
      assert.deepEqual(await page.locator('[data-summary]').allTextContents(),['2','2','3','0'],label);
      assert.equal(await page.locator('[data-summary-excluded]').textContent(),'未计入：node-closed 未开通 · 维护中的空闲卡 1 张');
      assert.match(await page.locator('[data-summary-sample]').textContent(),/^采样 \d\d:\d\d:\d\d$/);
      assert.equal(await page.locator('[data-summary-note="busy"]').textContent(),'含我的 1 张');
      assert.equal(await page.locator('[data-summary-note="unknown"]').textContent(),'node-open GPU 3 · node-silent 整台');
      assert.equal(await overflow(),0,label);
      // The horizon: one mark per card, in the rows' order and with the bays' states; a paused, closed or unread card
      // never carries the light of a free one, and every mark stands inside the page column.
      const marks=await page.locator('.resource-arc i').evaluateAll(nodes=>nodes.map(node=>({state:node.className,border:getComputedStyle(node).borderTopStyle,beam:getComputedStyle(node,'::before').content,pad:getComputedStyle(node,'::after').content})));
      assert.deepEqual(marks.map(mark=>mark.state),['mine','free','free','unknown','pause','used','closed used','closed used','unknown','unknown'],label);
      assert.deepEqual(marks.map(mark=>mark.beam!=='none'),marks.map(mark=>mark.state==='free'),'only free cards carry a light');
      assert.ok(marks.every(mark=>!mark.state.startsWith('closed')||mark.pad==='none'),'nothing is lit on a server that is not open');
      // Four servers are more than a phone has room for: there the horizon is turned until the last one has come by.
      const passed=new Set();await toTheEnd(page,'.resource-horizon',({seen,feet})=>{const places=seen.flatMap(key=>feet[key].map(({x})=>x));assert.ok(places.every((x,index)=>x>=0&&x<width&&(!index||x>places[index-1])),label+' marks run left to right');for(const key of seen)passed.add(key);});
      assert.deepEqual([...passed],machines.map(({id})=>id),label+' every server comes by');
      assert.equal(await page.locator('.resource-arc').getAttribute('aria-hidden'),'true','the marks repeat what the rows and buttons say');
      // Card labels follow the metric and carry the unit.
      assert.match(await page.locator('[data-resource-rule-meta]').textContent(),/显存 GiB/);
      assert.match(await page.locator(`${row('node-open')} [data-resource-card="0"] .resource-bay-value`).textContent(),/^8\.0GiB$/);
      // Unknown: hatched and worded 未知, never free.
      for(const id of ['node-silent'])assert.deepEqual(await page.locator(`${row(id)} .resource-tower`).evaluateAll(nodes=>nodes.map(node=>node.classList.contains('unknown'))),[true,true]);
      assert.equal(await page.locator(`${row('node-open')} [data-resource-card="3"]`).getAttribute('class'),'resource-tower unknown');
      for(const bar of await page.locator('.resource-tower-bar.unknown').all())assert.match(await bar.evaluate(node=>getComputedStyle(node).backgroundImage),/repeating-linear-gradient/);
      assert.equal(await page.locator(`${row('node-silent')} .resource-row-stats .resource-unknown`).count(),2);
      // Maintenance: the free card is paused, with its own mark, and the server offers nothing free.
      const paused=page.locator(`${row('node-paused')} [data-resource-card="0"]`);
      assert.equal(await paused.locator('.resource-bay-word').textContent(),'空闲 · 暂停');
      assert.notEqual(await paused.locator('.resource-tower-bar').evaluate(node=>getComputedStyle(node,'::before').content),'none');
      assert.match(await page.locator(`${row('node-paused')} .resource-band`).textContent(),/维护中 · 自 .* · 更换风扇。/);
      assert.match(await page.locator(`${row('node-paused')} .resource-row-stats`).innerText(),/—[\s\S]*维护中不接新任务/);
      // Not opened: anonymous occupancy only, dashed, no free card, not counted.
      assert.equal(await page.locator(row('node-closed')).evaluate(node=>node.classList.contains('closed')),true);
      assert.deepEqual(await page.locator(`${row('node-closed')} .resource-tower`).evaluateAll(nodes=>nodes.map(node=>[node.classList.contains('used'),getComputedStyle(node).borderTopStyle])),[[true,'dashed'],[true,'dashed']]);
      assert.doesNotMatch(await page.locator(row('node-closed')).innerText(),/空闲/);
      assert.match(await page.locator(`${row('node-closed')} .resource-band`).textContent(),/不计入页头合计/);
      // Every width jumps to a server from the horizon: under its marks on a wide screen, a strip to swipe on a phone.
      const strip=page.locator('.resource-switch');assert.equal(await strip.isVisible(),true);assert.equal(await strip.count(),1);
      {
        assert.deepEqual(await strip.locator('button>span:last-child').allTextContents(),['空闲 2 · 24 GiB','‖ 维护 · 24 GiB','未开通','未知 · 24 GiB']);
        await strip.locator('[data-resource-jump="node-silent"]').click();await detail.waitFor();
        assert.equal(await page.evaluate(()=>document.activeElement?.dataset.resourceSelect),'node-silent');
        await page.locator('[data-resource-collapse]').click();await detail.waitFor({state:'detached'});
        assert.equal(await page.evaluate(()=>document.activeElement?.dataset.resourceSelect),'node-silent','收起 returns to the server that was opened');
      }
      // Key controls are at least 44px.
      const targets=await page.locator('.resource-chrome button,.resource-chrome summary,.resource-summary button,.resource-summary summary,#machine-grid button,#machine-grid summary').evaluateAll(nodes=>nodes.filter(node=>node.getClientRects().length).map(node=>({label:(node.getAttribute('aria-label')||node.textContent).slice(0,30),width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height})));
      assert.ok(targets.length>14&&targets.every(r=>r.width>=43.99&&r.height>=43.99),JSON.stringify(targets.filter(r=>r.width<43.99||r.height<43.99)));
      // Keyboard: Tab from the server name lands on its first card with a visible ring.
      await page.locator('[data-resource-select="node-open"]').focus();await page.keyboard.press('Tab');
      const ring=await page.evaluate(()=>{const node=document.activeElement,style=getComputedStyle(node);return {card:node.dataset.resourceCard,visible:node.matches(':focus-visible'),outline:style.outlineStyle,width:parseFloat(style.outlineWidth)};});
      assert.deepEqual(ring,{card:'0',visible:true,outline:'solid',width:2},label);
      // The chosen card: readings and band gauges; temperature and power say 未知 when not reported.
      await page.keyboard.press('ArrowRight');await page.locator(`${row('node-open')} [data-resource-card="1"]`).click();await detail.waitFor();
      const readings=async()=>page.locator('#resource-detail .resource-card-metrics>div').evaluateAll(nodes=>nodes.map(node=>node.querySelector('dt').textContent+'='+node.querySelector('dd').textContent.replace(/\s+/g,' ').trim()));
      assert.deepEqual(await readings(),['利用率=0 %','显存=0.3 / 24.0 GiB','温度=未知','功率=未知'],label);
      assert.equal(await page.locator('#resource-detail [data-resource-tape]').count(),2);
      await page.locator('#resource-detail [data-new-job-server="node-open"][data-new-job-gpu="1"]').click();
      assert.deepEqual(events.map(JSON.parse),[{machine:'node-open',gpu:1}]);
      await page.locator(`${row('node-open')} [data-resource-card="2"]`).click();
      assert.deepEqual(await readings(),['利用率=0 %','显存=0.3 / 24.0 GiB','温度=41 °C','功率=80 / 300 W']);
      assert.equal(await page.locator('#resource-detail [data-resource-tape]').count(),3);
      assert.ok(Math.abs(await page.locator('#resource-detail [data-resource-tape]').last().evaluate(node=>parseFloat(getComputedStyle(node).getPropertyValue('--p')))-80/300)<.01,'the power gauge is set through CSSOM');
      await page.screenshot({path:join(shots,`resources-v2-${width}-${motion}-card.png`),animations:'disabled'});
      assert.equal(await overflow(),0,label);
      // Esc folds the readings back to the card.
      await page.keyboard.press('Escape');await detail.waitFor({state:'detached'});
      assert.equal(await page.evaluate(()=>document.activeElement?.dataset.resourceCard),'2');
      // A card running a platform task opens that task; 收起 returns to the card.
      await page.locator(`${row('node-open')} [data-resource-card="0"]`).click();
      assert.equal(await page.locator('#resource-detail .resource-open-job').getAttribute('href'),'#jobs/own-job');assert.equal(await page.locator('#resource-detail [data-new-job-server]').count(),0);
      assert.match(await detail.innerText(),/示例训练/);
      await page.locator('[data-resource-collapse]').click();await detail.waitFor({state:'detached'});
      assert.equal(await page.evaluate(()=>document.activeElement?.dataset.resourceCard),'0');
      await page.locator(`${row('node-open')} [data-resource-card="0"]`).click();await page.locator('#resource-detail .resource-open-job').click();
      assert.equal(await page.evaluate(()=>location.hash),'#jobs/own-job');
      // A paused card and an anonymous card offer no new task.
      await paused.click();await detail.waitFor();assert.equal(await page.locator('#resource-detail [data-new-job-server]').count(),0);
      await page.locator(`${row('node-closed')} [data-resource-card="0"]`).click();await page.locator(`${row('node-closed')} #resource-detail`).waitFor();
      assert.deepEqual(await readings(),['利用率=70 %','显存=8.0 / 24.0 GiB','温度=未知','功率=未知']);
      assert.equal(await page.locator('#resource-detail [data-new-job-server]').count(),0);assert.equal(await overflow(),0,label);
      // Switching the metric moves fills by transform only, and labels follow the metric.
      await page.locator('[data-resource-metric=utilization]').click();
      // Shared .button colour feedback comes from the design system; everything this page draws moves by transform or opacity.
      // A panel that hides after it has moved away flips visibility once, with no duration: nothing is animated.
      const moving=await page.evaluate(()=>document.getAnimations().filter(animation=>animation.effect.getTiming().duration>0&&!animation.effect.target.closest('.button')).map(animation=>animation.transitionProperty||animation.effect.getKeyframes().flatMap(frame=>Object.keys(frame).filter(key=>!['offset','computedOffset','easing','composite'].includes(key)))).flat());
      assert.ok(moving.every(property=>['transform','translate','scale','opacity'].includes(property)),moving.join());
      if(motion==='reduce')assert.equal(moving.filter(property=>property!=='opacity').length,0,'reduced motion does not move the fills');
      assert.match(await page.locator('[data-resource-rule-meta]').textContent(),/利用率 %/);
      assert.equal(await page.locator(`${row('node-open')} [data-resource-card="0"] .resource-bay-value`).textContent(),'70%');
      await waitForMotion(page);
      assert.equal(await page.locator(`${row('node-open')} [data-resource-card="0"] .resource-fill`).evaluate(async node=>{await Promise.all(node.getAnimations().map(motion=>motion.finished));return getComputedStyle(node).transform;}),'matrix(1, 0, 0, 0.7, 0, 0)');
      assert.equal(await overflow(),0,label);
      await page.screenshot({path:join(shots,`resources-v2-${width}-${motion}.png`),fullPage:true,animations:'disabled'});
      // With no servers, the page still offers the way to 协作.
      await page.goto(origin+'/?empty');await page.getByRole('button',{name:'去协作区'}).click();
      assert.equal(await page.evaluate(()=>window.room()),'community');
      assert.deepEqual(errors,[]);console.log(`resources v2 ${label} PASS`);
    }finally{await context.close();}
  }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
