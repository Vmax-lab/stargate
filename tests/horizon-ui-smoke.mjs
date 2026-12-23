// The horizon at the size of a real fleet: 6 to 9 servers, 41 to 65 cards, up to every card free. No mark and no
// beam may cross a word or a number, server names stay apart, and a name is cut short only when it has no room.
// Where they do not all fit the horizon is turned: the same holds at every stop until the last server has come by.
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,join,extname} from 'node:path';
import {chromium} from 'playwright';
import {settled} from './horizon-geometry.mjs';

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
// Runs in the page. Marks and beams are rotated, and so is what they stand on once it is turned, so both are walked point by point
// in their own coordinates. What is behind the edge has no name and no mark.

const measure=()=>{
  // Lines that a clamp hides are not on the screen; everything else counts, hit box and all.
  const box=node=>{const range=document.createRange(),clip=getComputedStyle(node).overflowY==='hidden'?node.getBoundingClientRect().bottom:Infinity;range.selectNodeContents(node);return [...range.getClientRects()].filter(rect=>rect.width>1&&rect.height>1&&rect.top<clip-2);};
  const view=document.querySelector('.resource-horizon'),turns=view.classList.contains('turns'),shown=node=>getComputedStyle(node.closest('.resource-switch button')||node).opacity==='1';
  const words=[...document.querySelectorAll('.page-heading h1,.page-heading .button,.resource-summary dt,.resource-num,.resource-ro-v small,.resource-ro-t,.resource-switch .server-id,.resource-switch button>span:last-child,.resource-summary-note>span')]
    .filter(node=>node.textContent.trim()&&shown(node)).flatMap(node=>box(node).map(rect=>({text:node.textContent.trim(),left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom})));
  const hits=new Set();let beams=0,shortest=Infinity,longest=0;
  for(const mark of document.querySelectorAll('.resource-arc i')){
    if(getComputedStyle(mark).visibility==='hidden')continue;
    let turn=new DOMMatrix();for(let node=mark;node&&node!==document.body;node=node.offsetParent){const style=getComputedStyle(node),[x,y]=style.transformOrigin.split(' ').map(parseFloat);turn=new DOMMatrix().translate(node.offsetLeft+x,node.offsetTop+y).multiply(new DOMMatrix(style.transform)).translate(-x,-y).multiply(turn);}
    const width=mark.offsetWidth,height=mark.offsetHeight,beam=mark.matches('.free')?parseFloat(getComputedStyle(mark,'::before').height):0;
    if(mark.matches('.free')){beams++;shortest=Math.min(shortest,beam);longest=Math.max(longest,beam);}
    const at=(x,y)=>{const point=turn.transformPoint(new DOMPoint(width/2+x,height+y));return [point.x-scrollX,point.y-scrollY];};
    const points=[];for(let y=0;y<=height;y++)points.push(at(-width/2,-y),at(width/2,-y));for(let y=0;y<=beam;y++)points.push(at(0,-height-y));
    for(const [x,y] of points)for(const word of words)if(x>word.left-2&&x<word.right+2&&y>word.top&&y<word.bottom)hits.add(`${word.text} × ${mark.className}`);
  }
  const names=[...document.querySelectorAll('.resource-switch button')].filter(shown).map(button=>{const id=button.querySelector('.server-id'),head=button.querySelector('.server-id-head'),rects=[...button.children].flatMap(box);
    return {id:id.title,cut:[head,button.lastElementChild].some(node=>node.scrollWidth>node.clientWidth),left:Math.min(...rects.map(rect=>rect.left)),right:Math.max(...rects.map(rect=>rect.right)),top:Math.min(...rects.map(rect=>rect.top)),bottom:Math.max(...rects.map(rect=>rect.bottom))};});
  const crossed=names.flatMap((a,index)=>names.slice(index+1).filter(b=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom).map(b=>a.id+' × '+b.id));
  const values=[...new Set([...document.querySelectorAll('.resource-bay-value')].filter(node=>{const text=document.createRange();text.selectNodeContents(node);return text.getBoundingClientRect().width>node.getBoundingClientRect().width+.05;}).map(node=>node.textContent))];
  return {turns,end:view.querySelector('[data-turn="1"]')?.getAttribute('aria-disabled')!=='false',hits:[...hits],values,names,crossed,beams,shortest,longest,overflow:document.documentElement.scrollWidth-innerWidth};
};
// Beams that come round behind the free count fade before they reach it (resources.css). Where one would meet a word, the
// picture decides: with the marks gone, not one dot of that word may look any different.
async function meets(page,hits){
  if(!hits.length)return [];
  const look=async()=>(await page.screenshot({animations:'disabled'})).toString('base64'),withMarks=await look();await page.locator('.resource-arc').evaluate(node=>{node.style.visibility='hidden';for(const place of node.children)place.dataset.was=place.style.visibility,place.style.visibility='hidden';});
  const without=await look();await page.locator('.resource-arc').evaluate(node=>{node.style.visibility='';for(const place of node.children){place.style.visibility=place.dataset.was;delete place.dataset.was;}});
  const touched=await page.evaluate(async([a,b])=>{
    const read=async text=>{const image=await createImageBitmap(await (await fetch('data:image/png;base64,'+text)).blob()),canvas=new OffscreenCanvas(image.width,image.height),pen=canvas.getContext('2d');pen.drawImage(image,0,0);return pen.getImageData(0,0,image.width,image.height);},[x,y]=await Promise.all([read(a),read(b)]),out=[];
    for(const node of document.querySelectorAll('.page-heading h1,.page-heading .button,.resource-summary dt,.resource-num,.resource-ro-v small,.resource-ro-t,.resource-switch .server-id,.resource-switch button>span:last-child,.resource-summary-note>span')){
      const range=document.createRange();range.selectNodeContents(node);let most=0;
      for(const box of range.getClientRects())for(let v=Math.max(0,Math.ceil(box.top));v<Math.min(x.height,box.bottom);v++)for(let u=Math.max(0,Math.ceil(box.left));u<Math.min(x.width,box.right);u++){const at=(v*x.width+u)*4;for(let c=0;c<3;c++)most=Math.max(most,Math.abs(x.data[at+c]-y.data[at+c]));}
      if(most>24)out.push(node.textContent.trim());
    }
    return out;
  },[withMarks,without]);
  return hits.filter(hit=>touched.some(text=>hit.startsWith(text+' × ')));
}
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
      // New readings leave the horizon where it was turned to, so every round begins by going back to the first server.
      while(await page.locator('.resource-horizon [data-turn="-1"][aria-disabled=false]').count()){await page.locator('.resource-horizon [data-turn="-1"]').click();await settled(page);}
      const whole=new Set();
      for(let stop=0;stop<12;stop++){
        await settled(page);const seen=await page.evaluate(measure),label=`${width} ${name} ${state}${stop?' stop '+stop:''}`;for(const server of seen.names)whole.add(server.id);
        if(shots)await page.screenshot({path:join(shots,`horizon-${width}-${name}-${state}${stop?'-'+stop:''}.png`)});
        const hits=seen.turns?await meets(page,seen.hits):seen.hits;if(hits.length)problems.push(label+' crosses '+hits.join(', '));
        if(seen.crossed.length)problems.push(label+' names touch '+seen.crossed.join(', '));
        // Bay readings stay whole too.
        if(seen.values.length)problems.push(label+' cuts readings '+seen.values.join(', '));
        if(seen.overflow>0)problems.push(label+' scrolls sideways '+seen.overflow);
        // Clearing the words must not cost the light: every free card keeps a beam, and the open sky keeps long ones.
        if(!seen.beams||seen.shortest<14||seen.longest<(width<760?40:56))problems.push(`${label} beams ${seen.shortest}–${seen.longest}`);
        // Six servers with 13-letter names have room for every name at every width, and so has every horizon that is turned.
        if((name==='six'||width<760||seen.turns)&&seen.names.some(server=>server.cut))problems.push(label+' cuts '+seen.names.filter(server=>server.cut).map(server=>server.id).join(', '));
        if(seen.end)break;
        await page.locator('.resource-horizon [data-turn="1"]').click();
      }
      if(whole.size!==cards.length)problems.push(`${width} ${name} ${state} shows ${whole.size} of ${cards.length} servers`);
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
