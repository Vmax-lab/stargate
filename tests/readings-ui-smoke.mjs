// What is drawn is what is written. Every reading that has a length or a place – the three dials of a running task,
// its light on the flight path, the bands and the bays of a server – is measured on the rendered pixels and compared
// with its number: within one point in a hundred at 0, 1, 50, 76 and 100, and hatched, never empty, when unknown.
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../dist'),origin='https://readings-fixture.test',shots=process.env.UI_SCREENSHOTS;
if(shots)await mkdir(shots,{recursive:true});
const VALUES=[0,1,50,76,100,null],WIDTHS=[1440,390,320],TOLERANCE=1;
const index=await readFile(join(root,'index.html'),'utf8'),sheets=[...index.matchAll(/<link[^>]+href="([^"]+\.css)"/g)].map(match=>match[1].replace(/^\.?\/?/,''));
const html=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${sheets.map(name=>`<link rel="stylesheet" href="/${name}">`).join('')}</head><body class="sb root"><main id="main"><div class="page-heading"><h1 id="page-title">算力</h1><p id="page-eyebrow"></p><div class="heading-actions"></div></div><section data-page="resources" id="page-resources"><div class="section-kicker"><span id="resource-summary"></span></div><p id="monitor-status"></p><div class="resource-grid" id="machine-grid"></div></section><section data-page="jobs" id="page-jobs" hidden><div id="jobs-room"></div></section></main><script type="module">
  import {resourcesUI} from '/resources-ui.js';
  import {jobsRoom} from '/jobs-room.js';
  import {MACHINES} from '/machines.js';
  const machine=MACHINES.find(item=>item.cards===8),now=()=>new Date().toISOString();
  const job={id:'demo',userId:'me',username:'me',name:'示例训练',machine:machine.id,cards:1,state:'RUNNING',createdAt:now(),assignedIndices:[0],spec:{id:'demo',argv:['python','train.py']}};
  const store={principal:{userId:'me',role:'member'},users:[{id:'me',role:'member',enabled:true,limits:{[machine.id]:8},total:8}],jobs:[job],production:true,data:{gpuq:{stale:false,hosts:[]},jobs:[job],operationalMaintenance:{machines:{}}},usage:()=>0,onAuthChange(){},call:async()=>({})};
  let room,page='resources';
  // One card per value on the server, and one running task that reads the chosen value on all three dials.
  window.set=(values,shown)=>{
    const card=(value,index)=>({index,model:'Example GPU',memoryUsedMiB:value===null?null:value*320,memoryTotalMiB:32000,utilization:value,temperatureC:41,powerDrawW:80,powerLimitW:300,processesAvailable:true,processes:[{pid:index+1,memoryMiB:10}],tasks:[]});
    const cells=[shown,...values.filter(value=>value!==null)];while(cells.length<machine.cards)cells.push(50);
    const checkedAt=now();store.data.gpuq={stale:false,checkedAt,hosts:[{id:machine.id,reachable:true,checkedAt,tasks:[],disks:[],gpuq:{connected:true,health:'ok',schedulableIndices:cells.map((_,index)=>index)},gpus:cells.map(card)}]};
    job.startedAt=now();job.latestAttempt={id:'A1',ordinal:1,state:'RUNNING',startedAt:Date.now()/1000-600,finishedAt:null,exitCode:null,failureReason:null};
    job.state=shown===null?'UNKNOWN':'RUNNING';
    job.progress={reported:true,stale:false,snapshot:{phase:'train',epochsCompleted:shown??0,epochsTotal:100,stepsCompleted:null,stepsTotal:null,metrics:{},etaSeconds:60}};
  };
  window.set([],50);
  const render=resourcesUI(store,{machines:[machine],getPage:()=>page,navigate(){}});room=jobsRoom(store,{toast(){},machines:[machine],getPage:()=>page});
  window.show=next=>{page=next;for(const section of document.querySelectorAll('[data-page]'))section.hidden=section.dataset.page!==next;render();room();};
  window.ready=true;
</script></body></html>`;

// Runs in the page on a screenshot of one element: how much of the shape is lit, in hundredths.
const lit=async({png,shape})=>{
  const bitmap=await createImageBitmap(await (await fetch('data:image/png;base64,'+png)).blob()),{width,height}=bitmap,canvas=new OffscreenCanvas(width,height),context=canvas.getContext('2d');
  context.drawImage(bitmap,0,0);const data=context.getImageData(0,0,width,height).data,light=(x,y)=>{const at=4*(Math.min(height-1,Math.max(0,Math.round(y)))*width+Math.min(width-1,Math.max(0,Math.round(x))));return (data[at]+data[at+1]+data[at+2])/3;};
  const share=(steps,point)=>{let on=0,runs=0,before=false;for(let i=0;i<steps;i++){const now=light(...point((i+.5)/steps))>170;on+=now;runs+=now&&!before;before=now;}return {value:100*on/steps,runs};};
  // The dial runs clockwise over 270° from the lower left, at 44 % of its width.
  if(shape==='dial')return share(2160,t=>{const angle=(135+270*t)*Math.PI/180;return [width/2+Math.cos(angle)*width*.44-.5,height/2+Math.sin(angle)*width*.44-.5];});
  return share(width,t=>[t*width,height/2]);
};
const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}}),problems=[];
const near=(label,drawn,written)=>{if(!(Math.abs(drawn-written)<=TOLERANCE))problems.push(`${label}: written ${written}, drawn ${Number(drawn).toFixed(1)}`);};
try{
  for(const width of WIDTHS){
    const context=await browser.newContext({viewport:{width,height:900},deviceScaleFactor:3,reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(15000);
    page.on('pageerror',error=>problems.push(width+' '+error.message));
    await page.route('**/*',async route=>{const path=new URL(route.request().url()).pathname;if(path==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:html});if(path.startsWith('/api/'))return route.fulfill({contentType:'application/json',body:'{}'});
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'}[extname(path)]||'application/octet-stream',body:await readFile(join(root,path)).catch(()=>'')});});
    const read=async(locator,shape)=>page.evaluate(lit,{png:(await locator.screenshot()).toString('base64'),shape});
    await page.goto(origin);await page.waitForFunction(()=>window.ready,null,{timeout:5000}).catch(error=>{throw new Error(problems.join('\n')||error.message);});
    for(const value of VALUES){
      const label=`${width} ${value??'unknown'}`;
      await page.evaluate(([values,value])=>{window.set(values,value);window.show('jobs');},[VALUES,value]);
      await page.evaluate(()=>document.dispatchEvent(new CustomEvent('sg-open-job',{detail:{id:'demo'}})));
      const drawer=page.locator('.jr-drawer.on');await drawer.locator('.jr-dial').nth(2).waitFor();await page.evaluate(()=>document.fonts.ready);
      if(shots)await drawer.screenshot({path:join(shots,`readings-${width}-${value??'unknown'}.png`)});
      const names=await drawer.locator('.jr-ro-k').allTextContents(),dials=drawer.locator('.jr-dial');
      for(let i=0;i<3;i++){
        const seen=await read(dials.nth(i),'dial'),name=`${label} ${names.at(i-3)}`;
        if(value!==null){near(name,seen.value,value);continue;}
        // Unknown: strokes all the way round and the word, not an empty dial, not a solid arc and not a zero.
        if(seen.runs<20||seen.value>70)problems.push(`${name} is not hatched: ${seen.runs} strokes, ${seen.value.toFixed(0)} % solid`);
      }
      // Every stage mark sits on the line, the last one at its very end, whatever the state.
      const strays=await drawer.locator('.jr-sky').evaluate(sky=>{
        const paths=[...sky.querySelectorAll('svg>path')].map(path=>({path,length:path.getTotalLength(),to:path.getScreenCTM()}));
        return [...sky.querySelectorAll('.jr-trk li')].flatMap(stage=>{const box=stage.querySelector('.jr-mk').getBoundingClientRect(),x=box.left+box.width/2,y=box.top+box.height/2;let near=Infinity;
          for(const {path,length,to} of paths)for(let i=0;i<=400;i++){const point=path.getPointAtLength(length*i/400).matrixTransform(to);near=Math.min(near,Math.hypot(point.x-x,point.y-y));}
          const last=stage===stage.parentElement.lastElementChild,end=Math.max(...paths.map(({path,length,to})=>path.getPointAtLength(length).matrixTransform(to).x));
          return near>2||last&&Math.abs(end-x)>1.5?[stage.querySelector('.jr-k').textContent+' '+near.toFixed(1)+' / '+(end-x).toFixed(1)]:[];});
      });
      if(strays.length)problems.push(`${label} marks off the flight path: ${strays.join(', ')}`);
      if(value===null){assert.equal(await drawer.locator('.jr-ros .jr-ro.is-unknown').count(),3,label);continue;}
      // The light on the flight path stands between 运行 and 结束 as far as the progress says, and on the line itself.
      const flight=await drawer.locator('.jr-sky').evaluate(sky=>{
        const middle=node=>{const box=node.getBoundingClientRect();return {x:box.left+box.width/2,y:box.top+box.height/2};},marks=[...sky.querySelectorAll('.jr-mk')].map(middle),craft=middle(sky.querySelector('.jr-craft')),path=sky.querySelector('.flight');
        const end=path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM());
        return {share:100*(craft.x-marks[3].x)/(marks[4].x-marks[3].x),off:Math.hypot(craft.x-end.x,craft.y-end.y)};
      });
      near(label+' 航迹',flight.share,value);if(flight.off>1.5)problems.push(`${label} light is ${flight.off.toFixed(1)}px off its path`);
    }
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.jr-drawer.on'));
    // The task list and the server page draw the same numbers as bands and bays.
    for(const value of [0,1,50,76,100]){
      await page.evaluate(([values,value])=>{window.set(values,value);window.show('jobs');},[VALUES,value]);
      const band=page.locator('.jr-row .jr-tape-tr').first();if(await band.isVisible())near(`${width} ${value} 列表进度`,(await read(band,'band')).value,value);
    }
    await page.evaluate(([values])=>{window.set(values,76);window.show('resources');},[VALUES]);
    for(const mode of ['memory','utilization']){
      const button=page.locator(`[data-resource-metric="${mode}"]`);await button.click();
      const bays=await page.locator('.resource-tower-bar').evaluateAll(bars=>bars.map(bar=>{const fill=bar.querySelector('.resource-fill'),box=bar.getBoundingClientRect(),level=fill?.getBoundingClientRect(),line=new DOMMatrix(getComputedStyle(bar,'::after').transform);
        return {kind:bar.className,written:fill?Number(fill.dataset.resourceLevel):null,text:bar.closest('.resource-tower')?.innerText.replace(/\s+/g,' '),drawn:level?.height?100*level.height/box.height:null,line:-100*line.f/box.height};}));
      if(shots){await page.locator('.resource-tower').first().scrollIntoViewIfNeeded();await page.screenshot({path:join(shots,`bays-${width}-${mode}.png`)});}
      const cards=[76,0,1,50,76,100,50,50];assert.equal(bays.length,8,`${width} ${mode}`);
      bays.forEach((bay,index)=>{if(/\bfree\b/.test(bay.kind))return;near(`${width} ${mode} 卡 ${index} 写`,bay.written,cards[index]);near(`${width} ${mode} 卡 ${index} 面`,bay.drawn??0,cards[index]);near(`${width} ${mode} 卡 ${index} 线`,bay.line,cards[index]);});
    }
    await context.close();
  }
  if(problems.length)console.error(problems.join('\n'));assert.equal(problems.length,0,problems.length+' readings are not drawn as written');console.log('readings PASS');
}finally{await browser.close();}
