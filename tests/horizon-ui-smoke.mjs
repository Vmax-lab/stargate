// The horizon at the size of a real fleet: 6 to 9 servers, 41 to 65 cards, up to every card free. No mark and no
// beam may cross a word or a number, server names stay apart, and a name is cut short only when it has no room.
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../dist'),origin='https://horizon-fixture.test',shots=process.env.UI_SCREENSHOTS;
if(shots)await mkdir(shots,{recursive:true});
const FLEETS={six:[8,8,8,6,8,3],nine:[8,8,8,8,8,8,8,6,3]},WIDTHS=[320,390,768,1024,1100,1280,1440,1920];
const sheets=['fonts.css','starbase.css','shell.css','workbench.css','maintenance-experience.css','sky.css','resources.css','portal-shell.css'];
const html=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">${sheets.map(name=>`<link rel="stylesheet" href="/${name}">`).join('')}</head><body class="sb root"><div class="shell"><main id="main-content"><header class="page-heading"><h1 id="page-title">算力</h1><div class="heading-actions"><button id="jobs-new" class="button primary" type="button">新建任务</button></div></header><section id="page-resources"><div id="resource-summary"></div><p id="monitor-status"></p><div id="machine-grid"></div></section></main></div><script type="module">
  import {resourcesUI} from '/resources-ui.js';
  const checkedAt='2026-12-05T08:00:00Z',machines=[],limits={},store={principal:{userId:'me',role:'member'},users:[{id:'me',role:'member',enabled:true,limits,total:99}],jobs:[{id:'own',userId:'me',state:'RUNNING',name:'示例训练'}],production:true,data:{gpuq:{stale:false,checkedAt,hosts:[]},operationalMaintenance:{machines:{}}},usage:()=>0,onAuthChange(){}};
  const task={id:'own',source:'portal',name:'示例训练',submitter:{name:'成员甲',username:'me'}};
  const gpu=(index,state)=>({index,model:'Example GPU',memoryUsedMiB:state==='free'?300:22630,memoryTotalMiB:24576,utilization:state==='free'?0:70,temperatureC:41,powerDrawW:80,powerLimitW:300,processesAvailable:true,processes:state==='free'?[]:[{pid:7,memoryUsedMiB:8192,task:state==='mine'?task:{...task,id:'peer',submitter:{name:'成员乙',username:'peer'}}}]});
  // mixed: a bit of everything and one silent server; free: every card free; silent: two whole servers unread, the longest note.
  window.fleet=(cards,state)=>{
    machines.splice(0,machines.length,...cards.map((count,index)=>({id:'node-'+(5090-index*10)+'-'+count+'-'+index,cards:count,model:'Example GPU',memory:'24GB'})));
    for(const machine of machines)limits[machine.id]=8;
    const silent=state==='mixed'?[3]:state==='silent'?[1,4]:[];
    store.data.gpuq.hosts=machines.map((machine,order)=>({id:machine.id,reachable:!silent.includes(order),checkedAt,tasks:[],disks:[],gpuq:{connected:true,health:'ok',schedulableIndices:[...Array(machine.cards).keys()]},
      gpus:silent.includes(order)?[]:Array.from({length:machine.cards},(_,index)=>gpu(index,state!=='mixed'||index>4||order===4?'free':order===0&&index>2?'mine':'used'))}));
    render();
  };
  // Every state a card can be in, or only a server that is not open: the legend must name what is drawn and nothing else.
  window.rare=only=>{
    window.fleet(only?[4]:[6,2,2],'free');const hosts=store.data.gpuq.hosts,name=order=>machines[order].id;
    delete limits[name(only?0:2)];hosts[only?0:2].gpus[0]=gpu(0,'used');
    if(!only){hosts[0].gpus=[gpu(0,'mine'),gpu(1,'used'),gpu(2,'free'),{...gpu(3,'free'),mig:{enabled:true}},{...gpu(4,'used'),lent:true},{...gpu(5,'free'),processesAvailable:false}];store.data.operationalMaintenance={machines:{[name(1)]:{reason:'更换风扇',since:checkedAt}}};}
    render();store.data.operationalMaintenance={machines:{}};
  };
  const render=resourcesUI(store,{machines,getPage:()=>'resources',navigate(){}});window.ready=true;
</script></body></html>`;
// Runs in the page. Marks and beams are rotated, so both are walked point by point in their own coordinates.
const measure=()=>{
  // Lines that a clamp hides are not on the screen; everything else counts, hit box and all.
  const box=node=>{const range=document.createRange(),clip=getComputedStyle(node).overflowY==='hidden'?node.getBoundingClientRect().bottom:Infinity;range.selectNodeContents(node);return [...range.getClientRects()].filter(rect=>rect.width>1&&rect.height>1&&rect.top<clip-2);};
  const words=[...document.querySelectorAll('.page-heading h1,.page-heading .button,.resource-summary dt,.resource-num,.resource-ro-v small,.resource-ro-t,.resource-switch .server-id,.resource-switch button>span:last-child,.resource-summary-note>span')]
    .filter(node=>node.textContent.trim()).flatMap(node=>box(node).map(rect=>({text:node.textContent.trim(),left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom})));
  const arc=document.querySelector('.resource-arc').getBoundingClientRect(),hits=new Set();let beams=0,shortest=Infinity,longest=0;
  for(const mark of document.querySelectorAll('.resource-arc i')){
    const width=mark.offsetWidth,height=mark.offsetHeight,turn=new DOMMatrix(getComputedStyle(mark).transform),beam=mark.matches('.free')?parseFloat(getComputedStyle(mark,'::before').height):0;
    if(mark.matches('.free')){beams++;shortest=Math.min(shortest,beam);longest=Math.max(longest,beam);}
    const at=(x,y)=>{const point=turn.transformPoint(new DOMPoint(x,y));return [arc.left+mark.offsetLeft+width/2+point.x,arc.top+mark.offsetTop+height+point.y];};
    const points=[];for(let y=0;y<=height;y++)points.push(at(-width/2,-y),at(width/2,-y));for(let y=0;y<=beam;y++)points.push(at(0,-height-y));
    for(const [x,y] of points)for(const word of words)if(x>word.left-2&&x<word.right+2&&y>word.top&&y<word.bottom)hits.add(`${word.text} × ${mark.className}`);
  }
  const names=[...document.querySelectorAll('.resource-switch button')].map(button=>{const id=button.querySelector('.server-id'),head=button.querySelector('.server-id-head'),rects=[...button.children].flatMap(box);
    return {id:id.title,cut:[head,button.lastElementChild].some(node=>node.scrollWidth>node.clientWidth),left:Math.min(...rects.map(rect=>rect.left)),right:Math.max(...rects.map(rect=>rect.right)),top:Math.min(...rects.map(rect=>rect.top)),bottom:Math.max(...rects.map(rect=>rect.bottom))};});
  const crossed=names.flatMap((a,index)=>names.slice(index+1).filter(b=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom).map(b=>a.id+' × '+b.id));
  const values=[...new Set([...document.querySelectorAll('.resource-bay-value')].filter(node=>{const text=document.createRange();text.selectNodeContents(node);return text.getBoundingClientRect().width>node.getBoundingClientRect().width+.05;}).map(node=>node.textContent))];
  return {hits:[...hits],values,names,crossed,beams,shortest,longest,overflow:document.documentElement.scrollWidth-innerWidth};
};
const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}}),problems=[];
try{
  await Promise.all(WIDTHS.map(async width=>{
    const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'}),page=await context.newPage();page.setDefaultTimeout(15000);
    page.on('pageerror',error=>problems.push(width+' '+error.message));
    await page.route('**/*',async route=>{const path=new URL(route.request().url()).pathname;if(path==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:html});
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'}[extname(path)]||'application/octet-stream',body:await readFile(join(root,path))});});
    await page.goto(origin);await page.waitForFunction(()=>window.ready);
    // While the page moves into place the button stays level with the title instead of dropping under it.
    const drop=await page.evaluate(()=>{const button=document.querySelector('#jobs-new'),host=button.parentElement,top=button.getBoundingClientRect().top;host.style.translate='0 12px';const moved=button.getBoundingClientRect().top;host.style.translate='';return Math.abs(moved-top);});
    if(drop>12)problems.push(`${width} the new-task button drops ${drop}px while the page moves`);
    for(const [name,cards] of Object.entries(FLEETS))for(const state of ['mixed','free','silent']){
      await page.evaluate(([cards,state])=>window.fleet(cards,state),[cards,state]);await page.evaluate(()=>document.fonts.ready);
      const seen=await page.evaluate(measure),label=`${width} ${name} ${state}`;
      if(shots)await page.screenshot({path:join(shots,`horizon-${width}-${name}-${state}.png`)});
      if(seen.hits.length)problems.push(label+' crosses '+seen.hits.join(', '));
      if(seen.crossed.length)problems.push(label+' names touch '+seen.crossed.join(', '));
      // Bay readings stay whole too.
      if(seen.values.length)problems.push(label+' cuts readings '+seen.values.join(', '));
      if(seen.overflow>0)problems.push(label+' scrolls sideways '+seen.overflow);
      // Clearing the words must not cost the light: every free card keeps a beam, and the open sky keeps long ones.
      if(!seen.beams||seen.shortest<14||seen.longest<(width<760?40:56))problems.push(`${label} beams ${seen.shortest}–${seen.longest}`);
      // Six servers with 13-letter names have room for every name at every width, and so does the strip to swipe on a phone.
      if((name==='six'||width<760)&&seen.names.some(server=>server.cut))problems.push(label+' cuts '+seen.names.filter(server=>server.cut).map(server=>server.id).join(', '));
    }
    for(const [only,names] of [[false,'我的 在用 空闲 半卡 MIG 借用 未知 维护 未开通 · 匿名'],[true,'未开通 · 匿名']]){
      await page.evaluate(only=>window.rare(only),only);if(shots)await page.screenshot({path:join(shots,`horizon-${width}-${only?'closed':'rare'}.png`)});
      const legend=await page.evaluate(()=>[...document.querySelectorAll('[data-legend]')].filter(item=>item.getClientRects().length).map(item=>item.textContent.trim()).join(' '));
      if(legend!==names)problems.push(`${width} the legend says ${legend}, not ${names}`);
      const sideways=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);if(sideways>0)problems.push(`${width} legend scrolls sideways ${sideways}`);
    }
    await context.close();
  }));
  assert.deepEqual(problems.sort(),[]);console.log('horizon PASS');
}finally{await browser.close();}
