import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
const root=resolve(import.meta.dirname,'../dist'),origin='https://startup-offline.test',temporary=await mkdtemp(join(tmpdir(),'stargate-startup-'));
const shots=process.env.UI_SCREENSHOTS||temporary;await mkdir(shots,{recursive:true});
// The cover exactly as the platform page ships it; window.start stands in for the app finishing its first render.
const index=await readFile(resolve(root,'index.html'),'utf8'),cover=index.match(/<button id="startup-wordmark"[\s\S]*?<\/button>/)[0];
// With every platform stylesheet behind it, as shipped, so app rules that would hide or restyle the opening show up here.
const sheets=[...index.matchAll(/<link rel="stylesheet" href="\.\/([^"]+\.css)" \/>/g)].map(match=>match[1]).filter(name=>name!=='splash.css');
const chinese=index.match(/<link rel="stylesheet" href="\.\/fonts-sc\.css"[^>]*>/)[0].replace('./','/');
const page_=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script src="/opening.js"></script><link rel="stylesheet" href="/splash.css"><body class="sb root">${cover}${sheets.map(name=>'<link rel="stylesheet" href="/'+name+'">').join('')}${chinese}<p>算力与任务</p><script type="module">import {installWordmark,startupFailed} from '/startup-ui.js';window.fail=error=>{window.again=false;void startupFailed(error).then(()=>{window.again=true;});};window.start=installWordmark;</script>`;
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
try{
  // hung-fonts: every Chinese font shard request hangs; the cover still opens on time and the page answers clicks.
  for(const scenario of ['normal','slow','skip','reduce','hung-fonts']){
    const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:scenario==='reduce'?'reduce':'no-preference'}),page=await context.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const shards=[];
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());assert.equal(url.origin,origin);
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:page_});
      if(url.pathname.startsWith('/vendor/fonts/noto-sans-sc/')){shards.push(url.pathname);if(scenario==='hung-fonts')return;}
      if(url.pathname.endsWith('.woff2'))return route.fulfill({contentType:'font/woff2',body:await readFile(resolve(root,'.'+url.pathname))});
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.webp':'image/webp','.avif':'image/avif'}[extname(url.pathname)],body:await readFile(resolve(root,'.'+url.pathname))});
    });
    const cover=page.locator('#startup-wordmark'),since=()=>page.evaluate(()=>performance.now());
    await page.goto(origin);await page.waitForFunction(()=>typeof window.start==='function');
    assert.equal(await cover.isVisible(),true,'the opening is up from the first paint, before the app runs');
    if(scenario==='reduce'){
      assert.equal(await page.locator('.lift-word').evaluate(node=>getComputedStyle(node).opacity),'1','reduced motion holds the finished wordmark');
      assert.deepEqual(await cover.evaluate(node=>node.getAnimations({subtree:true}).map(animation=>animation.animationName).filter(name=>!/^startup-(fallback|wait)$/.test(name))),[],'nothing moves under reduced motion');
      await page.evaluate(()=>window.start());await cover.waitFor({state:'hidden',timeout:2000});
    }else{
      assert.equal(await page.locator('.lift-photo img').evaluate(node=>node.getAttribute('src')),'/sky/limb.webp','the photograph the compute page stands under');
      const lambda=await page.locator('.auth-lambda').evaluate(node=>{const timing=node.getAnimations()[0].effect.getTiming();return {duration:timing.duration,delay:timing.delay,easing:getComputedStyle(node).animationTimingFunction};});
      assert.deepEqual(lambda,{duration:380,delay:340,easing:'cubic-bezier(0.2, 0.8, 0.2, 1)'});
      assert.equal(await cover.evaluate(node=>node.getAnimations().find(animation=>animation.animationName==='startup-fallback').effect.getTiming().delay),15000,'steps aside after 15 s even if the app never runs');
      assert.deepEqual(await cover.evaluate(node=>[...new Set(node.getAnimations({subtree:true}).filter(animation=>/^(lift-|auth-lambda)/.test(animation.animationName)).flatMap(animation=>animation.effect.getKeyframes().flatMap(Object.keys)))].filter(key=>!['offset','computedOffset','easing','composite','transform','opacity'].includes(key))),[],'the opening moves only transform and opacity, so loading underneath never stalls it');
      const cycle=await cover.evaluate(node=>Math.max(...node.getAnimations({subtree:true}).filter(animation=>/^(lift-|auth-lambda)/.test(animation.animationName)).map(animation=>animation.effect.getComputedTiming().endTime)));assert.ok(cycle+460<=1200,'1.2 s in all when nothing holds it up, not '+(cycle+460));
      if(scenario==='normal'){
        await page.evaluate(()=>window.start());await page.waitForTimeout(Math.max(0,500-await since()));
        await page.screenshot({path:join(shots,'startup-1440.png')});
        assert.equal(await cover.isVisible(),true,'a ready app still waits for one full cycle');
        await cover.waitFor({state:'hidden',timeout:4000});assert.ok(await since()>=cycle,'opened after the cycle');
      }else if(scenario==='slow'){
        await page.waitForTimeout(Math.max(0,3200-await since()));
        assert.equal(await cover.isVisible(),true);assert.equal(await page.locator('.startup-status').evaluate(node=>getComputedStyle(node).opacity),'1','still loading shows the scan line and status');
        await page.screenshot({path:join(shots,'startup-waiting-1440.png')});
        await page.evaluate(()=>window.start());await cover.waitFor({state:'hidden',timeout:1500});
      }else if(scenario==='hung-fonts'){
        await page.evaluate(()=>window.start());await cover.waitFor({state:'hidden',timeout:4000});assert.ok(await since()<4000,'opened after one cycle, not the 15 s cap');
        assert.ok(shards.length>0,'the page asked for a Chinese shard, which never arrived');
        assert.equal(await page.evaluate(()=>document.elementFromPoint(innerWidth/2,innerHeight/2)?.closest('#startup-wordmark')??null),null,'nothing covers the page');
        assert.equal(await page.evaluate(()=>document.fonts.status),'loading','the shard is still pending');
      }else{
        await page.evaluate(()=>window.start());await cover.click();await cover.waitFor({state:'hidden',timeout:1000});
      }
    }
    await page.reload();await page.waitForFunction(()=>typeof window.start==='function');assert.equal(await cover.isVisible(),true,'every page load opens with it');
    assert.deepEqual(errors,[]);await context.close();console.log('startup '+scenario+' PASS');
  }
  // The first reading fails: the cover stays past its 15 s, says what happened, and a press or the network coming back tries again.
  {
    const context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
    await page.route('**/*',async route=>{const url=new URL(route.request().url());return url.pathname==='/'?route.fulfill({contentType:'text/html',body:page_}):route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.webp':'image/webp','.avif':'image/avif'}[extname(url.pathname)],body:await readFile(resolve(root,'.'+url.pathname))});});
    await page.goto(origin);await page.waitForFunction(()=>typeof window.fail==='function');const cover=page.locator('#startup-wordmark'),label=await cover.getAttribute('aria-label');
    for(const [error,words,way] of [[{status:500,message:'boom'},'平台暂时打不开。','click'],[{code:'OFFLINE',message:'x'},'连不上服务器，请检查网络。','online'],[{status:403,message:'这个账号已停用。'},'这个账号已停用。','Enter']]){
      await page.evaluate(error=>window.fail(error),error);assert.equal(await cover.locator('[role=alert]').innerText(),words);
      assert.equal(await cover.evaluate(node=>node.getAnimations().length),0,'it does not step aside by itself');assert.ok((await cover.locator('.startup-status b').boundingBox()).height>=44);
      if(way==='click')await cover.click();else if(way==='online')await page.evaluate(()=>dispatchEvent(new Event('online')));else await page.keyboard.press(way);
      await page.waitForFunction(()=>window.again);assert.equal(await page.locator('.startup-status').innerText(),'正在载入算力与任务');assert.equal(await cover.getAttribute('aria-label'),label);
    }
    await context.close();console.log('startup failed PASS');
  }
  // Come from the main site (#from-home): the photograph already stands, as the main site's last frame left it, and the cover
  // hands its name and its photograph over to the page's own only once they lie on each other.
  for(const [width,height] of [[1440,900],[390,844]]){
    const context=await browser.newContext({viewport:{width,height}}),page=await context.newPage();
    const own='<header id="app-topbar" class="topbar"><a class="brand"><span class="wordmark brand-wordmark"></span></a></header><main id="main-content"><div class="hero"><picture class="hero-limb"><img src="/sky/limb.webp" alt=""></picture></div></main>';
    await page.route('**/*',async route=>{const url=new URL(route.request().url());
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:page_.replace('<p>',own+'<p>')});
      if(url.pathname.endsWith('.css')&&url.pathname!=='/splash.css')await new Promise(done=>setTimeout(done,300));
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.webp':'image/webp','.avif':'image/avif'}[extname(url.pathname)],body:await readFile(resolve(root,'.'+url.pathname))});});
    // From the very first frame, while the page's own stylesheets are still on their way.
    await page.addInitScript(()=>{const frames=window.openingFrames=[],look=()=>{const arc=document.querySelector('.lift-photo');if(arc&&typeof window.start!=='function')frames.push(arc.getAnimations().length);if(typeof window.start!=='function')requestAnimationFrame(look);};requestAnimationFrame(look);});
    await page.goto(origin+'/#from-home');await page.waitForFunction(()=>typeof window.start==='function');
    const seen=await page.evaluate(()=>new Promise(done=>{
      const cover=document.querySelector('#startup-wordmark'),arc=cover.querySelector('.lift-photo'),limb=document.querySelector('.hero-limb'),name=document.querySelector('.brand-wordmark'),out=[];
      const first={arc:arc.getAnimations().length,fills:['left','top','right','bottom'].map(side=>Math.round(arc.getBoundingClientRect()[side])).join()};
      const shown=node=>Number(getComputedStyle(node).opacity),look=()=>{if(cover.hidden)return done({first,out,limb:shown(limb),name:shown(name)});
        if(cover.classList.contains('leaving')){const box=arc.getBoundingClientRect(),own=limb.getBoundingClientRect();out.push({gap:Math.abs(box.top-own.top),size:Math.abs(box.width-own.width)+Math.abs(box.height-own.height),arc:shown(arc),limb:shown(limb),name:shown(name)});}requestAnimationFrame(look);};
      window.start();look();}));
    const early=await page.evaluate(()=>window.openingFrames);assert.ok(early.length>5&&early.every(moving=>moving===0),'the photograph already stands while the page is still loading');
    assert.equal(seen.first.arc,0,'the photograph stands still from the first frame');assert.equal(seen.first.fills,[0,0,width,height].join(),'it fills the window, as the main site leaves it');
    assert.ok(seen.out.length>5);assert.ok(seen.out.every(at=>at.size<1),width+' both photographs are one size');assert.ok(seen.out.at(-1).gap<8,width+' it has landed on the page\'s own, '+seen.out.at(-1).gap+' px off');
    assert.ok(seen.out.every(at=>at.name===0),'the name in the bar waits for the one that flies in');assert.deepEqual([seen.limb,seen.name],[1,1]);
    await context.close();console.log('startup from home '+width+' PASS');
  }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
