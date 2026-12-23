// How a page changes shape. Before anything changes, arm() notes where everything stands; one frame later every element
// that is still there slides from its old place to its new one, what is new comes in and what is gone goes out. The
// change itself is immediate: only `translate` and `opacity` play on top of it, so a new click, a refresh or a second
// change can come at any moment and the movement carries on from where it is.
// Two lines of words never cross: what goes has faded before anything moves, what comes waits until its place is clear,
// and a row that overtakes others goes out in one place and comes in at the other.
import {reducedMotion} from './motion-ui.js';
const curve=(x1,y1,x2,y2)=>{
  const steps=Array.from({length:81},(_,index)=>{const t=index/80,u=1-t,on=(a,b)=>3*u*u*t*a+3*u*t*t*b+t*t*t;return [on(x1,x2),on(y1,y2)];});
  return {css:`cubic-bezier(${x1},${y1},${x2},${y2})`,when:done=>steps.find(([,y])=>y>=done)?.[0]??1};
};
// MOVE sets off gently and settles slowly; GLIDE takes over from a movement that is already under way.
const MOVE=curve(.4,.05,.12,1),GLIDE=curve(.32,.72,0,1),OUT='cubic-bezier(.2,.7,.2,1)',EXIT=120;
const ROOTS='#main-content,dialog[open],.jr-drawer,.jr-sheet',SKIP='svg,script,style,template,.xterm,.resource-arc,.resource-strip,.roll,.ghosts,[data-still]';
const flights=new Map(),folding=new Map(),exits=new Set(),NONE={x:0,y:0};
let armed=null,quietUntil=0;
const still=()=>reducedMotion()||document.hidden||performance.now()<quietUntil;
const left=flight=>1-(flight.motion.effect?.getComputedTiming().progress??1);

// Where everything visible stands: laid out (x, y: without our own movement) and as seen (vx, vy).
function measure(roots,asleep){
  const boxes=new Map(),high=innerHeight,page=document.scrollingElement;boxes.asleep=asleep||new Set();boxes.scrolls=new Map();
  const note=area=>{const x=area.scrollLeft,y=area.scrollTop;if(x||y)boxes.scrolls.set(area,{x,y});};note(page);
  const walk=(parent,above,flyX,flyY)=>{
    for(const el of parent.children){
      // What a closed section holds has a size too, but nobody sees it.
      if(el.matches(SKIP)||parent.tagName==='DETAILS'&&!parent.open&&el.tagName!=='SUMMARY')continue;
      const r=el.getBoundingClientRect();
      if(!r.width&&!r.height){if(el.childElementCount&&getComputedStyle(el).display==='contents')walk(el,above,flyX,flyY);continue;}
      const flight=flights.get(el),rest=flight?left(flight):0,x=flyX+(flight?flight.x*rest:0),y=flyY+(flight?flight.y*rest:0);
      const far=r.bottom<-high/5||r.top>high*1.2;
      boxes.set(el,{x:r.left-x,y:r.top-y,w:r.width,h:r.height,vx:r.left,vy:r.top,far,above,n:boxes.size});
      note(el);
      if(asleep?asleep.has(el):onWay(el)){boxes.asleep.add(el);continue;}
      if(!far)walk(el,el,x,y);
    }
  };
  // A sheet that is itself on its way in or out carries everything along; nothing inside it is measured meanwhile.
  boxes.roots=roots.filter(root=>root.id==='main-content'||!root.getAnimations().some(motion=>motion.playState==='running'));
  for(const root of boxes.roots){note(root);walk(root,root,0,0);}
  return boxes;
}
function fly(el,x,y,options,from){
  const enter=from!==undefined;flights.get(el)?.motion.cancel();
  const motion=el.animate([{translate:`${x}px ${y}px`,...(enter?{opacity:from}:{})},{translate:'0px 0px',...(enter?{opacity:1}:{})}],{fill:'backwards',...options}),flight={x,y,motion,enter};
  flights.set(el,flight);
  const done=()=>{if(flights.get(el)===flight){flights.delete(el);el.style.removeProperty('overflow');}};
  motion.finished.then(done,done);return motion;
}
// How far sideways, going by the end that moved less: what is set flush right and grows does not travel.
const step=(from,to,was,is)=>{const start=from-to,end=start+was-is;return start*end<=0?0:Math.abs(start)<Math.abs(end)?start:end;};
// Someone else is moving this element right now (a page coming in, a drawer): that is not a change of place.
const driven=el=>el.getAnimations().some(motion=>motion!==flights.get(el)?.motion&&motion.playState==='running'&&(motion.transitionProperty||'transform')==='transform');

export function arm({user=false,dir=0}={}){
  if(still())return;
  if(armed){armed.user||=user;armed.dir||=dir;return;}
  const roots=[...document.querySelectorAll(ROOTS)];
  const boxes=measure(roots),areas=(flights.size?[...boxes.scrolls]:[]).filter(([area,at])=>at.y&&!roots.includes(area)&&(area.style.overflowAnchor||getComputedStyle(area).overflowAnchor!=='none'));
  for(const [area] of areas)area.style.overflowAnchor='none';
  armed={roots,moving:flights.size>0,boxes,areas,ghosts:[],renewed:new Set(),own:new Map(),user,dir};
  requestAnimationFrame(play);
}
const scroller=el=>{for(let at=el.parentElement;at&&at!==document.body;at=at.parentElement)if(at.scrollHeight>at.clientHeight&&/auto|scroll/.test(getComputedStyle(at).overflowY))return at;return document.scrollingElement;};
const pinned=el=>['fixed','sticky'].includes(getComputedStyle(el).position);
// How far up the first thing that stood in view in this area has gone inside it.
function risen(area,was,now){
  const old=was.get(area),{top,bottom}=area===document.scrollingElement?{top:document.querySelector('#app-topbar')?.offsetHeight||0,bottom:innerHeight}:old?{top:old.vy,bottom:old.vy+old.h}:area.getBoundingClientRect(),homes=new Map();
  for(const [el,a] of was){
    const b=now.get(el);if(!b||a.far||a.vy<top||a.vy>=bottom||!area.contains(el)||el===area||pinned(el))continue;
    if(!homes.has(a.above))homes.set(a.above,scroller(el));if(homes.get(a.above)===area)return a.y-b.y-(old&&now.has(area)?old.y-now.get(area).y:0);
  }
}
// Where the page itself takes the reader counts as movement: what `run` scrolls, around `el` or in it, is slid over.
export function onPurpose(el,run){
  if(!armed)return run();
  const before=[];for(let at=el;at;at=at.parentElement)before.push([at,at.scrollLeft,at.scrollTop]);
  try{return run();}finally{for(const [at,left,top] of before){const x=at.scrollLeft-left,y=at.scrollTop-top,so=armed?.own.get(at)||NONE;if(x||y)armed?.own.set(at,{x:so.x+x,y:so.y+y});}}
}
// Where someone scrolled between the two looks is no movement: everything counts as having stood where it was taken to.
function scrolled(was,now){
  const by=new Map(),page=document.scrollingElement;
  for(const area of new Set([...was.boxes.scrolls.keys(),...now.scrolls.keys()])){
    if(!area.isConnected||area!==page&&!was.boxes.has(area)&&!was.boxes.roots.includes(area))continue;
    const a=was.boxes.scrolls.get(area)||NONE,b=now.scrolls.get(area)||NONE,own=was.own.get(area)||NONE;
    // Not when the page went there itself, or the end of the list came up because there is less in it now.
    let x=b.x-a.x,y=b.y-a.y;
    if(Math.abs(b.x-Math.min(a.x+own.x,area.scrollWidth-area.clientWidth))<=1)x=0;
    if(Math.abs(b.y-Math.min(a.y+own.y,area.scrollHeight-area.clientHeight))<=1)y=0;
    // The browser may have kept someone's place as well, so how far they went is seen on what they had before them.
    else{y=risen(area,was.boxes,now)??y;if(Math.abs(y-own.y)<=1)y=0;}
    if(x||y)by.set(area,{x,y});
  }
  if(!by.size)return;
  // What is pinned goes along only as far as it really went.
  const went=new Map(),within=el=>{const own=by.get(el)||NONE,out=carry(el);return {x:own.x+out.x,y:own.y+out.y};};
  const part=(whole,real,stuck)=>!stuck&&Math.abs(real)>=.5?whole:whole>0?Math.max(0,Math.min(real,whole)):Math.min(0,Math.max(real,whole));
  const carry=el=>{
    if(went.has(el))return went.get(el);
    const a=was.boxes.get(el),b=now.get(el);let out=a?within(a.above):el.id==='main-content'?by.get(page)||NONE:NONE;
    if(a&&b&&(out.x||out.y)){const stuck=pinned(el);out={x:part(out.x,a.x-b.x,stuck),y:part(out.y,a.y-b.y,stuck)};}
    went.set(el,out);return out;
  };
  for(const el of was.boxes.keys())carry(el);
  for(const [el,{x,y}] of went){const a=was.boxes.get(el);if(a&&(x||y))was.boxes.set(el,{...a,x:a.x-x,y:a.y-y,vx:a.vx-x,vy:a.vy-y});}
  for(const ghost of was.ghosts)ghost.box=was.boxes.get(ghost.el)||ghost.box;
}
// Someone reading further down keeps their place when something above grows or goes: the first thing in view stays where it
// is. The browser does this by itself, but gives up while anything is on its way; then it is done here.
function hold(was,now){
  let held=false;
  for(const [area,at] of was.areas){
    // Someone may have been taken elsewhere on purpose meanwhile.
    if(!area.isConnected||area.scrollTop!==at.y)continue;
    const up=risen(area,was.boxes,now)||0;if(Math.abs(up)>.5){area.scrollBy({top:-up,behavior:'instant'});held=true;}
  }
  return held;
}
// Reads places, or scrolls to one, as if everything around `el` had already come to rest.
export function settled(el,run){
  const moving=[];for(let at=el;at;at=at.parentElement)if(at.getAnimations?.().length)moving.push(at);
  const own=moving.flatMap(at=>['translate','transform'].map(name=>[at.style,name,at.style.getPropertyValue(name)]));
  for(const [style,name] of own)style.setProperty(name,'none','important');
  try{return run(el);}finally{for(const [style,name,value] of own){style.removeProperty(name);if(value)style.setProperty(name,value);}}
}
export const bring=(el,options)=>{if(el)settled(el,()=>onPurpose(el,()=>el.scrollIntoView(options)));};
// For a moment nothing slides: the whole page is about to be exchanged, and that has its own movement.
const release=was=>{for(const [area] of was.areas)if(!armed?.areas.some(([other])=>other===area))area.style.removeProperty('overflow-anchor');};
export function quiet(){const was=armed;armed=null;if(was)release(was);quietUntil=performance.now()+40;for(const {motion} of [...flights.values()])motion.cancel();}
// A block on its way in with its page carries its rows along; until it is there, nothing inside it moves by itself.
const carriers=new WeakMap();
export const carried=(block,motion)=>carriers.set(block,motion);
const onWay=el=>{const motion=carriers.get(el);return motion?.playState==='running'&&(motion.effect.getComputedTiming().progress??0)<.5;};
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
function gone(ghost,now,was,pace){
  const {el,box,clone,shut,anchor,host}=ghost,fold=el.matches('.fold'),layer=document.createElement('div');layer.className='ghosts';layer.setAttribute('aria-hidden','true');
  const base=host?host.getBoundingClientRect():{left:-scrollX,top:-scrollY},sx=host?host.scrollLeft-host.clientLeft:0,sy=host?host.scrollTop-host.clientTop:0;
  Object.assign(layer.style,{width:(host||document.documentElement).scrollWidth+'px',height:(host||document.documentElement).scrollHeight+'px'});
  Object.assign(clone.style,{position:'absolute',margin:'0',right:'auto',bottom:'auto',width:box.w+'px',height:box.h+'px',left:box.vx-base.left+sx+'px',top:box.vy-shut-base.top+sy+'px'});
  layer.append(clone);(host||document.body).append(layer);const ends=[];
  if(fold){
    // An opened section is drawn up again under whatever it hangs from, at the pace of what closes up below it.
    const a=was.boxes.get(anchor),b=now.get(anchor),dx=a&&b?b.x-a.vx:0,dy=a&&b?b.y-a.vy:0,options={...pace,fill:'both'};
    clone.style.overflow='clip';const inner=clone.firstElementChild,motion=clone.animate([{translate:`0px ${shut}px`},{translate:`${dx}px ${dy-box.h}px`}],options);
    inner?.animate([{translate:`0px ${-shut}px`},{translate:`0px ${box.h}px`}],options);
    folding.set(el.dataset.fold,{layer,anchor,open:()=>shut+(-box.h-shut)*(motion.effect.getComputedTiming().progress??1)});ends.push(motion);
  }else ends.push(clone.animate([{translate:'0px 0px',opacity:getComputedStyle(clone).opacity},{translate:was.dir?`${was.dir*-20}px 0px`:'0px -5px',opacity:0}],{duration:EXIT,easing:'cubic-bezier(.3,0,.7,1)',fill:'forwards'}));
  if(!fold)exits.add(ends[0]);
  const done=()=>{layer.remove();exits.delete(ends[0]);if(folding.get(el.dataset.fold)?.layer===layer)folding.delete(el.dataset.fold);};
  Promise.all(ends.map(motion=>motion.finished)).then(done,done);
}
// The rows that overtake others, or wrap to another line: all but the longest run that keeps its order.
function overtaking(now,was){
  const rows=new Map(),out=new Set();
  for(const [el,b] of now){
    const a=was.boxes.get(el);if(!a||a.above!==b.above||a.far&&b.far)continue;
    if(Math.abs(a.x-b.x)>b.w/2&&Math.abs(a.y-b.y)>b.h/2)out.add(el);
    else if(rows.has(b.above))rows.get(b.above).push([el,a.n]);else rows.set(b.above,[[el,a.n]]);
  }
  for(const list of rows.values()){
    if(list.every(([,n],index)=>!index||list[index-1][1]<n))continue;
    const ends=[],before=[];
    for(const [index,[,n]] of list.entries()){let at=ends.findIndex(end=>list[end][1]>n);if(at<0)at=ends.length;before[index]=at?ends[at-1]:-1;ends[at]=index;}
    const keep=new Set();for(let at=ends.at(-1)??-1;at>=0;at=before[at])keep.add(at);
    for(const [index,[el]] of list.entries())if(!keep.has(index))out.add(el);
  }
  return out;
}
function play(){
  const was=armed;armed=null;if(!was)return;
  requestAnimationFrame(()=>release(was));
  if(still())return;
  const roots=was.roots.filter(root=>root.isConnected);let now=measure(roots,was.boxes.asleep);
  scrolled(was,now);
  if(was.areas.length&&!overtaking(now,was).size&&hold(was,now))now=measure(roots,was.boxes.asleep);
  const known=new Set(now.roots.filter(root=>was.boxes.roots.includes(root))),fresh=[],shift=new Map();
  // Sections that were only hidden can still have their picture taken.
  for(const [el,box] of was.boxes)if(!now.has(el)&&el.hidden&&el.isConnected&&now.has(box.above)){armed=was;el.hidden=false;for(const motion of el.getAnimations({subtree:true}))motion.finish?.();leaving(el);el.hidden=true;armed=null;}
  const ghosts=was.ghosts.filter(ghost=>!ghost.stays?.()),jumps=overtaking(now,was);
  // What changed its place by itself, not just along with what it stands in.
  let reach=0;
  for(const [el,b] of now){
    const a=was.boxes.get(el),above=shift.get(b.above)||NONE;
    if(!a){shift.set(el,above);const box=was.boxes.get(b.above);if(known.has(b.above)||box&&!box.far)fresh.push(el);continue;}
    const x=step(a.x,b.x,a.w,b.w),y=a.y-b.y;
    if(Math.abs(x-above.x)>.5||Math.abs(y-above.y)>.5){if(!driven(el))reach=Math.max(reach,Math.abs(x-above.x),Math.abs(y-above.y));}
    shift.set(el,{x,y});
  }
  for(const el of jumps){
    const box=was.boxes.get(el);if(ghosts.length>13||box.vy>innerHeight||box.vy+box.h<0)continue;
    const clone=picture(el);if(clone)ghosts.push({el,box,clone,shut:0,host:el.closest('dialog,.jr-drawer,.jr-sheet')});
  }
  for(const {el,box} of ghosts)if(el.matches('.fold'))reach=Math.max(reach,box.h);
  // Something new among rows that are still on their way: they are taken over too, so that it can wait for them.
  if(!reach&&flights.size&&(fresh.length||jumps.size))reach=1;
  // A section that opens again under another row does not carry on from where it was: the old one fades, the new one is drawn out.
  let elsewhere=false;
  for(const el of fresh){
    const old=el.matches('.fold')&&folding.get(el.dataset.fold);if(!old||old.anchor===el.previousElementSibling)continue;
    elsewhere=true;folding.delete(el.dataset.fold);const motion=old.layer.animate([{opacity:1},{opacity:0}],{duration:EXIT,fill:'forwards'});
    exits.add(motion);motion.finished.finally(()=>{exits.delete(motion);old.layer.remove();}).catch(()=>{});
  }
  // A movement under way is taken over at once; otherwise what goes has the first moment to itself.
  const way=was.moving&&!elsewhere?GLIDE:MOVE,wait=elsewhere||!was.moving&&ghosts.some(({el})=>!el.matches('.fold'))?EXIT-30:0,pace={duration:Math.round(Math.min(640,420+Math.min(reach,innerHeight)*.3)),delay:wait,easing:way.css};
  const high=innerHeight*1.2,limit=v=>Math.max(-high,Math.min(high,v)),movers=[],coming=[],sums=new Map();
  if(reach){
    for(const [el,b] of now){
      const a=was.boxes.get(el),up=sums.get(b.above)===undefined?NONE:sums.get(b.above);
      if(jumps.has(el)||!up){flights.get(el)?.motion.cancel();sums.set(el,null);continue;}
      if(!a){sums.set(el,up);continue;}
      const x=limit(step(a.vx,b.x,a.w,b.w)),y=limit(a.vy-b.y),mine={x:x-up.x,y:y-up.y},moves=(Math.abs(mine.x)>.5||Math.abs(mine.y)>.5)&&!(a.far&&b.far);
      if(moves&&driven(el)){sums.set(el,{x,y});continue;}
      // Still on its way in, and its place has not changed: let it finish. Otherwise it comes in at its new place.
      const flight=flights.get(el),place=shift.get(el),above=shift.get(b.above)||NONE;
      if(flight?.enter&&Math.abs(place.x-above.x)<.5&&Math.abs(place.y-above.y)<.5){sums.set(el,{x,y});coming.push([el,b,flight]);continue;}
      // Hardly to be seen yet, and pushed on by something newer: it comes in again at its new place.
      if(moves&&flight?.enter&&+getComputedStyle(el).opacity<.4){flight.motion.cancel();sums.set(el,null);fresh.push(el);continue;}
      if(moves){fly(el,mine.x,mine.y,pace,flight?.enter?+getComputedStyle(el).opacity:undefined);sums.set(el,{x,y});if(Math.abs(x)>1||Math.abs(y)>1)movers.push({el,x:b.x,y:b.y,w:b.w,h:b.h,dx:x,dy:y});}
      else{flights.get(el)?.motion.cancel();sums.set(el,up);}
    }
  }
  for(const ghost of ghosts)gone(ghost,now,was,pace);
  // What is still fading, from this change or the one before it.
  const fading=Math.max(0,...[...exits].map(motion=>EXIT-10-(motion.currentTime||0)));
  // How long until nothing that moves still stands on this place, which may itself be carried along. Rows have some air above and below their words.
  const off=(from,size,by,start,length)=>by>0?(start+length-from)/by:by<0?(from+size-start)/-by:Infinity,apart=(a,size,start,length)=>a>=start+length?1:a+size<=start?-1:0;
  const clear=(el,box)=>{
    let part=0;const carry=sums.get(now.get(el)?.above)||NONE,air=h=>Math.min(14,h*.2),y=box.y+air(box.h),h=box.h-2*air(box.h);
    for(const row of movers){
      const ry=row.y+air(row.h),rh=row.h-2*air(row.h),dx=row.dx-carry.x,dy=row.dy-carry.y,sideways=apart(row.x,row.w,box.x,box.w),upright=apart(ry,rh,y,h);
      if(sideways&&sideways===apart(row.x+dx,row.w,box.x,box.w)||upright&&upright===apart(ry+dy,rh,y,h)||row.el.contains(el))continue;
      const done=Math.min(...[off(row.x+dx,row.w,-dx,box.x,box.w),off(ry+dy,rh,-dy,y,h)].filter(value=>value>0&&value<=1),2);
      if(done>part&&done<=1)part=done;
    }
    return Math.max(fading,part?wait+pace.duration*way.when(part):0);
  };
  // What had only just begun to come in waits again if something now has to pass over its place.
  for(const [el,box,{x,y,motion}] of coming){const wait=clear(el,box);if(wait>fading&&+getComputedStyle(el).opacity<.2)fly(el,x,y,{duration:motion.effect.getTiming().duration,delay:Math.round(wait),easing:OUT},0);}
  let order=0;
  for(const el of [...fresh,...jumps]){
    const box=now.get(el);
    if(box.y>innerHeight||box.y+box.h<0||order>24||['absolute','fixed'].includes(getComputedStyle(el).position))continue;
    if(el.matches('.fold')){
      const old=folding.get(el.dataset.fold),from=old?old.open():-box.h;old?.layer.remove();folding.delete(el.dataset.fold);
      // The row it hangs from may be moving too: the section goes along with it.
      const lead=flights.get(el.previousElementSibling),along=lead&&!lead.enter?lead:NONE;
      el.style.overflow='clip';fly(el,along.x,from+along.y,pace);if(el.firstElementChild)fly(el.firstElementChild,0,-from,pace);continue;
    }
    fly(el,was.dir*30,was.dir?0:el.closest('[data-hangs]')?-12:12,{duration:440,delay:Math.round(clear(el,box)+Math.min(order++,10)*26),easing:OUT},0);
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
// Said just before a section is folded away: its content gets a way out.
export function shutting(details){for(const part of details.children)if(part.tagName!=='SUMMARY'&&!['absolute','fixed'].includes(getComputedStyle(part).position))leaving(part,()=>details.open);}
export function installFlow(){
  document.addEventListener('click',event=>{
    arm({user:true,dir:sideOf(event.target)});
    const details=event.target.closest?.('summary')?.parentElement;
    if(details?.open)shutting(details);
  },true);
  for(const type of ['change','input'])document.addEventListener(type,event=>{if(type==='change'||event.target.type==='search')arm({user:true});},true);
  document.addEventListener('keydown',event=>{if(['Escape','ArrowLeft','ArrowRight'].includes(event.key))arm({user:true});},true);
}
