// The workshop's entries are switched off: no top-bar or phone-bar entry, nothing in the command
// palette, #workshop lands on 算力, and an account that installed a theme and a full-site
// interface sees the default pages. Switched back on, the same account gets both back as they were.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {chromium} from 'playwright';
import {workshopTestServer,themePackage} from './workshop-test-server.mjs';
import {enableWorkshop} from './workshop-flag.mjs';

const f=await workshopTestServer(),shots=process.env.UI_SCREENSHOTS||join(f.dir,'shots');await mkdir(shots,{recursive:true});
const iface={apiVersion:1,kind:'plugin',presentation:'interface',name:'整站演示',description:'安装后替换整个可见界面',permissions:[],
  html:'<h1>示例整站界面</h1>',css:'body{background:#eef5ff;color:#234}',script:''};
let browser;const errors=[];
try{
  // The account installed a theme and a full-site interface while the workshop was open.
  for(const pkg of [themePackage,iface]){
    const published=(await f.call(f.alice.token,'workshop.publish',{key:randomUUID(),package:pkg})).body.result;
    const installed=await f.call(f.alice.token,'workshop.install',{id:published.item.id,version:1,permissions:[]});
    assert.equal(installed.response.ok,true,JSON.stringify(installed.body));
  }
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  const open=async(width,on=false)=>{
    const context=await browser.newContext({viewport:{width,height:900},reducedMotion:'reduce'});if(on)await enableWorkshop(context);
    await context.addCookies([{name:'team_session',value:f.alice.token,url:f.origin,httpOnly:true,sameSite:'Strict'}]);
    const page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message));
    await page.goto(f.origin+'/#workshop');await page.locator('#startup-wordmark').waitFor({state:'hidden'});return {context,page};
  };
  const nav=page=>page.locator('#room-nav [data-nav]').evaluateAll(nodes=>nodes.map(node=>node.dataset.nav));
  for(const width of [1440,390,320]){
    const {context,page}=await open(width);
    // An old link lands on the default page; nothing installed is applied.
    await page.locator('[data-nav=resources][aria-current=page]').waitFor();assert.equal(await page.evaluate(()=>location.hash),'#resources');
    assert.deepEqual(await nav(page),['resources','work','jobs','datasets','community']);
    await page.waitForTimeout(800);
    assert.equal(await page.evaluate(()=>document.body.hasAttribute('data-workshop-theme')||document.body.classList.contains('workshop-interface-active')),false);
    assert.equal(await page.locator('.workshop-interface, .workshop-interface iframe, #workshop-widgets > *').count(),0,'no installed widget or interface');
    assert.equal(await page.locator('#workshop-recovery').isVisible(),false);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no sideways scroll at '+width);
    if(width<760){
      // The phone bar spreads its five entries over the full width, with no empty sixth place.
      const [bar,last]=await Promise.all([page.locator('#room-nav').boundingBox(),page.locator('#room-nav [data-nav]').last().boundingBox()]);
      assert.ok(bar.x+bar.width-(last.x+last.width)<20,'last entry reaches the end of the bar at '+width);
    }
    await page.screenshot({path:join(shots,`workshop-off-${width}.png`),animations:'disabled'});
    // The command palette has no workshop entry, and searching for it finds nothing to jump to.
    if(width===1440){
      await page.locator('[data-shell-action=control]').first().click();await page.locator('#mission-control[open] .palette-result').first().waitFor();
      assert.equal(await page.locator('#mission-control .palette-result',{hasText:'创意工坊'}).count(),0);
      await page.screenshot({path:join(shots,'workshop-off-palette-1440.png'),animations:'disabled'});
      await page.locator('#control-command').fill('工坊');await page.waitForTimeout(300);
      assert.equal(await page.locator('#mission-control .palette-result',{hasText:'创意工坊'}).count(),0);
      await page.keyboard.press('Escape');
    }
    // Typing the old address while the app is open also lands on 算力.
    await page.locator('[data-nav=jobs]').click();await page.locator('[data-nav=jobs][aria-current=page]').waitFor();
    await page.evaluate(()=>{location.hash='#workshop';});await page.locator('[data-nav=resources][aria-current=page]').waitFor();
    await context.close();console.log('workshop off '+width+' PASS');
  }
  // Switched back on: the entry returns and the installed full-site interface takes over again.
  const {context,page}=await open(1440,true);
  assert.deepEqual(await nav(page),['resources','work','jobs','datasets','community','workshop']);
  await page.frameLocator('.workshop-interface iframe').locator('h1').filter({hasText:'示例整站界面'}).waitFor();
  await page.screenshot({path:join(shots,'workshop-on-interface-1440.png'),animations:'disabled'});
  await context.close();console.log('workshop on PASS');
  assert.deepEqual(errors,[]);
}finally{await browser?.close();await f.close?.();}
