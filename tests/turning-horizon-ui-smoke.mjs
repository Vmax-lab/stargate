// A horizon with more on it than fits is turned. 1, 6, 12 and 20 servers of 1 to 8 cards at 1440, 1024, 390 and 320:
// everything fits and nothing changes, or every server comes by with its name whole, apart from the next and clear of
// the arrows, and the arrows say how many are behind each side and what is wrong there. Then the hand, the keyboard, a
// refresh in the middle of a pull, a choice made elsewhere, reduced motion, and the lines to a server that is behind.
import assert from 'node:assert/strict';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {chromium} from 'playwright';
import {lookAt,settled,toTheEnd} from './horizon-geometry.mjs';
const origin='https://turning-horizon.test',root=resolve(import.meta.dirname,'../dist'),shots=process.env.UI_SCREENSHOTS;if(shots)await mkdir(shots,{recursive:true});
const WIDTHS=[1440,1024,390,320],COUNTS=[1,6,12,20],CARDS=[8,8,4,8,2,8,6,8,1,8,3,8,8,7,5,8,8,8,2,8],KINDS=['5090','4090','3090','a6000','a5000'],checkedAt='2026-12-05T10:00:00.000Z',userId='admin-a',TiB=1024**4,SILENT=10;
const fleet=count=>Array.from({length:count},(_,index)=>({id:`node-${KINDS[index%5]}-${CARDS[index]}-${Math.floor(index/5)}`,cards:CARDS[index],model:'Fixture GPU',memory:'24 GB'}));
const PAGES={compute:['resources','.resource-horizon'],data:['datasets','.dr-sky'],transfers:['datasets/transfers','.tr-sky'],admin:['admin','.adm-sky'],community:['community','.cm-sky']};
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})}),problems=[],types={'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.webp':'image/webp','.svg':'image/svg+xml'};

async function visit(width,count,{motion='reduce',touch=false}={}){
  const machines=fleet(count),busy=new Set(),people=Array.from({length:8},(_,index)=>({id:'member-'+index,name:['林深','周明远','Alexandra','陈一诺','许','Benjamin W.','欧阳若水','何'][index],username:'u'+index}));
  const users=[{id:userId,username:'admin',name:'管理员',role:'admin',enabled:true,approvedAt:checkedAt,total:99,limits:Object.fromEntries(machines.map(({id,cards})=>[id,cards]))}];
  const host=({id,cards,model},order)=>({id,reachable:order!==SILENT,checkedAt,samplingStale:false,gpuq:{connected:true,health:'ok',jobs:[],schedulableIndices:[...Array(cards).keys()]},tasks:[],disks:[],
    gpus:order===SILENT?[]:Array.from({length:cards},(_,index)=>{const used=busy.has(id+':'+index);return {index,model,memoryUsedMiB:used?20000:0,memoryTotalMiB:24576,utilization:used?90:0,processesAvailable:true,processes:used?[{pid:7,memoryUsedMiB:20000}]:[]};})});
  const state=()=>({machines,users,jobs:[],executionEnabled:true,execution:{},operationalMaintenance:{global:null,machines:{}},gpuq:{stale:false,checkedAt,hosts:machines.map(host)}});
  const rpc=(op,args)=>{
    if(op==='state')return {principal:{userId,username:'admin',role:'admin'},state:state()};
    if(op==='projects.list')return {projects:[],environmentModes:['oci']};
    if(op==='projects.catalog')return {groups:[]};
    if(op==='projects.retire.list')return {items:[]};
    if(op==='datasets.list')return {datasets:[]};
    if(op==='storage.snapshot'){const order=machines.findIndex(({id})=>id===args.machine),share=order%5/5+.1;return {machines:[{machine:args.machine,refreshing:false,quota:order===SILENT?{volumes:[]}:{volumes:['workspace','datasets'].map(kind=>({kind,fs:kind,usedBytes:share*8*TiB,availableBytes:(1-share)*8*TiB,totalBytes:8*TiB,media:'hdd'}))},projects:{projects:[],complete:true},datasets:{datasets:[],complete:true}}]};}
    if(op==='invites.list')return {invites:[],code:'fixture'};
    if(op==='cloud.info')return {aliyunConnected:false,backend:'aliyun',managedExternally:false,disabled:false,status:'disconnected'};
    if(op==='cloud.import.list')return {imports:[]};
    if(op==='transfers.list'){const at=index=>machines[Math.min(index,count-1)].id;return {transfers:count<2?[]:[{id:'near',kind:'copy',state:'RUNNING',from:at(0),machine:at(1),name:'near',result:{bytes:3,totalBytes:8}},{id:'far',kind:'copy',state:'FAILED',from:at(1),machine:at(count-1),name:'far',result:{bytes:5,totalBytes:8}}],nextCursor:null};}
    if(op==='community.rooms.list')return {rooms:[],canCreate:true};
    if(op==='community.chat.list')return {messages:people.map((author,index)=>({id:String(index+1),body:'第 '+index+' 句',author,createdAt:new Date(Date.parse(checkedAt)+index*60000).toISOString()})),nextCursor:null};
    if(op==='community.posts.list')return {posts:people.map((author,index)=>({id:'post-'+index,kind:'discussion',title:'进展 '+index,body:'正文',author,createdAt:new Date(Date.parse(checkedAt)+index*60000).toISOString(),commentCount:0})),nextCursor:null};
    if(op==='community.notes.list')return {notes:[],nextCursor:null};
    if(op==='community.chat.read')return {chatMentions:0};
    throw Object.assign(Error('Unexpected RPC '+op),{status:404});
  };
  const context=await browser.newContext({viewport:{width,height:900},reducedMotion:motion,...(touch?{hasTouch:true,isMobile:true}:{})}),page=await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror',error=>problems.push(`${width} ${count} ${error.message}`));
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':"style-src 'self'"},body:(await readFile(join(root,'index.html'),'utf8')).replace('globalThis.GPUQ_LOCAL_API=false;','globalThis.GPUQ_LOCAL_API=true;').replace('<head>','<head><script>window.GPUQ_PRODUCTION=true;window.GPUQ_HAS_SESSION=true;</script>')});
    if(url.pathname==='/machines.js')return route.fulfill({contentType:'text/javascript',body:'export const MACHINES='+JSON.stringify(machines)});
    if(url.pathname.startsWith('/api/')){const body=request.postDataJSON();try{const result=rpc(body.operation,body.args||{});return route.fulfill({contentType:'application/json',body:JSON.stringify(body.operation==='state'?result:{ok:true,result})});}catch(error){return route.fulfill({status:error.status||500,contentType:'application/json',body:JSON.stringify({error:error.message})});}}
    try{return route.fulfill({contentType:types[extname(url.pathname)]||'application/octet-stream',body:await readFile(join(root,url.pathname))});}catch{return route.fulfill({status:404,body:''});}
  });
  await page.goto(origin);await page.locator('[data-resource-machine] .resource-tower').first().waitFor({state:'attached'});
  const show=async name=>{
    const [hash,selector]=PAGES[name];await page.evaluate(hash=>{location.hash=hash;},hash);await page.locator(selector).waitFor({state:'visible'});
    if(name==='data')await page.waitForFunction(()=>!document.querySelector('.dr-gauge .wait'));
    if(name==='transfers'&&count>1)await page.locator(selector+' .sky-links g').nth(1).waitFor({state:'attached'});
    if(name==='community')await page.locator(selector+' .sky-names>:nth-child(8)').waitFor({state:'attached'});
    await page.evaluate(()=>document.fonts.ready);await page.evaluate(()=>scrollTo(0,0));await settled(page);return selector;
  };
  // What the 15-second refresh does, now.
  const refresh=async()=>{const answered=page.waitForResponse(response=>response.request().postDataJSON?.()?.operation==='state');await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await answered;await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));};
  return {page,machines,busy,show,refresh,close:()=>context.close()};
}

async function measures(width){
  for(const count of COUNTS){
    const {page,machines,show,close}=await visit(width,count);
    for(const name of Object.keys(PAGES)){
      if(name==='community'&&count!==6)continue;
      const selector=await show(name),label=`${width} ${count} ${name}`,keys=name==='community'?null:machines.map(({id})=>id),came=new Set(),fail=(what,list)=>{if(list.length)problems.push(`${label} ${what}: ${list.slice(0,4).join(', ')}`);};
      const summary=name==='compute'?await page.locator('[data-summary=free]').innerText():null;
      await toTheEnd(page,selector,async(seen,stop)=>{
        if(shots&&(!stop||seen.arrows[1]?.end))await page.screenshot({path:join(shots,`turn-${name}-${width}-${count}-${stop?'end':'start'}.png`)});
        const all=seen.names.map(name=>name.key).filter(key=>!keys||keys.includes(key));for(const key of seen.seen)came.add(key);
        if(keys)assert.deepEqual(all,keys,label+' order');
        fail('names too close',seen.near.map(({of,gap})=>`${of} ${gap.toFixed(0)}`));fail('off the screen',seen.off);fail('names on an arrow',seen.hit);fail('cut',seen.names.filter(name=>name.seen&&name.cut).map(name=>name.key));
        if(seen.overflow>0)fail('scrolls sideways',[seen.overflow]);
        fail('too small to press',[...seen.names.filter(name=>name.seen&&name.press!==null&&name.press<43.99).map(name=>name.key),...seen.arrows.filter(arrow=>arrow.high<43.99||arrow.wide<43.99).map(arrow=>arrow.says)]);
        // A name stands under its own marks; a phone with room for all of them has a strip to swipe on the compute page.
        if(seen.turns||width>=760||name!=='compute')fail('not under its marks',seen.names.filter(({key,seen:shown,left,right})=>shown&&seen.feet[key].length&&Math.abs(seen.feet[key].reduce((sum,{x})=>sum+x,0)/seen.feet[key].length-(left+right)/2)>30).map(({key})=>key));
        if(!seen.turns){assert.deepEqual([seen.arrows.length,seen.touch,seen.seen.length],[0,'auto',seen.names.length],label+' fits: no arrows, no pulling');return;}
        const hidden=seen.names.filter(({seen,key})=>!seen&&all.includes(key)).length;
        assert.equal(seen.arrows[0].count+seen.arrows[1].count,hidden,label+' the arrows count what is behind');assert.equal(seen.touch,'pan-y');assert.equal(seen.arrows[0].end,!stop,label+' starts at the left end');
        // Nobody may take a silent server for a healthy one because it is out of sight.
        if(count>SILENT&&(name==='compute'||name==='data'||name==='admin')){const at=seen.names.findIndex(({key})=>key===machines[SILENT].id),said=seen.arrows.map(arrow=>arrow.says.includes('1 台未知'));assert.deepEqual(said,seen.names[at].seen?[false,false]:seen.names.findIndex(({seen})=>seen)>at?[true,false]:[false,true],label+' the silent server is told');}
        // Both ends of every line stand on their marks, also when one of them is behind.
        if(seen.ends.length&&name==='transfers'){const [near,far]=seen.ends,at=index=>seen.feet[machines[index].id][0],off=(points,index)=>Math.min(...points.map(({x,y})=>Math.hypot(x-at(index).x,y-at(index).y)));fail('a line misses its server',[off(near,0),off(near,1),off(far,1),off(far,count-1)].filter(value=>value>3).map(value=>value.toFixed(1)));}
        if(summary!==null)assert.equal(await page.locator('[data-summary=free]').innerText(),summary,'the total counts every server, not those in sight');
      });
      if(keys)assert.equal(keys.every(key=>came.has(key)),true,label+' every server comes by');
      if(name==='compute')assert.equal(Number(summary),machines.reduce((sum,{cards},order)=>sum+(order===SILENT?0:cards),0));
      if(count===1)assert.equal(await page.locator(selector+'.turns').count(),0);if(count>=12)assert.equal(await page.locator(selector+'.turns').count(),1,label+' turns');
    }
    await close();
  }
}

const turnOf=(page,selector)=>page.locator(selector+' :is(.resource-arc,.sky-arc)').evaluate(node=>node.style.transform);
const seenNow=async(page,selector)=>(await page.evaluate(lookAt,selector)).seen;
async function byHand(width){
  const {page,machines,busy,show,refresh,close}=await visit(width,12,{motion:'no-preference'}),last=machines.at(-1).id;
  for(const name of ['compute','data']){
    const selector=await show(name),view=page.locator(selector),box=await view.boundingBox(),x=box.x+box.width*.7,y=box.y+box.height*.55,chosen=()=>page.locator(name==='compute'?'[data-resource-select][aria-expanded=true]':'.dr-gauge[aria-pressed=true]').evaluateAll(nodes=>nodes.map(node=>node.dataset.resourceSelect||node.dataset.gauge)),before=await chosen(),start=await turnOf(page,selector);
    // Only what the compositor can do by itself moves.
    await page.locator(selector+' [data-turn="1"]').click();
    const played=await view.evaluate(node=>[...new Set(node.getAnimations({subtree:true}).filter(motion=>!(motion instanceof CSSTransition)).flatMap(motion=>motion.effect.getKeyframes().flatMap(frame=>Object.keys(frame))))].filter(key=>!['offset','computedOffset','easing','composite'].includes(key)));
    assert.deepEqual(played.filter(key=>!['transform','opacity'].includes(key)),[]);assert.ok(played.includes('transform'));
    await settled(page);const stepped=await turnOf(page,selector);assert.notEqual(stepped,start);
    // Pulled from the middle of a name: it follows the hand, nothing is chosen, and it stops with whole servers in sight.
    await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+20,y,{steps:4});await page.mouse.move(x+width*.2,y,{steps:6});await page.waitForTimeout(50);const held=await turnOf(page,selector);assert.notEqual(held,stepped);
    // A refresh meanwhile brings the new reading and leaves the hand alone.
    const card=page.locator('.resource-arc i').first(),was=await card.getAttribute('class');busy.has(machines[0].id+':0')?busy.delete(machines[0].id+':0'):busy.add(machines[0].id+':0');
    await refresh();if(name==='compute')assert.notEqual(await card.getAttribute('class'),was,'the new reading is on the horizon');assert.equal(await turnOf(page,selector),held,'the refresh leaves the hand alone');
    await page.mouse.move(x+width*.3,y,{steps:4});await page.waitForTimeout(50);assert.notEqual(await turnOf(page,selector),held,'and the pull goes on');
    await page.mouse.up();await settled(page);assert.deepEqual(await chosen(),before,'a pull chooses nothing');
    const rest=await turnOf(page,selector);assert.ok((await seenNow(page,selector)).length>=(width<760?2:5));await refresh();assert.equal(await turnOf(page,selector),rest,'a refresh does not turn it back');
    // At the end it gives a little, says so, and stands where it stood.
    for(let k=0;k<12&&await page.locator(selector+' [data-turn="1"]').getAttribute('aria-disabled')==='false';k++){await page.locator(selector+' [data-turn="1"]').click();await settled(page);}
    const end=await turnOf(page,selector),right=page.locator(selector+' [data-turn="1"]');assert.equal(await right.getAttribute('aria-label'),'右边到头了');await right.focus();await page.keyboard.press('Enter');await page.waitForTimeout(120);assert.notEqual(await page.locator(selector+' :is(.resource-arc,.sky-arc)').evaluate(node=>getComputedStyle(node).transform),await page.evaluate(value=>new DOMMatrix(value).toString(),end),'it gives');assert.equal(await right.locator('b').innerText(),'到头了');await settled(page);assert.equal(await turnOf(page,selector),end);await refresh();assert.equal(await turnOf(page,selector),end,'a refresh at the far end does not turn it back');
    // Pressed in full glide it only stops, whatever name was under the finger; with next to nothing left to go a press chooses.
    const clock=await page.context().newCDPSession(page),pick=async()=>{
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));const [id]=(await seenNow(page,selector)).slice(-2),box=await view.locator(`[data-resource-jump="${id}"],[data-gauge="${id}"]`).boundingBox(),at=[box.x+box.width/2,box.y+box.height*.6];
      assert.equal(await page.evaluate(([x,y])=>{const {resourceJump,gauge}=document.elementFromPoint(x,y).closest('button').dataset;return resourceJump||gauge;},at),id);await page.mouse.click(...at);return id;
    };
    await clock.send('Animation.enable');await clock.send('Animation.setPlaybackRate',{playbackRate:0});await page.locator(selector+' [data-turn="-1"]').click();await pick();await clock.send('Animation.setPlaybackRate',{playbackRate:1});await settled(page);assert.deepEqual(await chosen(),before,'a press in full glide only stops it');
    while(await right.getAttribute('aria-disabled')==='false'){await right.click();await settled(page);}
    await clock.send('Animation.setPlaybackRate',{playbackRate:0});await page.locator(selector+' [data-turn="-1"]').click();await view.evaluate(node=>{for(const motion of node.getAnimations({subtree:true}))if(!(motion instanceof CSSTransition)){const {duration}=motion.effect.getTiming();motion.currentTime=duration*.97;}});
    const picked=await pick();await clock.send('Animation.setPlaybackRate',{playbackRate:1});await settled(page);assert.deepEqual(await chosen(),[picked],'a press at the very end of a glide chooses');await page.evaluate(()=>scrollTo(0,0));await clock.detach();
    // The keyboard reaches every server, and what has the focus is in sight.
    const names=view.locator('[data-resource-jump],.dr-gauge');await names.last().focus();await page.keyboard.press('Home');assert.equal(await names.first().evaluate(node=>node===document.activeElement),true);await settled(page);assert.ok((await seenNow(page,selector)).includes(machines[0].id));
    for(const [index,{id}] of machines.slice(1).entries()){
      await page.keyboard.press('ArrowRight');assert.equal(await page.evaluate(()=>document.activeElement.dataset.resourceJump||document.activeElement.dataset.gauge),id);
      if(index%3===1||id===last){await settled(page);assert.ok((await seenNow(page,selector)).includes(id),id+' has the focus and is in sight');}
    }
    assert.equal(await page.evaluate(()=>scrollX),0);await page.keyboard.press('Enter');await settled(page);assert.deepEqual(await chosen(),[last]);
    await page.locator(selector+' [data-turn="-1"]').click();await settled(page);assert.match(await view.locator('[role=status]').innerText(),/^第 \d+ 到 \d+ 台，共 12 台$/);
    // Turned away from what was chosen: the arrow says where it is, and choosing it again brings it back.
    for(let k=0;k<12&&await page.locator(selector+' [data-turn="-1"]').getAttribute('aria-disabled')==='false';k++){await page.locator(selector+' [data-turn="-1"]').click();await settled(page);}
    assert.match(await right.getAttribute('aria-label'),/当前选中的也在那边/);await refresh();assert.equal((await seenNow(page,selector)).includes(last),false,'a refresh does not turn it back either');
    if(name==='compute'){
      await page.locator(`[data-resource-select="${machines[7].id}"]`).click();await settled(page);assert.ok((await seenNow(page,selector)).includes(machines[7].id),'chosen in the list, it comes round');
      await page.evaluate(detail=>document.dispatchEvent(new CustomEvent('gpuq-open-resource',{detail})),{userId,machine:last});await settled(page);assert.ok((await seenNow(page,selector)).includes(last),'opened from elsewhere, it comes round');
      const flown=await page.evaluate(async machine=>{const detail={machine,gpus:[0],from:{x:20,y:20}};document.dispatchEvent(new CustomEvent('sg-job-sent',{detail}));await detail.flight;return true;},machines[0].id);assert.ok(flown&&(await seenNow(page,selector)).includes(machines[0].id),'a task that is sent finds its server');
    }else{await page.locator('[name=dataset-machine]').evaluate((node,value)=>{node.value=value;node.dispatchEvent(new Event('change',{bubbles:true}));},machines[7].id);await settled(page);assert.ok((await seenNow(page,selector)).includes(machines[7].id),'chosen elsewhere, it comes round');}
  }
  // On a phone a name comes in with its own stretch, not after it: at every frame of the glide it is as clear as it is far in.
  if(width<760)for(const name of ['compute','data']){
    const selector=await show(name),view=page.locator(selector),box=await view.boundingBox(),y=box.y+box.height*.55;await view.locator('[data-resource-jump],.dr-gauge').first().focus();await page.keyboard.press('Home');await settled(page);
    // Looked at when a frame is done: how far its stretch is from the edge, along the limb, in halves of its width, and how clear its name is.
    await view.evaluate(node=>{
      const frames=window.frames_=[],arc=node.querySelector('.resource-arc,.sky-arc'),angle=style=>{const {a,b}=new DOMMatrix(style.transform);return Math.atan2(b,a);},names=[...node.querySelectorAll('[data-resource-jump],.dr-gauge')];
      const sample=()=>{const radius=parseFloat(getComputedStyle(arc).transformOrigin.split(' ')[1]),turn=angle(getComputedStyle(arc)),edge=Math.asin(node.clientWidth/2/radius);for(const [index,place] of [...node.querySelectorAll('.sky-place')].entries()){const name=names[index],far=(edge-Math.abs(turn+angle(place.style)))*radius*2/parseFloat(name.style.getPropertyValue('--g'));if(far>.2)frames.push([place.dataset.key,Math.min(1,far),Number(getComputedStyle(name).opacity)]);}};
      const look=()=>{if(window.frames_!==frames)return;setTimeout(sample);requestAnimationFrame(look);};requestAnimationFrame(look);
    });
    await page.mouse.move(box.x+box.width*.8,y);await page.mouse.down();await page.mouse.move(box.x+box.width*.3,y,{steps:8});await page.mouse.up();await settled(page);
    const frames=await page.evaluate(()=>{const all=window.frames_;window.frames_=null;return all;}),partly=frames.filter(([,far])=>far<.9);assert.ok(frames.length>30&&partly.length,'the glide was seen');assert.deepEqual(frames.filter(([,far,clear])=>clear<far-.1).slice(0,3),[],name+' a name comes in with its stretch');
  }
  // A narrower window has room for fewer: the chosen one is among them.
  if(width>=760){
    const selector=await show('compute');await page.locator(selector+' [data-resource-jump]').nth(6).click();await settled(page);await page.evaluate(()=>scrollTo(0,0));
    await page.setViewportSize({width:800,height:900});await page.waitForFunction(()=>document.querySelector('.resource-horizon').clientWidth<800);await settled(page);assert.ok((await seenNow(page,selector)).includes(machines[6].id),'the chosen one stays in sight when the window gets narrower');await page.setViewportSize({width,height:900});await settled(page);
  }
  // Room for all of them again, and it is as if it had never been turned; and back.
  const selector=await show('compute');await page.setViewportSize({width:2560,height:900});await page.waitForFunction(()=>!document.querySelector('.resource-horizon.turns'));await settled(page);
  assert.deepEqual(await page.locator('.resource-horizon :is(.sky-place,.resource-switch button,.resource-arc)').evaluateAll(nodes=>nodes.filter(node=>node.style.transform||node.style.opacity||node.style.visibility||node.style.pointerEvents).length),0);assert.equal(await page.locator('.resource-horizon :is(.sky-turns,.sky-ground)').count(),0);assert.equal((await seenNow(page,selector)).length,12);
  await page.setViewportSize({width,height:900});await page.locator('.resource-horizon.turns .sky-turn').first().waitFor();await close();
}
async function byTouch(){
  const {page,show,close}=await visit(390,12,{motion:'no-preference',touch:true}),session=await page.context().newCDPSession(page);
  for(const name of ['compute','data']){
    const selector=await show(name),box=await page.locator(selector).boundingBox(),x=box.x+box.width*.5,y=box.y+box.height*.6,start=await turnOf(page,selector);
    const swipe=async(dx,dy)=>{await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});for(let k=1;k<=8;k++){await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+dx*k/8,y:y+dy*k/8}]});await page.waitForTimeout(16);}await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(80);await settled(page);};
    await swipe(4,-160);assert.ok(await page.evaluate(()=>scrollY)>80,name+' up and down still scrolls the page');assert.equal(await turnOf(page,selector),start,'and turns nothing');
    // The page glides on for a while after a swipe; only then is it taken back to the top.
    await page.evaluate(async()=>{for(let was=-1;was!==scrollY;){was=scrollY;await new Promise(resolve=>setTimeout(resolve,120));}scrollTo(0,0);});await page.waitForTimeout(50);await swipe(-160,6);assert.notEqual(await turnOf(page,selector),start,name+' sideways turns');assert.equal(await page.evaluate(()=>scrollY),0,'and scrolls nothing');
  }
  await close();
}
async function still(){
  const {page,show,close}=await visit(1024,12);
  for(const name of ['compute','data','transfers','admin']){const selector=await show(name),start=await turnOf(page,selector);await page.locator(selector+' [data-turn="1"]').click();assert.notEqual(await turnOf(page,selector),start);assert.equal(await page.locator(selector).evaluate(node=>node.getAnimations({subtree:true}).filter(motion=>motion.playState==='running').length),0,name+' changes place at once');}
  await close();
}
try{
  const wanted=process.argv[2],jobs={...Object.fromEntries(WIDTHS.map(width=>[String(width),()=>measures(width)])),hand1440:()=>byHand(1440),hand390:()=>byHand(390),touch:byTouch,still};
  await Promise.all(Object.entries(jobs).filter(([name])=>!wanted||wanted.split(',').includes(name)).map(async([name,job])=>{try{await job();}catch(error){problems.push(name+' '+(error.stack||error).toString().split('\n').filter(line=>!line.includes('node_modules')&&!line.includes('node:internal')).slice(0,9).join('\n'));}}));
  assert.deepEqual(problems.sort(),[]);console.log('turning horizon PASS');
}finally{await browser.close();}
