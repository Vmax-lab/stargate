// Shell v2: the top bar, phone tab bar, account menu, command palette, toast, sign-in-expired bar,
// sign-in page and signed-out page use the token scale — corners from the radius tokens (none over 3px; circles that stand for cards are round), no blur, and only transform
// and opacity ever move. Checked at 1440/390/320 with reduced motion on and off: nothing scrolls
// sideways, controls are at least 44px on phones (40px tall on desktop), the focus ring shows, and (V2-F2) nothing falls
// back to browser defaults. Real portal, no node contacted.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';

const dir=await mkdtemp(join(tmpdir(),'gpuq-shell-v2-ui-')),password='Shell-V2-Browser-2026!',errors=[];
const shots=process.env.UI_SCREENSHOTS||join(dir,'shots');await mkdir(shots,{recursive:true});
// What the eye can catch on a surface: corners over 8px (the largest ordinary corner), backdrop blur (also on ::before/::after and an open dialog's ::backdrop),
// and transitions on anything but transform/opacity. Under reduced motion nothing may move at all.
const issues=({roots,still})=>{
  // display and overlay only keep a closing window on show until its movement ends; they are not animated themselves.
  const moving=new Set(['transform','opacity','visibility','translate','scale','rotate','display','overlay','content-visibility']),out=[];
  const timed=s=>s.transitionProperty.split(',').map(p=>p.trim()).filter((p,i,all)=>(parseFloat(s.transitionDuration.split(',')[i%s.transitionDuration.split(',').length])||0)>0&&(still||!moving.has(p)));
  for(const root of roots)for(const el of [...document.querySelectorAll(root)].flatMap(node=>[node,...node.querySelectorAll('*')])){
    const s=getComputedStyle(el),r=el.getBoundingClientRect();if(!r.width||!r.height||s.visibility==='hidden')continue;
    const name=el.tagName.toLowerCase()+(el.id?'#'+el.id:'')+(el.className&&typeof el.className==='string'?'.'+el.className.trim().split(/\s+/).join('.'):'');
    const radius=Math.max(...[s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomRightRadius,s.borderBottomLeftRadius].map(v=>v.endsWith('%')?parseFloat(v)/100*Math.min(r.width,r.height):parseFloat(v)||0));
    // The avatar is round, and the panel of pictures behind it shares its own token (--r-panel) with the command panel.
    if(radius>3.01&&!el.matches('.engine,.engine i,.resource-swatch,.jr-dot,.plan b,.acct,.av,.account-popover,#mission-control'))out.push(name+' radius '+radius);
    if(el.matches('dialog[open]')&&getComputedStyle(el,'::backdrop').backdropFilter!=='none')out.push(name+' backdrop blur');
    for(const style of [s,getComputedStyle(el,'::before'),getComputedStyle(el,'::after')]){
      if(style!==s&&['none','normal'].includes(style.content))continue;
      if(style.backdropFilter&&style.backdropFilter!=='none')out.push(name+' blur');
      const bad=timed(style);if(bad.length)out.push(name+' transition '+bad.join('/'));
    }
  }
  if(still)for(const animation of document.getAnimations())out.push('animation '+(animation.animationName||animation.constructor.name));
  return out;
};
// Nothing falls back to browser defaults now that the old light layer is gone (V2-F2): the page is not white, buttons keep
// their height and never show the browser's raised border, an open modal dims what is behind it, and the helpers stay out of sight —
// screen-reader text, the skip link until it has focus, the empty toast once it has faded, anything marked hidden.
const unstyled=roots=>{
  const out=[],name=el=>el.tagName.toLowerCase()+(el.id?'#'+el.id:'')+(typeof el.className==='string'&&el.className.trim()?'.'+el.className.trim().split(/\s+/).join('.'):'');
  // The guide is a light document of its own (no .sb); the app page must keep its dark ground.
  const page=getComputedStyle(document.body).backgroundColor;if(document.body.matches('.sb')&&['rgb(255, 255, 255)','rgba(0, 0, 0, 0)'].includes(page))out.push('page background '+page);
  for(const button of roots.flatMap(root=>[...document.querySelectorAll(root)]).flatMap(node=>[node,...node.querySelectorAll('.button,.jr-btn')]).filter(node=>node.matches('.button,.jr-btn'))){
    const r=button.getBoundingClientRect(),s=getComputedStyle(button);if(!r.width||!r.height||s.visibility==='hidden')continue;
    if(r.height<32||['outset','inset'].includes(s.borderTopStyle))out.push(name(button)+' unstyled '+Math.round(r.height)+'px '+s.borderTopStyle);
  }
  for(const dialog of document.querySelectorAll('dialog:modal'))if(/^rgba\(.*, 0\)$|^transparent$/.test(getComputedStyle(dialog,'::backdrop').backgroundColor))out.push(name(dialog)+' no scrim');
  for(const helper of document.querySelectorAll('.sr-only')){const r=helper.getBoundingClientRect();if(r.width>1||r.height>1)out.push(name(helper)+' shows '+Math.round(r.width)+'×'+Math.round(r.height));}
  const skip=document.querySelector('.skip-link');if(skip&&document.activeElement!==skip&&skip.getBoundingClientRect().bottom>0)out.push('skip link shows');
  const toast=document.querySelector('#toast');if(toast&&!toast.classList.contains('visible')&&!toast.getAnimations().length&&getComputedStyle(toast).opacity!=='0')out.push('empty toast shows');
  for(const hidden of document.querySelectorAll('body [hidden]'))if(hidden.getClientRects().length)out.push(name(hidden)+' hidden but drawn');
  return out;
};
// Phones: every target 44×44. Desktop: the 40px control height (DESIGN-V2 §6).
const small=({root,phone})=>[...document.querySelectorAll(root)].flatMap(node=>[...node.querySelectorAll('button,a[href],summary,input,select')]).filter(node=>{
  const r=node.getBoundingClientRect(),s=getComputedStyle(node);return r.width&&r.height&&s.visibility!=='hidden'&&node.checkVisibility()&&!node.classList.contains('skip-link')&&(phone?r.width<43.99||r.height<43.99:r.height<39.99);
}).map(node=>(node.id||node.className||node.tagName)+' '+Math.round(node.getBoundingClientRect().width)+'×'+Math.round(node.getBoundingClientRect().height));
let server,service,browser;
try{
  const bootstrap=join(dir,'bootstrap');await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reservation=createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));const origin='http://127.0.0.1:'+port;
  ({server,service}=await createPortalServer({database:join(dir,'db'),bootstrap,origin,secure:false,bridge:async(machine,operation)=>operation==='datasets.list'?{datasets:[]}:operation==='projects.list'?{projects:[]}:{}}));
  clearInterval(service.executionTimer);await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  const admin=await service.login('admin',password);await service.invoke(admin.token,'users.create',{username:'alice',password,name:'成员甲'});
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  for(const motion of ['reduce','no-preference'])for(const width of [1440,390,320]){
    const still=motion==='reduce',label=`${width} motion=${motion}`;
    const context=await browser.newContext({viewport:{width,height:820},reducedMotion:motion}),page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
    const check=async(roots,what)=>{
      assert.deepEqual(await page.evaluate(issues,{roots,still}),[],`${what} ${label}`);
      assert.deepEqual(await page.evaluate(unstyled,roots),[],`${what} unstyled ${label}`);
      assert.deepEqual(await page.evaluate(small,{root:roots.join(','),phone:width<760}),[],`${what} targets ${label}`);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,`${what} overflow ${label}`);
    };
    // Entrances (palette rows rising, the toast) finish before the surface is measured.
    const settled=roots=>page.waitForFunction(roots=>document.getAnimations().every(a=>!a.effect?.target?.closest?.(roots)||a.effect.getComputedTiming().iterations===Infinity||a.playState!=='running'),roots);
    const ring=async()=>page.evaluate(()=>{const s=getComputedStyle(document.activeElement);return s.outlineStyle==='solid'&&parseFloat(s.outlineWidth)>=2&&s.outlineColor==='rgb(237, 238, 240)';});
    // Sign-in page: the app's tokens (black page, control borders that meet 3:1), square-ish controls. The name field has focus
    // on arrival, so its outline is ink (v3 field focus); the password field shows the resting --line-ctl outline.
    await page.goto(origin+'/');await page.locator('#login').waitFor();await page.evaluate(()=>document.fonts.ready);
    assert.deepEqual(await page.evaluate(()=>[getComputedStyle(document.body).backgroundColor,getComputedStyle(document.querySelector('[name=password]')).borderColor]),['rgb(0, 0, 0)','rgb(108, 110, 118)'],label);
    const user=page.locator('[name=username]'),passwordField=page.locator('[name=password]');
    await user.focus();
    const field=locator=>locator.evaluate(node=>{
      const s=getComputedStyle(node);return [s.borderRadius,s.backgroundColor,s.borderColor,s.outlineStyle,s.boxShadow];
    });
    const rest=['2px','rgb(17, 17, 20)','rgb(108, 110, 118)','none','none'];
    const focused=['2px',rest[1],'rgb(237, 238, 240)','solid','rgba(237, 238, 240, 0.18) 0px 0px 0px 3px'];
    assert.deepEqual(await field(passwordField),rest,label);
    assert.deepEqual(await field(user),focused,label);
    assert.ok(await ring(),'username focus '+label);
    await check(['main'],'sign-in');await page.keyboard.press('Tab');assert.ok(await ring(),'sign-in focus ring '+label);
    assert.deepEqual(await field(user),rest,label);
    assert.deepEqual(await field(passwordField),focused,label);
    assert.equal(await page.locator('#login button').first().evaluate(b=>getComputedStyle(b).borderRadius),'2px');
    if(motion==='reduce')await page.screenshot({path:join(shots,`login-${width}.png`)});
    await page.locator('[name=username]').fill('alice');await page.locator('[name=password]').fill(password);await page.locator('#login button:not([type=button])').click();
    await page.locator('[data-nav=resources][aria-current=page]').waitFor();await page.evaluate(()=>document.fonts.ready);
    // Top bar and (on phones) the tab bar; the first Tab stop is the skip link, then a ring on each control.
    await check(['#app-topbar','#room-nav','.skip-link'],'top bar');
    // The page scrolls under the top bar and (on phones) the tab bar, so they are solid: nothing shows through.
    const bars=width<760?['#app-topbar','#room-nav']:['#app-topbar'];
    assert.deepEqual(await page.evaluate(bars=>bars.map(id=>getComputedStyle(document.querySelector(id)).backgroundColor),bars),bars.map(()=>'rgb(0, 0, 0)'),'bars solid '+label);
    await page.reload();await page.locator('[data-nav=resources][aria-current=page]').waitFor();await page.locator('#startup-wordmark').waitFor({state:'hidden'}).catch(()=>{});
    await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement.className),'skip-link',label);assert.ok(await ring(),'skip link ring '+label);
    for(let i=0;i<20&&!(await page.evaluate(()=>document.activeElement.matches('[data-shell-action=control]')));i++)await page.keyboard.press('Tab');
    assert.ok(await ring(),'command trigger ring '+label);
    // The header note on 算力: at phone widths the ⓘ ends the 「未计入」 line and the sample time goes under it.
    if(width<760){
      const [excluded,info,sample]=await Promise.all(['[data-summary-excluded]','.hero-note .resource-info','[data-summary-sample]'].map(selector=>page.locator(selector).evaluate(node=>node.getBoundingClientRect().toJSON())));
      assert.ok(info.top<excluded.bottom&&info.bottom>excluded.top&&info.left>=excluded.right-1&&sample.top>=excluded.bottom-1,`ⓘ on the 未计入 line ${label} ${JSON.stringify({excluded,info,sample})}`);
    }
    // Account menu and command palette.
    await page.locator('#account-menu-toggle').click();await page.locator('#switch-account').waitFor();await settled('#account-menu');await check(['#account-menu'],'account menu');
    if(motion==='reduce')await page.screenshot({path:join(shots,`account-${width}.png`)});
    await page.keyboard.press('Escape');await page.evaluate(()=>{document.querySelector('#account-menu').open=false;});
    await page.locator('[data-shell-action=control]').click();await page.locator('#mission-control[open] .palette-result').first().waitFor();
    await settled('#mission-control');await check(['#mission-control'],'palette');
    if(motion==='reduce')await page.screenshot({path:join(shots,`palette-${width}.png`)});
    await page.keyboard.press('Escape');await page.locator('#mission-control').waitFor({state:'hidden'});
    // Toast and the sign-in-expired bar (their behaviour is in login-return-ui-smoke; here only how they look).
    await page.evaluate(()=>{const toast=document.querySelector('#toast');toast.innerHTML='<span>已复制任务链接</span>';toast.classList.add('visible');document.querySelector('#session-expired').hidden=false;});
    await settled('#toast,#session-expired');await check(['#toast','#session-expired'],'toast and bar');
    await page.evaluate(()=>{document.querySelector('#toast').classList.remove('visible');document.querySelector('#session-expired').hidden=true;});
    // Signing out (no central sign-in here) goes back to the sign-in page; the signed-out page that sites with
    // one land on is drawn with the same tokens.
    await page.locator('#account-menu-toggle').click();await page.locator('#switch-account').click();await page.locator('#login').waitFor();
    await page.goto(origin+'/signed-out.html');await page.locator('#so-title').waitFor();await page.evaluate(()=>document.fonts.ready);await check(['main'],'signed-out');
    if(motion==='reduce')await page.screenshot({path:join(shots,`signed-out-${width}.png`)});
    await context.close();console.log('shell v2 '+label+' PASS');
  }
  assert.deepEqual(errors,[]);
}finally{await browser?.close();server?.close();clearInterval(service?.executionTimer);await rm(dir,{recursive:true,force:true});}
