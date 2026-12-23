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
  // With less motion asked for, the change is simply there.
  const still=await open({reducedMotion:'reduce'});
  assert.deepEqual(await still.evaluate(async()=>{draw(['c','a','x']);await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);return [document.getAnimations({subtree:true}).length,document.querySelectorAll('.ghosts').length,['c','a','x'].map(top_)];}),[0,0,[0,40,80]]);
  assert.deepEqual(still.problems,[]);
  console.log('flow PASS');
}finally{await browser.close();}
