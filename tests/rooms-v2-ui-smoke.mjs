// Visual v2 on the remaining pages (V2-F): 数据 (with 传输 and the import dialog), 项目 and its terminal,
// 协作 (posts and chat), 管理 (every section), the announcement dialog, a job's diagnostics and the guide.
// At 1440/390/320 and 1024 with a coarse pointer with reduced motion on and off: no corner is over 3px (the radius tokens' cap; circles that stand for cards are round), nothing blurs, only transform and
// opacity move (and nothing moves under reduced motion), nothing scrolls sideways, every control is at least
// 44×44 on phones and the keyboard focus ring shows. Since the old light layer is
// gone (V2-F2) it also checks that nothing falls back to browser defaults, on these rooms and on 算力 and 任务. Fixture data only.
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium} from 'playwright';
import {guidePage} from '../guide.mjs';

const origin='https://rooms-v2.test',root=resolve(import.meta.dirname,'../dist'),temporary=await mkdtemp(join(tmpdir(),'rooms-v2-ui-'));
const shots=process.env.UI_SCREENSHOTS||join(temporary,'shots');await mkdir(shots,{recursive:true});
const issues=({roots,still})=>{
  // display and overlay only keep a closing window on show until its movement ends; they are not animated themselves.
  const moving=new Set(['transform','opacity','visibility','translate','scale','rotate','display','overlay','content-visibility']),out=[];
  const timed=s=>s.transitionProperty.split(',').map(p=>p.trim()).filter((p,i)=>(parseFloat(s.transitionDuration.split(',')[i%s.transitionDuration.split(',').length])||0)>0&&(still||!moving.has(p)));
  for(const root of roots)for(const el of [...document.querySelectorAll(root)].flatMap(node=>[node,...node.querySelectorAll('*')])){
    const s=getComputedStyle(el),r=el.getBoundingClientRect();if(!r.width||!r.height||s.visibility==='hidden')continue;
    const name=el.tagName.toLowerCase()+(el.id?'#'+el.id:'')+(el.className&&typeof el.className==='string'?'.'+el.className.trim().split(/\s+/).join('.'):'');
    const radius=Math.max(...[s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomRightRadius,s.borderBottomLeftRadius].map(v=>v.endsWith('%')?parseFloat(v)/100*Math.min(r.width,r.height):parseFloat(v)||0));
    // The one exception is a round dot: 50% on something no bigger than 12px.
    // The avatar is round, and the panel of pictures behind it shares its own token (--r-panel) with the command panel.
    if(radius>3.01&&!el.matches('.engine,.engine i,.resource-swatch,.jr-dot,.plan b,.acct,.av,.account-popover,#mission-control')&&!(Math.max(r.width,r.height)<=12))out.push(name+' radius '+radius);
    if(el.matches('dialog[open]')&&getComputedStyle(el,'::backdrop').backdropFilter!=='none')out.push(name+' backdrop blur');
    for(const style of [s,getComputedStyle(el,'::before'),getComputedStyle(el,'::after')]){
      if(style!==s&&['none','normal'].includes(style.content))continue;
      if(style.backdropFilter&&style.backdropFilter!=='none')out.push(name+' blur');
      const bad=timed(style);if(bad.length)out.push(name+' transition '+bad.join('/'));
    }
  }
  if(still)for(const animation of document.getAnimations())if(animation.playState==='running')out.push('animation '+(animation.animationName||animation.constructor.name));
  return out;
};
const small=roots=>{return roots.flatMap(root=>[...document.querySelectorAll(root)]).flatMap(node=>[...node.querySelectorAll('button,summary,input:not([type=hidden]),textarea,select,a[href].jr-btn,a[href].button,a[href].jr-link,.guide-top,.data-room-tabs a')])
  .map(n=>n.matches('input[type=checkbox],input[type=radio]')?n.labels[0]||n:n).filter(node=>{
  const r=node.getBoundingClientRect(),s=getComputedStyle(node);return r.width&&r.height&&s.visibility!=='hidden'&&node.checkVisibility()&&(r.width<43.99||r.height<43.99);
}).map(node=>(node.id||node.getAttribute('aria-label')||node.className||node.tagName)+' '+Math.round(node.getBoundingClientRect().width)+'×'+Math.round(node.getBoundingClientRect().height));};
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
const ringOn=()=>{const s=getComputedStyle(document.activeElement);return document.activeElement!==document.body&&s.outlineStyle!=='none'&&parseFloat(s.outlineWidth)>=2;};

const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
const errors=[],unexpected=new Set();
try{
  for(const motion of ['reduce','no-preference'])for(const width of [1440,1024,390,320]){
    const still=motion==='reduce',label=`${width} motion=${motion}`,phone=width<760,touch=phone||width===1024;
    const admin='admin-a',peer='member-b',machine='fixture-node-a',jobId='11111111-1111-4111-8111-111111111111',at='2026-10-14T11:00:00.000Z';
    const users=[{id:admin,username:'alice',name:'成员甲',role:'admin',enabled:true,approvedAt:at,total:4,limits:{[machine]:4}},{id:peer,username:'bob',name:'成员乙',role:'member',enabled:true,approvedAt:at,total:2,limits:{[machine]:2}},{id:'pending-member',username:'pending',name:'待审批成员',role:'member',enabled:true,total:0,limits:{}}];
    const datasets=[{dataset:'images',name:'images',size:3*1024**3,ownerId:peer,ownerName:'成员乙',uploadedBy:'成员乙',modifiedAt:1791900000}];
    const projects=[{project:'vision',ownerId:admin,ownerName:'成员甲',displayName:'示例实验',environmentMode:'oci',lifecycle:{state:'ACTIVE'},git:{url:'https://example.test/team/repo.git',branch:'main',commit:'abc123'}}];
    const volumes=[{kind:'workspace',media:'ssd',usedBytes:12*1024**3,totalBytes:1000*1024**3,availableBytes:988*1024**3},{kind:'datasets',media:'hdd',usedBytes:20*1024**3,totalBytes:2000*1024**3,availableBytes:1980*1024**3}];
    const state={machines:[{id:machine,name:'示例服务器',cards:4,model:'Fixture GPU'}],users,jobs:[{id:jobId,nodeJobId:'J111111111111',machine,userId:admin,ownerId:admin,username:'alice',name:'示例训练',project:'vision',cards:1,state:'RUNNING',priority:'normal',assignedIndices:[0],createdAt:at,argv:['python','train.py']}],executionEnabled:true,execution:{},
      gpuq:{stale:false,connected:true,checkedAt:at,hosts:[{id:machine,reachable:true,checkedAt:at,gpus:Array.from({length:4},(_,index)=>({index,model:'Fixture GPU',utilization:index?0:80,memoryUsedMiB:index?0:1024,memoryTotalMiB:8192,temperatureC:40,processes:[],processesAvailable:true})),disks:[{mountPoint:'/fixture-data',totalBytes:1000,usedBytes:100,availableBytes:900}],tasks:[],gpuq:{connected:true,health:'ok',observeOnly:false,schedulableIndices:[0,1,2,3]}}]},
      operationalMaintenance:{global:null,machines:{}},announcements:{pending:[{id:'notice-1',revision:1}]},transfers:{},anonymousBusyDisplay:true};
    const principal={userId:admin,username:'alice',role:'admin',enabled:true};
    const transfers=[{id:'t-1',key:'t-1',direction:'upload',area:'dataset',machine,dataset:'images',name:'images/part-0001.tar',state:'RUNNING',bytes:512*1024**2,totalBytes:2*1024**3,createdAt:at,updatedAt:at}];
    async function rpc(op,args){
      if(op==='state')return {principal,state};
      if(op==='storage.snapshot'||op==='storage.refresh')return {machines:[{machine,checkedAt:at,refreshing:false,quota:{volumes,checkedAt:at},datasets:{datasets,checkedAt:at},projects:{projects,checkedAt:at}}]};
      if(op==='projects.list')return {projects,environmentModes:['oci']};
      if(op==='projects.status')return projects[0];
      if(op==='projects.quota')return {volumes,projectUsage:{size:3,complete:true}};
      if(op==='projects.catalog')return {groups:[]};
      if(op==='projects.retire.list')return {items:[]};
      if(op==='datasets.list')return {datasets};
      if(op==='files.list')return {entries:[{name:'train.py',type:'file',size:2048},{name:'configs',type:'directory'}],hasMore:false};
      if(op==='transfers.list')return {transfers,nextCursor:null};
      if(op==='cloud.info')return {aliyunConnected:false,backend:'aliyun',managedExternally:false,disabled:false,status:'disconnected'};
      if(op==='cloud.import.list')return {imports:[]};
      if(op==='cloud.import.sources')return {inbox:[],usb:[]};
      if(op==='community.posts.list')return {posts:[{id:'post-pinned',kind:'discussion',pinned:true,title:'周末示例服务器维护',body:'新任务会自动排到其他服务器。',author:{id:peer,name:'成员乙'},createdAt:at,commentCount:2},{id:'post-a',kind:'feedback',status:'open',title:'端口怎么映射？',body:'求助',author:{id:admin,name:'成员甲'},createdAt:at,commentCount:0}],nextCursor:null};
      if(op==='community.posts.get')return {post:{id:args.id,kind:'announcement',announcementType:'maintenance',title:'示例维护安排',body:'周六 22:00 起示例服务器停机两小时。',revision:1,updatedAt:at,author:{name:'管理员'},appearance:{}}};
      if(op==='community.chat.list')return {messages:[{id:'m1',body:'今晚谁要用示例服务器？',author:{id:peer,name:'成员乙'},createdAt:at},{id:'m2',body:'我 9 点后跑两张卡。',author:{id:admin,name:'成员甲'},createdAt:at}],nextCursor:null};
      if(op==='community.chat.mentions')return {mentions:[],nextCursor:null};
      if(op==='community.chat.read')return {};
      if(op==='community.notes.list')return {notes:[],nextCursor:null};
      if(op==='community.rooms.list')return {rooms:[],canCreate:false};
      if(op==='community.announcements.pending')return {pending:state.announcements.pending};
      if(op==='invites.list')return {invites:[]};
      if(op==='jobs.watch')return {state:'RUNNING',nativeObservation:{state:'RUNNING'}};
      if(op==='jobs.logs')return {text:'epoch 1/10 loss=0.42\n'};
      if(op==='jobs.diagnostics')return {state:'RUNNING'};
      if(op==='terminal.open')return {id:args.id||args.key,writerToken:'fixture-writer',state:'OPEN'};
      if(op==='terminal.status')return {id:args.id,state:'RUNNING'};
      if(op==='terminal.exchange')return {offset:0,data:'',exited:false};
      if(op==='terminal.detach')return {detached:true};
      if(op==='terminal.close')return {id:args.id,state:'STOPPED'};
      unexpected.add(op);return {};
    }
    const context=await browser.newContext({viewport:{width,height:900},reducedMotion:motion,hasTouch:width===1024});
    await context.addInitScript(()=>{const RealDate=Date;globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[1791975600000]));}static now(){return 1791975600000;}};});
    const page=await context.newPage();page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(label+' '+error.stack));
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
      try{
        if(url.pathname==='/'){const html=await readFile(join(root,'index.html'),'utf8');return route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':"style-src 'self'"},body:html.replace('<script>globalThis.GPUQ_LOCAL_API=false;</script>','<script src="/runtime.js"></script>')});}
        if(url.pathname==='/runtime.js')return route.fulfill({contentType:'text/javascript',body:'globalThis.GPUQ_LOCAL_API=true;globalThis.GPUQ_PRODUCTION=true;globalThis.GPUQ_HAS_SESSION=true;globalThis.GPUQ_CENTRAL_IDENTITY=null;'});
        if(url.pathname==='/guide')return route.fulfill({contentType:'text/html',body:await guidePage(null,origin)});
        if(url.pathname==='/machines.js')return route.fulfill({contentType:'text/javascript',body:'export const MACHINES='+JSON.stringify(state.machines)});
        if(url.pathname==='/capabilities')return route.fulfill({contentType:'application/json',body:'{}'});
        if(url.pathname.startsWith('/api/')){const body=request.postDataJSON(),result=await rpc(body.operation,body.args||{});return route.fulfill({contentType:'application/json',body:JSON.stringify(body.operation==='state'?result:{ok:true,result})});}
        const path=resolve(root,'.'+url.pathname);if(!path.startsWith(root+'/'))throw Error('Outside static root');
        return route.fulfill({contentType:extname(path)==='.js'?'text/javascript':extname(path)==='.css'?'text/css':extname(path)==='.html'?'text/html; charset=utf-8':extname(path)==='.woff2'?'font/woff2':'application/octet-stream',body:await readFile(path)});
      }catch(error){errors.push(label+' '+error.stack);await route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:error.message})});}
    });
    // Entrances finish before a surface is measured.
    const settled=()=>page.waitForFunction(()=>document.getAnimations().every(a=>a.effect?.getComputedTiming().iterations===Infinity||a.playState!=='running'));
    const checkPressed=async selector=>{
      if(!touch&&!still)return;
      const control=page.locator(selector);
      await control.hover();await page.mouse.down();
      try{
        assert.ok(await control.evaluate(n=>n.matches(':active')),selector+' pressed '+label);
        await settled();
        assert.equal(await control.evaluate(n=>getComputedStyle(n).transform),'none',selector+' press target '+label);
      }finally{await page.mouse.move(0,0);await page.mouse.up();}
    };
    const check=async(roots,what)=>{
      await page.evaluate(()=>document.fonts.ready);await settled();
      assert.deepEqual(await page.evaluate(issues,{roots,still}),[],`${what} ${label}`);
      assert.deepEqual(await page.evaluate(unstyled,roots),[],`${what} unstyled ${label}`);
      if(touch)assert.deepEqual(await page.evaluate(small,roots),[],`${what} targets ${label}`);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,`${what} overflow ${label}`);
      if(still)await page.screenshot({path:join(shots,`${what.replace(/\W+/g,'-')}-${width}.png`)});
    };
    // Tab from the start of `root` until a control inside it has focus; its ring must show.
    const ring=async(root,what)=>{
      await page.locator(root).first().evaluate(node=>{node.setAttribute('tabindex','-1');node.focus();node.removeAttribute('tabindex');});
      for(let i=0;i<40&&!(await page.evaluate(root=>!!document.activeElement?.closest(root)&&document.activeElement.matches('button,a[href],input,select,summary,textarea'),root));i++)await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(ringOn),`${what} focus ring ${label} (${await page.evaluate(()=>document.activeElement.outerHTML.slice(0,80))})`);
    };
    await page.goto(origin+'/#resources');await page.locator('[data-nav=resources][aria-current=page]').waitFor();
    // The pending announcement opens first; 「稍后再看」 puts it away for this visit.
    const notice=page.locator('dialog.announcement-dialog[open]');await notice.waitFor();await page.locator('#announcement-ack:not([disabled])').waitFor();
    await check(['dialog.announcement-dialog'],'announcement');await ring('dialog.announcement-dialog','announcement');
    await page.locator('#announcement-later').click();await notice.waitFor({state:'hidden'});
    // 算力 with a server card open, then 任务 and its new-task sheet (the job drawer is checked below as diagnostics).
    await page.locator('#page-resources:not([hidden])').waitFor();await check(['#page-resources','#app-topbar'],'resources');await ring('#page-resources','resources');
    const card=page.locator('[data-resource-server][data-resource-card]').first();
    if(await card.isVisible()){await card.click();await page.waitForTimeout(400);await check(['#page-resources','dialog[open]'],'resource card');await page.keyboard.press('Escape');await page.waitForTimeout(200);}
    await page.locator('[data-nav=jobs]').click();await page.locator('#page-jobs:not([hidden])').waitFor();await check(['#page-jobs'],'jobs');await ring('#page-jobs','jobs');
    assert.equal(await page.evaluate(()=>matchMedia('(pointer:coarse)').matches),width===1024);
    if(width===1024)assert.ok(await page.locator('.jr-row').first().evaluate(n=>n.getBoundingClientRect().height>=76),'wide task row '+label);
    for(const selector of ['#jobs-new','.jr-search'])assert.deepEqual(await page.locator(selector).evaluate(n=>
      [getComputedStyle(n).borderRadius,n.getBoundingClientRect().height]),['2px',44],selector+' '+label);
    await page.locator('#jobs-new').click();await page.locator('.jr-sheet.on form').waitFor();await check(['.jr-sheet.on'],'new task');
    await page.keyboard.press('Escape');await page.locator('.jr-sheet.on').waitFor({state:'detached'}).catch(()=>{});
    // 数据, the local import dialog, 传输.
    await page.locator('[data-nav=datasets]').click();await page.locator('#page-datasets:not([hidden])').waitFor();await page.locator(`[data-storage-machine=${machine}] [data-storage-local-import]`).waitFor();
    await check(['#page-datasets'],'data');await ring('#page-datasets','data');
    await page.locator(`[data-storage-machine=${machine}] [data-storage-local-import]`).click();const importDialog=page.locator('dialog[open]').last();await importDialog.waitFor();
    const refresh=importDialog.locator('#local-import-refresh');await refresh.waitFor();await settled();
    assert.deepEqual(await refresh.evaluate(n=>[getComputedStyle(n).borderRadius,n.getBoundingClientRect().height]),['2px',44],label);
    await check(['dialog[open]'],'import dialog');await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('dialog[open]'));
    await page.evaluate(()=>{location.hash='#datasets/transfers';});await page.locator('#page-transfers:not([hidden])').waitFor();
    await check(['#page-transfers'],'transfers');await ring('#page-transfers','transfers');
    // 项目 and its terminal.
    await page.locator('[data-nav=work]').click();await page.locator('#page-work:not([hidden])').waitFor();await page.waitForFunction(()=>document.querySelector('#page-work').textContent.includes('示例实验'));
    await check(['#page-work'],'projects');await ring('#page-work','projects');
    await checkPressed('#pr-switch');await page.locator('#pr-switch').click();
    await page.locator('#pr-switch-sheet[open] #projects-refresh').waitFor();await check(['#pr-switch-sheet'],'choose project');
    await page.keyboard.press('Escape');await page.locator('#pr-switch-sheet').waitFor({state:'hidden'});
    if(await page.locator('#terminal-open').isVisible()){
      await page.locator('#terminal-open').click();await page.locator('dialog.terminal-dialog[open],#project-terminal-host:not(:empty)').first().waitFor();
      await check(['dialog.terminal-dialog[open]','#project-terminal-host'],'terminal');
      await page.keyboard.press('Escape');
    }
    // A job's diagnostics, opened the way 任务 opens it.
    await page.evaluate(id=>document.dispatchEvent(new CustomEvent('gpuq-open-job',{detail:{id,view:'overview'}})),jobId);
    const log=page.locator('dialog.job-log-dialog[open]');await log.waitFor();await check(['dialog.job-log-dialog[open]'],'job diagnostics');await ring('dialog.job-log-dialog[open]','job diagnostics');
    const activeTab=log.locator('.job-tabs [data-job-tab][aria-selected=true]');
    await activeTab.focus();
    for(const [key,tab] of [['ArrowRight','logs'],['End','notes'],['Home','overview'],['ArrowLeft','notes']]){
      await page.keyboard.press(key);
      assert.equal(await activeTab.getAttribute('data-job-tab'),tab,key+' '+label);
      assert.ok(await activeTab.evaluate(n=>n.tabIndex===0&&n===document.activeElement),key+' focus '+label);
      assert.ok(await page.evaluate(ringOn),key+' tab ring '+label);
    }
    await page.keyboard.press('Escape');await log.waitFor({state:'hidden'});
    // 协作: posts, then chat.
    // Wide screens show both side by side; narrower ones switch with the 聊天 tab.
    const said=text=>page.waitForFunction(text=>[...document.querySelectorAll('#page-community *')].some(node=>node.checkVisibility()&&node.childElementCount===0&&node.textContent.includes(text)),text);
    await page.locator('[data-nav=community]').click();await page.locator('#page-community:not([hidden])').waitFor();await said('周末示例服务器维护');
    if(width>=900)await said('我 9 点后跑两张卡');
    assert.deepEqual(await page.locator('#community-create').evaluate(n=>
      [getComputedStyle(n).borderRadius,n.getBoundingClientRect().height]),['2px',touch?44:36],'post action '+label);
    await check(['#page-community'],'posts');await checkPressed('#community-create');await ring('#page-community','posts');
    if(width<900){await page.getByRole('tab',{name:'聊天',exact:true}).click();await said('我 9 点后跑两张卡');await check(['#page-community'],'chat');}
    await page.locator('#community-chat-body').focus();
    assert.deepEqual(await page.locator('.chat-compose-box').evaluate(node=>{
      const s=getComputedStyle(node);return [s.borderRadius,s.outlineWidth,s.outlineStyle,s.outlineColor];
    }),['2px','2px','solid','rgb(237, 238, 240)'],'chat focus '+label);
    // 管理: every section.
    for(const section of ['members','maintenance','cloud','server-display']){
      await page.evaluate(section=>{location.hash='#admin/'+section;},section);await page.locator('#page-admin:not([hidden])').waitFor();await page.waitForTimeout(100);
      await check(['#page-admin'],'admin '+section);
      if(section==='members')assert.ok(await page.locator('[data-adm-full]').first().evaluate(n=>{
        const button=n.getBoundingClientRect(),edit=n.nextElementSibling.getBoundingClientRect();
        return Math.abs((button.top+button.bottom-edit.top-edit.bottom)/2)<1;
      }),'quota actions share a centre line '+label);
    }
    await ring('#page-admin','admin');
    // The guide is its own light document.
    await page.goto(origin+'/guide');await page.locator('main').first().waitFor();
    await check(['body'],'guide');await page.keyboard.press('Tab');await page.keyboard.press('Tab');assert.ok(await page.evaluate(ringOn),'guide focus ring '+label);
    await context.close();console.log('rooms v2 '+label+' PASS');
  }
  assert.deepEqual(errors,[]);
  if(unexpected.size)console.log('ops answered with {}: '+[...unexpected].sort().join(', '));
}finally{await browser.close();await rm(temporary,{recursive:true,force:true});}
