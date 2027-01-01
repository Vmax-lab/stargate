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
      return route.fulfill({contentType:extname(url.pathname)==='.js'?'text/javascript':'text/css',body:await readFile(resolve(root,'.'+url.pathname))});
    });
    const cover=page.locator('#startup-wordmark'),since=()=>page.evaluate(()=>performance.now());
    await page.goto(origin);await page.waitForFunction(()=>typeof window.start==='function');
    assert.equal(await cover.isVisible(),true,'the opening is up from the first paint, before the app runs');
    if(scenario==='reduce'){
      assert.equal(await page.locator('.lift-word').evaluate(node=>getComputedStyle(node).opacity),'1','reduced motion holds the finished wordmark');
      assert.deepEqual(await cover.evaluate(node=>node.getAnimations({subtree:true}).map(animation=>animation.animationName).filter(name=>!/^startup-(fallback|wait)$/.test(name))),[],'no sunrise under reduced motion');
      await page.evaluate(()=>window.start());await cover.waitFor({state:'hidden',timeout:2000});
    }else{
      assert.deepEqual([await page.locator('.lift-limb').count(),await page.locator('.lift-beam').count()],[1,1],'light runs along the horizon and a beam goes up from it');
      const lambda=await page.locator('.auth-lambda').evaluate(node=>{const timing=node.getAnimations()[0].effect.getTiming();return {duration:timing.duration,delay:timing.delay,easing:getComputedStyle(node).animationTimingFunction};});
      assert.deepEqual(lambda,{duration:600,delay:800,easing:'cubic-bezier(0.2, 0.8, 0.2, 1)'});
      assert.equal(await cover.evaluate(node=>node.getAnimations().find(animation=>animation.animationName==='startup-fallback').effect.getTiming().delay),15000,'steps aside after 15 s even if the app never runs');
      assert.deepEqual(await cover.evaluate(node=>[...new Set(node.getAnimations({subtree:true}).filter(animation=>/^(lift-|auth-lambda)/.test(animation.animationName)).flatMap(animation=>animation.effect.getKeyframes().flatMap(Object.keys)))].filter(key=>!['offset','computedOffset','easing','composite','transform','opacity'].includes(key))),[],'the sunrise moves only transform and opacity, so loading underneath never stalls it');
      if(scenario==='normal'){
        await page.evaluate(()=>window.start());await page.waitForTimeout(Math.max(0,1000-await since()));
        await page.screenshot({path:join(shots,'startup-1440.png')});
        assert.equal(await cover.isVisible(),true,'a ready app still waits for one full cycle');
        await cover.waitFor({state:'hidden',timeout:4000});assert.ok(await since()>=1400,'opened after the cycle');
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
    await page.route('**/*',async route=>{const url=new URL(route.request().url());return url.pathname==='/'?route.fulfill({contentType:'text/html',body:page_}):route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'}[extname(url.pathname)],body:await readFile(resolve(root,'.'+url.pathname))});});
    await page.goto(origin);await page.waitForFunction(()=>typeof window.fail==='function');const cover=page.locator('#startup-wordmark'),label=await cover.getAttribute('aria-label');
    for(const [error,words,way] of [[{status:500,message:'boom'},'平台暂时打不开。','click'],[{code:'OFFLINE',message:'x'},'连不上服务器，请检查网络。','online'],[{status:403,message:'这个账号已停用。'},'这个账号已停用。','Enter']]){
      await page.evaluate(error=>window.fail(error),error);assert.equal(await cover.locator('[role=alert]').innerText(),words);
      assert.equal(await cover.evaluate(node=>node.getAnimations().length),0,'it does not step aside by itself');assert.ok((await cover.locator('.startup-status b').boundingBox()).height>=44);
      if(way==='click')await cover.click();else if(way==='online')await page.evaluate(()=>dispatchEvent(new Event('online')));else await page.keyboard.press(way);
      await page.waitForFunction(()=>window.again);assert.equal(await page.locator('.startup-status').innerText(),'正在载入算力与任务');assert.equal(await cover.getAttribute('aria-label'),label);
    }
    await context.close();console.log('startup failed PASS');
  }
  // Come from the main site (#from-home): the horizon already stands, exactly where the main site's camera stopped, and the
  // cover hands its name and its arc over to the page's own only once they lie on each other.
  for(const [width,height] of [[1440,900],[390,844]]){
    const context=await browser.newContext({viewport:{width,height}}),page=await context.newPage();
    const own='<header id="app-topbar" class="topbar"><a class="brand"><span class="wordmark brand-wordmark"></span></a></header><div class="resource-summary"><div class="resource-horizon"><i class="resource-limb"></i></div></div>';
    await page.route('**/*',async route=>{const url=new URL(route.request().url());
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:page_.replace('<p>',own+'<p>')});
      if(url.pathname.endsWith('.css')&&url.pathname!=='/splash.css')await new Promise(done=>setTimeout(done,300));
      return route.fulfill({contentType:{'.js':'text/javascript','.css':'text/css','.woff2':'font/woff2'}[extname(url.pathname)],body:await readFile(resolve(root,'.'+url.pathname))});});
    // From the very first frame, while the page's own stylesheets are still on their way.
    await page.addInitScript(()=>{const frames=window.openingFrames=[],look=()=>{const arc=document.querySelector('.lift-limb');if(arc&&typeof window.start!=='function')frames.push(arc.getAnimations().length);if(typeof window.start!=='function')requestAnimationFrame(look);};requestAnimationFrame(look);});
    await page.goto(origin+'/#from-home');await page.waitForFunction(()=>typeof window.start==='function');
    const seen=await page.evaluate(()=>new Promise(done=>{
      const cover=document.querySelector('#startup-wordmark'),arc=cover.querySelector('.lift-limb'),limb=document.querySelector('.resource-limb'),name=document.querySelector('.brand-wordmark'),out=[];
      const first={arc:arc.getAnimations().length,night:getComputedStyle(cover.querySelector('.lift-dusk')).display,top:arc.getBoundingClientRect().top+120-innerHeight/2};
      const shown=node=>Number(getComputedStyle(node).opacity),look=()=>{if(cover.hidden)return done({first,out,limb:shown(limb),name:shown(name)});
        if(cover.classList.contains('leaving')){const box=arc.getBoundingClientRect(),scale=box.width/arc.offsetWidth;out.push({gap:Math.abs(box.top+120*scale-(limb.getBoundingClientRect().top+200)),arc:shown(arc),limb:shown(limb),name:shown(name)});}requestAnimationFrame(look);};
      window.start();look();}));
    const early=await page.evaluate(()=>window.openingFrames);assert.ok(early.length>5&&early.every(moving=>moving===0),'the horizon already stands while the page is still loading');
    assert.equal(seen.first.arc,0,'the horizon stands still from the first frame');assert.equal(seen.first.night,'none');assert.ok(Math.abs(seen.first.top-144)<1,'144px under the middle, as the main site leaves it');
    assert.ok(seen.out.length>5);assert.deepEqual(seen.out.filter(at=>at.gap>1&&at.arc>.02&&at.limb>.02),[],width+' never two horizons at once');
    assert.ok(seen.out.every(at=>at.name===0),'the name in the bar waits for the one that flies in');assert.deepEqual([seen.limb,seen.name],[1,1]);
    await context.close();console.log('startup from home '+width+' PASS');
  }
}finally{await browser.close();if(!process.env.UI_SCREENSHOTS)await rm(temporary,{recursive:true,force:true});}
