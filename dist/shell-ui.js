import {quotaLedgerHTML} from './workbench-ui.js';
import {controlUI} from './control-ui.js';
import {roomForPage,roomOrder} from './navigation.js';
import {reducedMotion} from './motion-ui.js';
import {skyReading,placeSky} from './sky-ui.js';
import {installWordmark} from './startup-ui.js';
import {installFlow,quiet,picture,arm,carried,shutting} from './flow-ui.js';
import {patch} from './patch-ui.js';

export function shellUI(store,{navigate,getPage,toast}){
  const q=selector=>document.querySelector(selector),account=q('#account-menu'),nav=q('#room-nav'),menus=()=>[account];
  const indicator=document.createElement('span');indicator.className='nav-indicator';indicator.setAttribute('aria-hidden','true');nav.prepend(indicator);
  const control=controlUI(store,{navigate,toast,openSubmit:()=>{navigate('jobs');q('#jobs-new')?.click();},openJob:id=>{navigate('jobs');document.dispatchEvent(new CustomEvent('sg-open-job',{detail:{id}}));}});
  const scrolls=new Map();let entrance=[],underline;
  function updateIndicator(){
    const selected=nav.querySelector('[aria-current=page]');indicator.hidden=!selected||matchMedia('(max-width:759px)').matches;if(indicator.hidden)return;
    // As in the approved design the bar is as wide as the label, not the whole item.
    const box=selected.getBoundingClientRect(),parent=nav.getBoundingClientRect(),inset=parseFloat(getComputedStyle(selected).paddingLeft)||0;indicator.style.width=Math.max(0,box.width-inset*2)+'px';indicator.style.transform=`translateX(${box.left-parent.left+inset}px)`;
  }
  function update(){
    const page=getPage(),room=roomForPage(page);document.body.dataset.room=room;
    for(const item of nav.querySelectorAll('[data-nav]')){const active=item.dataset.nav===room;item.classList.toggle('active',active);if(active)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current');}
    q('[data-shell-action=quota]').hidden=!store.principal;q('.help-links').hidden=true;
    if(page==='me')patch(q('#me-content'),store.principal?quotaLedgerHTML(store):'<p>登录后查看我的额度。</p>'),placeSky(q('#me-content'));
    control.update();updateIndicator();
  }
  // Rooms stand side by side in the order of the bar, with the account's own pages at the far right. The old room goes out
  // on one side while the new one comes in from the other, heading first.
  const ORDER=[...roomOrder.filter(room=>room!=='workshop'),'workshop','me','admin'];let clear=null;
  // A layout with the rooms listed down the side moves its pages up and down, clear of that list.
  const slide=distance=>nav.offsetHeight>nav.offsetWidth?`translateY(${distance/2}px)`:`translateX(${distance}px)`;
  function depart(previous,side){
    const page=q(`[data-page="${CSS.escape(previous)}"]`),heading=q('.page-heading'),old=picture(heading);if(!page)return ()=>{};
    const at=page.getBoundingClientRect(),head=heading.getBoundingClientRect(),layer=document.createElement('div');layer.className='ghosts room-leaving';layer.setAttribute('aria-hidden','true');
    return ()=>{
      if(old){Object.assign(old.style,{position:'absolute',margin:'0',left:head.left+'px',top:head.top+'px',width:head.width+'px',height:head.height+'px'});layer.append(old);document.body.append(layer);}
      page.classList.add('leaving');page.inert=true;Object.assign(page.style,{left:at.left+'px',top:at.top+'px',width:at.width+'px'});
      const away=[page,layer].flatMap(node=>[node.animate([{transform:'none'},{transform:slide(side*-56)}],{duration:220,easing:'cubic-bezier(.3,0,.7,1)',fill:'forwards'}),node.animate([{opacity:1},{opacity:0}],{duration:150,easing:'cubic-bezier(.3,0,.7,1)',fill:'forwards'})]);
      clear=()=>{clear=null;for(const motion of away)motion.cancel();layer.remove();page.classList.remove('leaving');page.inert=false;for(const name of ['left','top','width'])page.style.removeProperty(name);};
      const own=clear;away[0].finished.then(()=>{if(clear===own)clear();},()=>{});
    };
  }
  function route(next,apply){
    const previous=getPage();if(next===previous){apply();return;}
    document.dispatchEvent(new CustomEvent('gpuq-route-leaving',{detail:{previous,next}}));scrolls.set(previous,scrollY);
    quiet();clear?.();
    const still=reducedMotion(),side=ORDER.indexOf(roomForPage(next))<ORDER.indexOf(roomForPage(previous))||next==='datasets'&&previous==='transfers'?-1:1,go=still?null:depart(previous,side);
    const before=indicator.getBoundingClientRect();for(const animation of entrance)animation.cancel();underline?.cancel();apply();scrollTo({top:scrolls.get(next)||0,behavior:'instant'});go?.();
    document.dispatchEvent(new CustomEvent('gpuq-route-entered',{detail:{previous,next}}));
    if(still)return;
    const target=q(`[data-page="${CSS.escape(next)}"]`);
    if(target){let root=target;while(root.children.length===1)root=root.firstElementChild;const heading=q('.page-heading'),blocks=[...(heading&&getComputedStyle(heading).display!=='none'?[heading]:[]),...[...root.children].filter(node=>!node.hidden&&node.tagName!=='DIALOG')].slice(0,7);
      const foot=q('.sky-footer');entrance=foot?[foot.animate([{opacity:0},{opacity:1}],{duration:260,delay:230,easing:'ease-out',fill:'backwards'})]:[];
      entrance.push(...blocks.map((node,index)=>node.animate([{opacity:0,transform:slide(side*72)},{opacity:1,offset:.55},{opacity:1,transform:'none'}],{duration:560,delay:115+index*28,easing:'cubic-bezier(.2,.7,.2,1)',fill:'backwards'})));for(const [index,motion] of entrance.slice(-blocks.length||Infinity).entries())carried(blocks[index],motion);
      // The strip pinned under the top bar comes out from behind it once the page stands: until then rows would show through.
      const strip=target.querySelector('.resource-strip');if(strip)entrance.push(strip.animate([{opacity:0,transform:'translateY(-100%)'},{opacity:1,transform:'translateY(-100%)',offset:.05},{opacity:1,transform:'none'}],{duration:340,delay:460,easing:'cubic-bezier(.2,.7,.2,1)',fill:'backwards'}));}
    const after=indicator.getBoundingClientRect();if(before.width&&after.width&&!indicator.hidden)underline=indicator.animate([{transform:`translateX(${before.left-nav.getBoundingClientRect().left}px) scaleX(${before.width/after.width})`},{transform:indicator.style.transform}],{duration:520,easing:'cubic-bezier(.4,.05,.12,1)'});
  }
  document.addEventListener('click',event=>{
    for(const menu of menus())if(!menu.contains(event.target))menu.open=false;
    const action=event.target.closest('[data-shell-action]')?.dataset.shellAction;
    if(action==='quota'){navigate('me');account.open=false;}
    if(action==='admin'){navigate('admin');account.open=false;}
    if(event.target.closest('#edit-profile,#pass-devices,#pass-guide,#switch-account'))account.open=false;
  });
  // Esc closes what was opened last: a panel, then a note or the section the keyboard is in. Dialogs and drawers see to themselves.
  document.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||event.defaultPrevented)return;
    const at=document.activeElement,menu=menus().find(node=>node.open),opened=menu||!document.querySelector('dialog[open],.jr-drawer.on,.jr-sheet.on')&&!at?.matches?.('input,textarea,select')&&(at?.closest?.('details[open]')||document.querySelector('[data-page]:not([hidden]) :is(.resource-info,.ui-info)[open]'));
    if(!opened)return;
    event.preventDefault();if(!menu)shutting(opened);opened.open=false;opened.querySelector('summary').focus({preventScroll:true});
  });
  // Tabbing out of a panel closes it.
  document.addEventListener('focusin',event=>{for(const menu of menus())if(!menu.contains(event.target))menu.open=false;});
  function sky(){const reading=skyReading();q('#sky-utc').textContent=reading.utc;q('#sky-utc').dateTime=new Date().toISOString();q('#sky-moon-label').textContent=reading.moon;q('#sky-moon-path').setAttribute('d',reading.path);q('#sky-mars').textContent=reading.mars;}
  // Where the light stands on the horizon (resources.css): it crosses the page from left to right between 6:00 and
  // 18:00 of the visitor's clock, and at night a dimmer glow passes back behind the planet.
  let sunMinute=-1;
  function sun(now=new Date()){
    const minute=now.getHours()*60+now.getMinutes();if(minute===sunMinute)return;sunMinute=minute;
    const turn=((minute/60-6+24)%24)/12,day=turn<=1;
    document.body.style.setProperty('--sun',(.08+.84*(day?turn:2-turn)).toFixed(4));document.body.style.setProperty('--day',(day?Math.sin(Math.PI*turn):0).toFixed(3));
  }
  sun();sky();setInterval(()=>{if(!document.hidden){sky();sun();}},1000);
  addEventListener('scroll',()=>q('#app-topbar')?.classList.toggle('scrolled',scrollY>4),{passive:true});
  installWordmark();installFlow();
  // An answer from the server may change the page, so places are noted before anyone hears of it.
  const ask=store.call.bind(store);store.call=async(...args)=>{try{return await ask(...args);}finally{arm();}};new ResizeObserver(updateIndicator).observe(nav);addEventListener('resize',()=>{for(const animation of entrance)animation.cancel();underline?.cancel();updateIndicator();});document.fonts?.ready.then(updateIndicator);
  matchMedia('(prefers-reduced-motion:reduce)').addEventListener('change',event=>{if(event.matches){for(const animation of document.getAnimations())if(Number.isFinite(animation.effect?.getComputedTiming().endTime))animation.finish();q('#startup-wordmark').hidden=true;}});
  store.onAuthChange(()=>{control.close();for(const menu of menus())menu.open=false;scrolls.clear();});
  return {update,route,control,syncStatus(state,time){q('#refresh-state').dataset.state=state;q('#sync-label').textContent=state==='syncing'?'正在同步':state==='failed'?'同步失败，请刷新':'已同步 '+new Date(time||Date.now()).toLocaleTimeString('zh-CN',{hour12:false});q('#refresh-state').title=q('#sync-label').textContent;}};
}
