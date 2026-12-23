// How a page changes shape. Before anything changes, arm() notes where everything stands; one frame later every element
// that is still there slides from its old place to its new one, what is new comes in and what is gone goes out. The
// change itself is immediate: only `translate` and `opacity` play on top of it, so a new click, a refresh or a second
// change can come at any moment and the movement carries on from where it is.
import {reducedMotion} from './motion-ui.js';
export const MOVE='cubic-bezier(.32,.72,0,1)',OUT='cubic-bezier(.16,1,.3,1)';
const ROOTS='#main-content,dialog[open],.jr-drawer,.jr-sheet',SKIP='svg,script,style,template,.xterm,.resource-arc,.resource-strip,.roll,.ghosts,[data-still]';
const flights=new Map(),folding=new Map(),NONE={x:0,y:0};
let armed=null,quietUntil=0;
const still=()=>reducedMotion()||document.hidden||performance.now()<quietUntil;
const left=flight=>1-(flight.motion.effect?.getComputedTiming().progress??1);

// Where everything visible stands: laid out (x, y: without our own movement) and as seen (vx, vy).
function measure(roots){
  const boxes=new Map(),high=innerHeight;
  const walk=(parent,above,flyX,flyY)=>{
    for(const el of parent.children){
      if(el.matches(SKIP))continue;
      const r=el.getBoundingClientRect();
      if(!r.width&&!r.height){if(el.childElementCount&&getComputedStyle(el).display==='contents')walk(el,above,flyX,flyY);continue;}
      const flight=flights.get(el),rest=flight?left(flight):0,x=flyX+(flight?flight.x*rest:0),y=flyY+(flight?flight.y*rest:0);
      const far=r.bottom<-high/2||r.top>high*1.5;
      boxes.set(el,{x:r.left-x,y:r.top-y,w:r.width,h:r.height,vx:r.left,vy:r.top,far,above});
      if(!far)walk(el,el,x,y);
    }
  };
  // A sheet that is itself on its way in or out carries everything along; nothing inside it is measured meanwhile.
  boxes.roots=roots.filter(root=>root.id==='main-content'||!root.getAnimations().some(motion=>motion.playState==='running'));
  for(const root of boxes.roots)walk(root,root,0,0);
  return boxes;
}
function fly(el,x,y,options,opacity){
  flights.get(el)?.motion.cancel();
  const motion=el.animate([{translate:`${x}px ${y}px`,...(opacity?{opacity:0}:{})},{translate:'0px 0px',...(opacity?{opacity:1}:{})}],{fill:'backwards',...options}),flight={x,y,motion};
  flights.set(el,flight);
  const done=()=>{if(flights.get(el)===flight){flights.delete(el);el.style.removeProperty('overflow');}};
  motion.finished.then(done,done);return motion;
}
// Someone else is moving this element right now (a page coming in, a drawer): that is not a change of place.
const driven=el=>el.getAnimations().some(motion=>motion!==flights.get(el)?.motion&&motion.playState==='running'&&(motion.transitionProperty||'transform')==='transform');

export function arm({user=false,dir=0}={}){
  if(still())return;
  if(armed){armed.user||=user;armed.dir||=dir;return;}
  const roots=[...document.querySelectorAll(ROOTS)];
  armed={roots,boxes:measure(roots),ghosts:[],renewed:new Set(),user,dir};
  requestAnimationFrame(play);
}
// For a moment nothing slides: the whole page is about to be exchanged, and that has its own movement.
export function quiet(){armed=null;quietUntil=performance.now()+40;for(const {motion} of [...flights.values()])motion.cancel();}
export const renewed=nodes=>{if(armed)for(const el of nodes)if(!el.closest('[data-tick]'))armed.renewed.add(el);};

// `next` takes over from `old`: what stood there before now counts as where the new one comes from.
export function became(old,next){
  if(!armed)return;const box=armed.boxes.get(old);if(!box)return;
  armed.boxes.set(next,box);flights.get(old)?.motion.cancel();
  const before=[...old.children],after=[...next.children];
  for(const [index,child] of after.entries())if(before[index]?.tagName===child.tagName)became(before[index],child);
  for(const child of after){const own=armed.boxes.get(child);if(own?.above===old)own.above=next;}
  if(!after.length&&old.textContent!==next.textContent)armed.renewed.add(next);
}
// A still picture of an element for its way out: no names, no hooks, not reachable, styled as it was.
const LOOK=['display','position','box-sizing','width','height','min-width','min-height','max-width','max-height','top','right','bottom','left','padding','margin','border','border-radius','background-color','background-image','background-size','background-position','background-repeat','color','opacity','overflow','overflow-wrap','white-space','font-family','font-size','font-weight','font-style','font-stretch','line-height','font-variation-settings','font-variant-numeric','text-overflow','letter-spacing','text-align','text-decoration','order','flex','flex-direction','flex-wrap','align-items','align-content','align-self','justify-content','justify-self','gap','grid-template-columns','grid-template-rows','grid-column','grid-row','list-style','transform','transform-origin','fill','stroke','stroke-width'];
export function picture(element,limit=260){
  const originals=[element,...element.querySelectorAll('*')];if(originals.length>limit)return null;
  const clone=element.cloneNode(true),copies=[clone,...clone.querySelectorAll('*')];
  for(const [index,copy] of copies.entries()){
    // cloneNode copies serialized style attributes, which strict CSP rejects; styles go through the CSSOM.
    copy.removeAttribute('style');const style=getComputedStyle(originals[index]);
    for(const property of LOOK){const value=style.getPropertyValue(property);if(value)copy.style.setProperty(property,value);}
    for(const {name} of [...copy.attributes])if(['id','class','name','form','href','role','type','hidden','tabindex','title'].includes(name)||/^(data-|aria-|on)/.test(name))copy.removeAttribute(name);
  }
  for(const frame of clone.querySelectorAll('iframe,canvas,video,dialog'))frame.remove();
  clone.setAttribute('aria-hidden','true');clone.inert=true;return clone;
}
// Called just before an element goes. `stays` can still say that it did not go after all.
export function leaving(el,stays){
  if(!armed||el.nodeType!==1||el.matches(SKIP)||armed.ghosts.length>13)return;
  const box=armed.boxes.get(el);
  if(!box||box.vy>innerHeight||box.vy+box.h<0||armed.ghosts.some(ghost=>ghost.el.contains(el)))return;
  const clone=picture(el);if(!clone)return;
  const flight=flights.get(el),shut=el.matches('.fold')&&flight?flight.y*left(flight):0;
  armed.ghosts.push({el,box,clone,shut,stays,anchor:el.previousElementSibling||box.above,host:el.closest('dialog,.jr-drawer,.jr-sheet')});
}
function gone(ghost,now,was,duration){
  const {el,box,clone,shut,anchor,host}=ghost,fold=el.matches('.fold'),layer=document.createElement('div');layer.className='ghosts';layer.setAttribute('aria-hidden','true');
  const base=host?host.getBoundingClientRect():{left:-scrollX,top:-scrollY},sx=host?host.scrollLeft-host.clientLeft:0,sy=host?host.scrollTop-host.clientTop:0;
  Object.assign(layer.style,{width:(host||document.documentElement).scrollWidth+'px',height:(host||document.documentElement).scrollHeight+'px'});
  Object.assign(clone.style,{position:'absolute',margin:'0',right:'auto',bottom:'auto',width:box.w+'px',height:box.h+'px',left:box.vx-base.left+sx+'px',top:box.vy-shut-base.top+sy+'px'});
  layer.append(clone);(host||document.body).append(layer);
  // It keeps to what it stood under, wherever that goes.
  const a=was.boxes.get(anchor),b=now.get(anchor),dx=a&&b?b.x-a.vx:0,dy=a&&b?b.y-a.vy:0,ends=[];
  if(fold){
    clone.style.overflow='clip';const inner=clone.firstElementChild,options={duration,easing:MOVE,fill:'forwards'};
    const motion=clone.animate([{translate:`0px ${shut}px`},{translate:`${dx}px ${dy-box.h}px`}],options);
    inner?.animate([{translate:`0px ${-shut}px`},{translate:`0px ${box.h}px`}],options);
    folding.set(el.dataset.fold,{layer,open:()=>shut+(-box.h-shut)*(motion.effect.getComputedTiming().progress??1)});ends.push(motion);
  }else{
    const way=was.dir?`${dx-was.dir*22}px ${dy}px`:`${dx}px ${dy-6}px`;
    clone.animate([{translate:'0px 0px'},{translate:way}],{duration:Math.max(260,duration*.8),easing:MOVE,fill:'forwards'});
    ends.push(clone.animate([{opacity:getComputedStyle(clone).opacity},{opacity:0}],{duration:200,easing:'cubic-bezier(.4,0,.6,1)',fill:'forwards'}));
  }
  const done=()=>{layer.remove();if(folding.get(el.dataset.fold)?.layer===layer)folding.delete(el.dataset.fold);};
  Promise.all(ends.map(motion=>motion.finished)).then(done,done);
}
function play(){
  const was=armed;armed=null;if(!was||still())return;
  const roots=was.roots.filter(root=>root.isConnected),now=measure(roots),known=new Set(now.roots.filter(root=>was.boxes.roots.includes(root))),fresh=[],shift=new Map();
  // Sections that were only hidden can still have their picture taken.
  for(const [el,box] of was.boxes)if(!now.has(el)&&el.hidden&&el.isConnected&&now.has(box.above)){armed=was;el.hidden=false;for(const motion of el.getAnimations({subtree:true}))motion.finish?.();leaving(el);el.hidden=true;armed=null;}
  const ghosts=was.ghosts.filter(ghost=>!ghost.stays?.());
  // What changed its place by itself, not just along with what it stands in.
  let reach=0;
  for(const [el,b] of now){
    const a=was.boxes.get(el),above=shift.get(b.above)||NONE;
    if(!a){shift.set(el,above);const box=was.boxes.get(b.above);if(known.has(b.above)||box&&!box.far)fresh.push(el);continue;}
    const x=a.x-b.x,y=a.y-b.y;
    if(Math.abs(x-above.x)>.5||Math.abs(y-above.y)>.5){if(!driven(el))reach=Math.max(reach,Math.abs(x-above.x),Math.abs(y-above.y));}
    shift.set(el,{x,y});
  }
  for(const {el,box} of ghosts)if(el.matches('.fold'))reach=Math.max(reach,box.h);
  const duration=Math.round(Math.min(600,360+Math.min(reach,innerHeight)*.32)),options={duration,easing:MOVE},high=innerHeight*1.2,limit=v=>Math.max(-high,Math.min(high,v));
  if(reach){
    const sums=new Map();
    for(const [el,b] of now){
      const a=was.boxes.get(el),up=sums.get(b.above)||NONE;
      if(!a){sums.set(el,up);continue;}
      const x=limit(a.vx-b.x),y=limit(a.vy-b.y),mine={x:x-up.x,y:y-up.y},moves=(Math.abs(mine.x)>.5||Math.abs(mine.y)>.5)&&!(a.far&&b.far);
      if(moves&&driven(el)){sums.set(el,{x,y});continue;}
      if(moves){fly(el,mine.x,mine.y,options);sums.set(el,{x,y});}
      else{flights.get(el)?.motion.cancel();sums.set(el,up);}
    }
  }
  for(const ghost of ghosts)gone(ghost,now,was,duration);
  let order=0;
  for(const el of fresh){
    const box=now.get(el);
    if(box.y>innerHeight||box.y+box.h<0||order>24||['absolute','fixed'].includes(getComputedStyle(el).position))continue;
    if(el.matches('.fold')){
      const old=folding.get(el.dataset.fold),from=old?old.open():-box.h;old?.layer.remove();folding.delete(el.dataset.fold);
      el.style.overflow='clip';fly(el,0,from,options);if(el.firstElementChild)fly(el.firstElementChild,0,-from,options);continue;
    }
    fly(el,was.dir*30,was.dir?0:16,{duration:460,delay:Math.min(order++,10)*30+(reach>24?duration*.34:ghosts.length?70:0),easing:OUT},true);
  }
  if(was.user)for(const el of was.renewed)if(el.isConnected&&now.has(el)&&was.boxes.has(el))el.animate([{opacity:.1},{opacity:1}],{duration:340,easing:'ease-out'});
}

// Every click may change the page, so the places are noted before anyone hears of it. In a row of choices the new
// content comes from the side the new choice is on.
const CHOSEN=':scope>:is([aria-selected=true],[aria-pressed=true],[aria-current=page],[aria-current=true])';
function sideOf(target){
  const choice=target.closest?.('[role=tab],[aria-pressed],nav a');if(!choice)return 0;
  const on=choice.parentElement.querySelector(CHOSEN);if(!on||on===choice)return 0;
  return on.compareDocumentPosition(choice)&Node.DOCUMENT_POSITION_FOLLOWING?1:-1;
}
export function installFlow(){
  document.addEventListener('click',event=>{
    arm({user:true,dir:sideOf(event.target)});
    const details=event.target.closest?.('summary')?.parentElement;
    if(details?.open)for(const part of details.children)if(part.tagName!=='SUMMARY'&&!['absolute','fixed'].includes(getComputedStyle(part).position))leaving(part,()=>details.open);
  },true);
  for(const type of ['change','input'])document.addEventListener(type,event=>{if(type==='change'||event.target.type==='search')arm({user:true});},true);
  document.addEventListener('keydown',event=>{if(['Escape','ArrowLeft','ArrowRight'].includes(event.key))arm({user:true});},true);
}
