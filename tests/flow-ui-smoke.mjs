// What moves when a page changes shape (dist/flow-ui.js with dist/patch-ui.js): rows that stay slide from where they were,
// a second change carries on from there, words never cross, the keyboard stays put, and less motion means none at all.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../dist'),origin='https://flow.test';
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
async function open(options={}){
  const page=await browser.newPage({viewport:{width:900,height:700},...options});page.problems=[];page.on('pageerror',error=>page.problems.push(error.message));
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><style>body{margin:0}#list>button{display:block;height:40px}.fold{display:flow-root}.fold p{margin:0;height:120px}</style><main id="main-content"><div id="list"></div><p id="below">下面</p></main>'});
    return route.fulfill({contentType:'text/javascript',body:await readFile(resolve(root,'.'+url.pathname))});
  });
  await page.goto(origin);
  await page.evaluate(async()=>{
    const [{patch},{installFlow}]=await Promise.all([import('/patch-ui.js'),import('/flow-ui.js')]);installFlow();
    const list=document.querySelector('#list'),frame=()=>new Promise(requestAnimationFrame);
    window.draw=ids=>patch(list,ids.map(id=>id==='fold'?'<div class="fold" data-key="fold" data-fold="fold"><p>内容</p></div>':`<button data-key="${id}">${id}</button>`).join(''));
    // Movements are held and set by hand, so what is checked does not depend on how fast this machine is.
    window.hold=async ms=>{for(let i=0;i<2;i++)await frame();for(const motion of document.getAnimations({subtree:true})){motion.pause();motion.currentTime=ms;}};
    window.finish=()=>{for(const motion of document.getAnimations({subtree:true}))motion.finish();};
    window.top_=id=>Math.round(document.querySelector(`[data-key="${id}"]`).getBoundingClientRect().top);
    window.seen=id=>+getComputedStyle(document.querySelector(`[data-key="${id}"]`)).opacity;
  });
  await page.evaluate(async()=>{draw(['a','b','c','d']);await hold(0);finish();});await page.waitForTimeout(50);
  return page;
}
try{
  const page=await open();
  // A row leaves: the ones below start from where they were and close up; the one that left is only a picture now.
  assert.deepEqual(await page.evaluate(async()=>{draw(['a','c','d']);await hold(0);return {c:top_('c'),d:top_('d'),pictures:document.querySelectorAll('.ghosts').length,reachable:document.querySelectorAll('.ghosts [data-key],.ghosts [id]').length};}),{c:80,d:120,pictures:1,reachable:0});
  // A second change halfway carries on from the place it has reached.
  const [before,after]=await page.evaluate(async()=>{await hold(300);const at=top_('d');draw(['a','c','d','e']);await hold(0);return [at,top_('d')];});
  assert.ok(before>80&&before<120,'on its way: '+before);assert.ok(Math.abs(before-after)<=1,'no jump: '+before+' → '+after);
  await page.evaluate(()=>finish());await page.waitForTimeout(80);
  assert.deepEqual(await page.evaluate(()=>[['a','c','d','e'].map(top_),document.querySelectorAll('.ghosts').length]),[[0,40,80,120],0],'everything ends in its place and no picture stays');
  // A new row waits until the ones that make room for it have left its place.
  assert.deepEqual(await page.evaluate(async()=>{draw(['a','new','c','d','e']);await hold(60);return {row:seen('new'),c:top_('c')<80};}),{row:0,c:true});
  await page.evaluate(()=>finish());
  // A section is drawn out from under its row and folded away again; what is below ends where it began.
  assert.deepEqual(await page.evaluate(async()=>{
    const below=()=>Math.round(document.querySelector('#below').getBoundingClientRect().top),start=below(),out=[];
    draw(['a','fold','new','c','d','e']);await hold(0);out.push(below()-start);finish();await hold(0);out.push(below()-start);
    draw(['a','new','c','d','e']);await hold(0);out.push(below()-start);finish();await hold(0);out.push(below()-start);return out;
  }),[0,120,120,0]);
  // The focused row keeps the keyboard while everything around it is redrawn and moves.
  assert.equal(await page.evaluate(async()=>{const row=document.querySelector('[data-key=d]');row.focus();draw(['d','a','c']);await hold(100);return document.activeElement===row&&row.isConnected;}),true);
  // Nothing but translate and opacity moves.
  assert.deepEqual(await page.evaluate(()=>[...new Set(document.getAnimations({subtree:true}).flatMap(motion=>motion.effect.getKeyframes().flatMap(frame=>Object.keys(frame))))].filter(key=>!['offset','computedOffset','easing','composite','translate','opacity'].includes(key))),[]);
  assert.deepEqual(page.problems,[]);
  // Further down the page, the row being read stays where it is while rows come and go above it, and nothing in view slides.
  const down=await open();
  assert.deepEqual(await down.evaluate(async()=>{
    const rows=Array.from({length:60},(_,index)=>'r'+index),out=[],note=async()=>{await hold(0);const start=top_('r20');finish();await hold(0);out.push([start,top_('r20')]);};
    draw(rows);await hold(0);finish();scrollTo({top:800,behavior:'instant'});await hold(0);
    draw(['new','newer',...rows]);await note();draw(rows.filter(id=>!['r2','r3','r4'].includes(id)));await note();
    // The same while the page is still on the move.
    draw([...rows.slice(0,22),'mid',...rows.slice(22)]);await hold(120);draw(['up',...rows.slice(0,22),'mid',...rows.slice(22)]);await note();
    // Scrolling to a row that is still on its way ends where the row ends.
    const place=scrollY,{bring}=await import('/flow-ui.js');draw(['tall','up',...rows]);await hold(0);bring(document.querySelector('[data-key=r30]'),{block:'start'});finish();await hold(0);
    return [out,place,top_('r30')];
  }),[[[0,0],[0,0],[0,0]],840,0]);
  assert.deepEqual(down.problems,[]);
  // Someone scrolls after a change has been noted and before it is played: that is not a movement, everything stands where
  // it was scrolled to. Where the page scrolls by itself, or a list that got shorter comes down, the rows slide there.
  const hand=await open();
  assert.deepEqual(await hand.evaluate(async()=>{
    const {patch}=await import('/patch-ui.js'),{onPurpose=(_,run)=>run()}=await import('/flow-ui.js'),rows=Array.from({length:60},(_,index)=>'r'+index),out={};
    const style=document.createElement('style');style.textContent='#bar{position:sticky;top:0;height:30px}#box{height:200px;overflow:auto}#box>p{margin:0;height:40px}#tabs{display:flex;width:300px;overflow:auto}#tabs>b{flex:0 0 100px}';document.head.append(style);
    const bar=document.createElement('div'),box=document.createElement('div'),tabs=document.createElement('div');bar.id='bar';box.id='box';tabs.id='tabs';list.before(bar,box,tabs);
    const says=ids=>patch(box,ids.map(id=>`<p data-key="${id}">${id}</p>`).join('')),lines=Array.from({length:30},(_,index)=>'m'+index),row=id=>document.querySelector(`[data-key="${id}"]`);
    const settle=async()=>{await hold(0);finish();await hold(0);};
    patch(tabs,Array.from({length:12},(_,index)=>`<b data-key="t${index}">${index}</b>`).join(''));says(lines);draw(rows);await settle();
    // How far off its place each of these starts out.
    const off=async(...parts)=>{const at=()=>parts.map(part=>{const box=part.getBoundingClientRect();return [box.left,box.top];});await hold(0);const start=at();finish();await hold(0);const end=at();return start.map(([x,y],index)=>Math.round(Math.abs(x-end[index][0])+Math.abs(y-end[index][1])));};
    const page=top=>scrollTo({top,behavior:'instant'});
    draw(rows);page(600);out.pageDown=await off(row('r12'),row('r20'),bar);
    draw(rows);page(1400);out.pageFurther=await off(row('r30'),row('r36'),bar);
    draw(['new',...rows]);page(300);out.pageUpWhileItGrows=await off(row('r8'),bar);
    draw(rows);await settle();page(0);await settle();
    says(lines);box.scrollTop=700;out.listDown=await off(row('m18'),row('m20'));
    says(lines);box.scrollTop=0;out.listUp=await off(row('m0'),row('m3'));
    says(lines);box.scrollTop=300;page(120);out.both=await off(row('m9'),row('r2'),bar);page(0);await settle();
    says(lines);tabs.scrollLeft=500;out.sideways=await off(row('t6'));
    // While something is still on its way.
    draw(['wait',...rows]);await hold(100);says(lines);box.scrollTop=900;out.underWay=await off(row('m24'));draw(rows);await settle();
    // The page goes to the newest line by itself: the lines slide up. Unless someone scrolls away at that moment.
    box.scrollTop=box.scrollHeight;await settle();
    says([...lines,'m30']);onPurpose(box,()=>{box.scrollTop=box.scrollHeight;});out.newest=await off(row('m29'),row('m27'));
    says([...lines,'m30','m31']);onPurpose(box,()=>{box.scrollTop=box.scrollHeight;});box.scrollTop=0;out.away=await off(row('m1'),row('m2'));
    box.scrollTop=box.scrollHeight;await settle();
    says([...lines,'m30']);out.shorter=await off(row('m29'));
    return out;
  }),{pageDown:[0,0,0],pageFurther:[0,0,0],pageUpWhileItGrows:[0,0],listDown:[0,0],listUp:[0,0],both:[0,0,0],sideways:[0],underWay:[0],newest:[40,40],away:[0,0],shorter:[40]});
  assert.deepEqual(hand.problems,[]);
  // With less motion asked for, the change is simply there.
  const still=await open({reducedMotion:'reduce'});
  assert.deepEqual(await still.evaluate(async()=>{draw(['c','a','x']);await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);return [document.getAnimations({subtree:true}).length,document.querySelectorAll('.ghosts').length,['c','a','x'].map(top_)];}),[0,0,[0,40,80]]);
  assert.deepEqual(still.problems,[]);
  console.log('flow PASS');
}finally{await browser.close();}
