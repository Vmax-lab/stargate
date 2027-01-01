// The compute page at the size of a real fleet and beyond: 1, 6, 12 and 20 servers of 1 to 12 cards at 1440, 1024, 390 and
// 320. Every server stands in the first drawing with its name and its count whole, no circle meets another or the words in
// the middle, free is the brightest thing there is, and rows come out even.
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../dist'),origin='https://fleet-fixture.test',shots=process.env.UI_SCREENSHOTS;
if(shots)await mkdir(shots,{recursive:true});
const WIDTHS=[1440,1024,390,320],CARDS=[8,8,8,6,8,3,12,4,1,8,10,2,8,8,8,8,8,8,8,2],COLUMNS={1440:{1:1,6:6,12:6,20:6},1024:{1:1,6:3,12:4,20:4},390:{1:1,6:2,12:3,20:3},320:{1:1,6:2,12:3,20:3}};
const sheets=[...(await readFile(join(root,'index.html'),'utf8')).matchAll(/<link rel="stylesheet" href="\.\/([^"]+\.css)" \/>/g)].map(match=>match[1]).filter(name=>name!=='splash.css');
const html=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${sheets.map(name=>`<link rel="stylesheet" href="/${name}">`).join('')}</head><body class="sb root"><div class="shell"><main id="main-content"><div class="page-heading"><div><h1 id="page-title">算力</h1></div><div class="heading-actions"></div></div><section data-page="resources" id="page-resources"><span id="resource-summary"></span><p id="monitor-status"></p><div class="resource-grid" id="machine-grid"></div></section></main></div><script type="module">
  import {resourcesUI} from '/resources-ui.js';
  const checkedAt='2026-12-05T08:00:00Z',machines=[],limits={},store={principal:{userId:'me',role:'member'},users:[{id:'me',role:'member',enabled:true,limits,total:99}],jobs:[],production:true,data:{gpuq:{stale:false,checkedAt,hosts:[]},operationalMaintenance:{machines:{}}},usage:()=>0,onAuthChange(){}};
  window.fleet=cards=>{
    machines.splice(0,machines.length,...cards.map((count,order)=>({id:order===6?'render-node-west-12':'node-'+(order+1),cards:count,model:'Example GPU',memory:'24GB'})));for(const {id} of machines)limits[id]=12;
    // Every fifth server is full and the fourth does not answer.
    store.data.gpuq.hosts=machines.map(({id,cards},order)=>({id,reachable:order!==3,checkedAt,tasks:[],disks:[],gpuq:{connected:true,health:'ok',schedulableIndices:[...Array(cards).keys()]},
      gpus:order===3?[]:Array.from({length:cards},(_,index)=>{const busy=order%5===4||index%2===1;return {index,model:'Example GPU',memoryUsedMiB:busy?22000:300,memoryTotalMiB:24576,utilization:busy?70:0,temperatureC:41,powerDrawW:80,powerLimitW:300,processesAvailable:true,processes:busy?[{pid:7,memoryUsedMiB:8192}]:[]};})}));
    render();
  };
  const render=resourcesUI(store,{machines,getPage:()=>'resources',navigate(){}});window.ready=true;
</script></body></html>`;
const measure=()=>{
  const ink=node=>{const range=document.createRange();range.selectNodeContents(node);return range.getBoundingClientRect();},light=node=>{const [r,g,b,a=1]=getComputedStyle(node).backgroundColor.match(/[\d.]+/g).map(Number);return a*(r+g+b)/3;},problems=[];
  const plots=[...document.querySelectorAll('.plot')].map(plot=>{
    const name=plot.querySelector('.plot-name'),box=plot.querySelector('.engine').getBoundingClientRect(),cards=[...plot.querySelectorAll('.engine>i')].map(card=>{const rect=card.getBoundingClientRect();return {free:card.matches('.free'),light:light(card),x:rect.x+rect.width/2,y:rect.y+rect.height/2,r:rect.width/2};}),id=plot.dataset.key;
    for(const [index,a] of cards.entries()){
      if(Math.hypot(a.x-box.x-box.width/2,a.y-box.y-box.height/2)+a.r>box.width/2+.5)problems.push(id+' a card leaves its server');
      for(const b of cards.slice(index+1))if(Math.hypot(a.x-b.x,a.y-b.y)<a.r+b.r+1)problems.push(id+' two cards meet');
      for(const word of plot.querySelectorAll('.engine-centre>*')){const t=ink(word),dx=Math.max(t.left-a.x,0,a.x-t.right),dy=Math.max(t.top-a.y,0,a.y-t.bottom);if(Math.hypot(dx,dy)<a.r-1)problems.push(id+' a card covers '+word.textContent);}
    }
    if(cards.some(card=>card.free)&&Math.min(...cards.filter(card=>card.free).map(card=>card.light))<=Math.max(0,...cards.filter(card=>!card.free).map(card=>card.light))+100)problems.push(id+' free does not stand out');
    if(name.scrollWidth>name.clientWidth+1)problems.push(id+' name is cut');
    return {id,y:Math.round(box.y),size:box.width,left:box.left,right:box.right,words:plot.querySelector('.engine-centre').textContent};
  });
  return {problems:[...new Set(problems)],plots,rows:Object.values(Object.groupBy(plots,plot=>plot.y)).map(row=>row.length),note:document.querySelector('[data-summary-note=free]').textContent,overflow:document.documentElement.scrollWidth-innerWidth};
};
const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}}),problems=[];
try{
  await Promise.all(WIDTHS.map(async width=>{
    const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>problems.push(width+' '+error.message));
    await page.route('**/*',async route=>{const path=new URL(route.request().url()).pathname;if(path==='/')return route.fulfill({contentType:'text/html; charset=utf-8',headers:{'Content-Security-Policy':"style-src 'self'"},body:html});
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.webp':'image/webp','.avif':'image/avif'}[extname(path)]||'application/octet-stream',body:await readFile(join(root,path)).catch(()=>'')});});
    await page.goto(origin);await page.waitForFunction(()=>window.ready);
    for(const count of [1,6,12,20]){
      const label=`${width} ${count} servers`;await page.evaluate(cards=>window.fleet(cards),CARDS.slice(0,count));await page.evaluate(()=>document.fonts.ready);
      const seen=await page.evaluate(measure);if(shots)await page.screenshot({path:join(shots,`fleet-${width}-${count}.png`),fullPage:true});
      problems.push(...seen.problems.map(problem=>label+' '+problem));
      assert.equal(seen.plots.length,count,label);assert.equal(seen.overflow,0,label+' no sideways scroll');
      assert.equal(seen.rows[0],COLUMNS[width][count],label+' in a row');assert.ok(seen.plots.every(plot=>plot.left>=0&&plot.right<=width&&plot.size>=84),label+' sizes '+JSON.stringify(seen.plots.map(plot=>plot.size)));
      assert.equal(seen.note,count===1?'都在 node-1':count>6?'最多在 render-node-west-12，6 张':'最多在 node-1，4 张',label);
      if(count>3){assert.equal(seen.plots[3].words,'未知',label);assert.match(seen.plots[4].words,/^0空闲$/,label);}
    }
    await context.close();
  }));
  assert.deepEqual(problems.sort(),[]);console.log('fleet PASS');
}finally{await browser.close();}
