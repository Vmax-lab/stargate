// A horizon with more on it than fits is turned, like the planet it is. Everything on it stands at its own angle round the
// planet's centre and turning changes one angle only, so the marks, the lines and the ground go together; the names go
// along the same circle and stay upright. What has no room is behind the edge; the arrows at both ends say how much is there and what needs a look.
// Along the limb everything is counted in pixels: `at` is the place that stands on top.
import {reducedMotion} from './motion-ui.js';
const clamp=(value,low,high)=>Math.min(high,Math.max(low,value));
// A push with some weight behind it, and a throw that runs out; SLOPE is how fast the throw sets off.
const PUSH='cubic-bezier(.45,.05,.15,1)',THROW='cubic-bezier(.22,.9,.24,1)',SLOPE=.9/.22;
const chevron=path=>`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const turnTo=(at,radius)=>`rotate(${(-at/radius).toFixed(6)}rad)`;

// `size(width)` gives the width the whole of it needs at least (`fit`) and the width it takes once it is turned (`full`).
// The marks of one place are a .sky-place with its stretch (data-from, data-to), how wide its name is (data-need) and
// what is wrong there (data-note); what is not one of the count says so itself (data-apart). The names stand in the same order.
export function turner(view,{size,unit='台',turned=()=>{}}){
  let places=[],stops=[],at=0,radius=1,half=0,edge=0,under=0,roomy=false,shape='',motion=null,hand=null,told='';
  const controls=document.createElement('div');controls.className='sky-turns';controls.dataset.guest='';controls.setAttribute('role','group');controls.setAttribute('aria-label','转动地平线');
  controls.innerHTML=[[-1,'M15 4.5 7.5 12l7.5 7.5'],[1,'m9 4.5 7.5 7.5L9 19.5']].map(([dir,path])=>`<button type="button" class="sky-turn" data-turn="${dir}">${chevron(path)}<span><b></b><small></small></span></button>`).join('')+'<span class="sr-only" role="status"></span>';
  const css=name=>getComputedStyle(view).getPropertyValue(name),layers=()=>view.querySelectorAll('.sky-ground,.resource-arc,.sky-arc,.sky-links');
  const turning=()=>view.classList.contains('turns');

  // Where a name stands while `t` is on top: under its place, lower where the limb slopes so that no end of it meets a mark.
  // One that is far round the planet waits just behind the edge, so that moving the focus to it does not send the page after it.
  function stand(place,t,whole=false){
    const angle=clamp(place.at-t,-edge-place.wide,edge+place.wide)/radius,depth=radius-under-Math.abs(Math.sin(angle))*place.wide*.42,n=value=>whole?Math.round(value):value.toFixed(2);
    return `translate(${n(depth*Math.sin(angle))}px,${n(radius-depth*Math.cos(angle))}px)`;
  }
  function paint(t,whole=false){
    for(const layer of layers())layer.style.transform=turnTo(t,radius);
    for(const place of places)place.label.style.transform=stand(place,t,whole);
    cull(t);
  }
  // What passes the edge loses its name first, then its light; what is behind the edge is not drawn at all. Both go by where it is, not by the
  // clock, so a name comes in with its own stretch. Beside the arrows it has to be gone sooner; half a place is never in sight when the turn has stopped.
  function cull(t){
    const behind=[[],[]];
    for(const place of places){
      const off=Math.abs(place.at-t),over=off+place.wide/2-half-1,near=off-place.wide/2<edge,name=over<0?'':clamp(1-over/(roomy?place.wide/2:26),0,1).toFixed(2),light=over<0?'':clamp(1-over/place.wide,.3,1).toFixed(2);
      if(over>0)behind[place.at<t?0:1].push(place);
      if(place.near!==near){place.near=near;place.marks.style.visibility=near?'':'hidden';}
      if(place.name!==name){place.name=name;place.label.style.opacity=name;place.label.style.pointerEvents=name?'none':'';}
      if(place.light!==light){place.light=light;place.marks.style.opacity=light;}
    }
    tell(behind);
  }
  function tell(behind){
    const texts=behind.map((rows,side)=>{
      const counted=rows.filter(row=>!row.apart),count=counted.length&&`${counted.length} ${unit}`,notes=new Map();for(const {note} of rows)if(note)notes.set(note,(notes.get(note)||0)+1);
      const worry=[...notes].map(([note,count])=>`${count} ${unit}${note}`),lines=[count,...rows.map(row=>row.apart)].filter(Boolean),here=rows.some(row=>row.label.matches('[aria-current=true],[aria-pressed=true]')),way=side?'右':'左';
      return {lines,worry,here,say:lines.length?`向${way}转，那边还有 ${lines.join('、')}${worry.length?'，其中 '+worry.join('、'):''}${here?'，当前选中的也在那边':''}`:`${way}边到头了`};
    }),next=JSON.stringify(texts);
    if(next===told)return;told=next;
    for(const [side,button] of [...controls.querySelectorAll('button')].entries()){
      const {lines:[first,...rest],worry,here,say}=texts[side];
      button.setAttribute('aria-disabled',String(!first));button.setAttribute('aria-label',say);button.querySelector('b').textContent=first||'到头了';
      button.querySelector('small').replaceChildren(...[...rest,...worry].map((text,index)=>Object.assign(document.createElement('span'),{textContent:text,className:index<rest.length?'plain':''})));button.classList.toggle('here',here);
    }
  }
  const now=()=>motion?motion.from+(motion.to-motion.from)*(motion.plays[0].effect.getComputedTiming().progress??1):at;
  function stop(){const t=now();if(motion){const {plays}=motion;motion=null;for(const play of plays)play.cancel();}return t;}
  // The end is written down at once and the way there is played on top of it, by the compositor: a page that is busy
  // drawing does not hold it up. The script only looks who has come round the edge.
  function go(to,{duration,easing=PUSH,by}={}){
    const from=stop(),far=Math.abs(to-from);at=to;paint(to,true);
    if(reducedMotion()||document.hidden||!view.clientWidth||far<.5&&!by){turned();return Promise.resolve();}
    cull(from);
    // The names follow the circle point by point; everything else turns about its centre.
    const path=by?[from,from+by,to]:[from,to],fine=by?path:Array.from({length:17},(_,index)=>from+(to-from)*index/16),low=Math.min(...path)-edge,high=Math.max(...path)+edge;
    const options={duration:duration??clamp(480+far/view.clientWidth*260,560,1300),easing};
    const plays=[...[...layers()].map(layer=>layer.animate(path.map(t=>({transform:turnTo(t,radius)})),options)),
      ...places.filter(place=>place.at+place.wide>low&&place.at-place.wide<high).map(place=>place.label.animate(fine.map(t=>({transform:stand(place,t)})),options))];
    const mine=motion={from,to,plays};
    const look=()=>{if(motion!==mine)return;cull(by?at:now());requestAnimationFrame(look);};requestAnimationFrame(look);
    return plays[0].finished.then(()=>{if(motion===mine){motion=null;cull(at);turned();}},()=>{});
  }
  const nearest=t=>stops.reduce((best,row)=>Math.abs(row.at-t)<Math.abs(best.at-t)?row:best);
  function announce(){const {first,last}=nearest(at),count=end=>places.slice(0,end).filter(place=>!place.apart).length;controls.lastElementChild.textContent=`第 ${count(first)+1} 到 ${count(last+1)} ${unit}，共 ${count()} ${unit}`;}
  // As far as one can see, less one that stays in sight when there are many. At the end the planet gives a little and comes back.
  function step(dir){
    const here=nearest(at),keep=here.last-here.first>2?1:0;
    const next=dir>0?stops.find(row=>row.first>=here.last+1-keep)||stops.at(-1):stops.findLast(row=>row.last<=here.first-1+keep)||stops[0];
    if(next===here){
      void go(here.at,{duration:420,easing:'ease-out',by:dir*Math.min(18,half*.1)});
      controls.querySelector(`[data-turn="${dir}"] b`).animate([{opacity:1},{opacity:1,offset:.7},{opacity:0}],{duration:1600});return;
    }
    void go(next.at);announce();
  }
  function reveal(key){
    const index=places.findIndex(place=>place.key===key);if(!turning()||index<0||hand?.moved)return Promise.resolve();
    const here=nearest(at);if(!hand&&index>=here.first&&index<=here.last)return motion?.plays[0].finished.catch(()=>{})||Promise.resolve();
    hand=null;const fits=stops.filter(row=>index>=row.first&&index<=row.last);
    return go(fits.reduce((best,row)=>Math.abs(row.at-at)<Math.abs(best.at-at)?row:best).at);
  }

  // The planet's surface, slice by slice, as far round as it can be turned (ground-*.webp joins up with itself).
  function ground(){
    const limb=view.querySelector('.resource-limb,.sky-limb'),around=Number(css('--slices'))||12,slice=2*Math.PI/around,first=Math.floor((stops[0].at-edge)/radius/slice+.5),last=Math.min(first+around-1,Math.ceil((stops.at(-1).at+edge)/radius/slice-.5));
    let node=limb.querySelector('.sky-ground');if(!node){node=document.createElement('b');node.className='sky-ground';node.dataset.guest='';limb.append(node);}
    node.replaceChildren(...Array.from({length:last-first+1},(_,index)=>{const part=document.createElement('b');part.style.transform=`rotate(${((first+index)*slice).toFixed(6)}rad)`;return part;}));
  }
  function update(){
    const wide=view.clientWidth;if(!wide)return;
    const marks=[...view.querySelectorAll('.sky-place')],labels=[...view.querySelector('.resource-switch,.sky-names')?.children||[]],{fit,full}=size(wide,marks.length),crowded=marks.length>1&&fit>wide+.5;
    if(crowded!==turning()){view.classList.toggle('turns',crowded);view.toggleAttribute('data-still',crowded);if(crowded)view.append(controls);}
    // Inside its place a mark keeps its distance from the middle; otherwise it stands where its number says.
    for(const node of marks){const middle=crowded?(Number(node.dataset.from)+Number(node.dataset.to))/2:0,scale=crowded?full/wide:1;for(const mark of node.querySelectorAll('[data-x],[data-from]'))for(const name of ['x','from','to'])if(mark.dataset[name]!==undefined)mark.style.setProperty('--'+name,((mark.dataset[name]-middle)*scale).toFixed(5));}
    if(!crowded){
      stop();hand=null;controls.remove();view.querySelector('.sky-ground')?.remove();for(const layer of layers())layer.style.transform='';
      for(const node of [...marks,...labels])for(const name of ['transform','opacity','visibility','pointer-events'])node.style.removeProperty(name);
      places=[];shape='';return;
    }
    const k=Number(css('--k')),inset=parseFloat(css('--inset'))||0,gap=parseFloat(css('--gap'))||0,before=places,was=stops.length?nearest(at):null;
    radius=wide*k;roomy=inset<20;under=parseFloat(css('--under'))||0;view.style.setProperty('--full',full.toFixed(1)+'px');half=radius*Math.asin(Math.min(.98,(wide/2-inset)/radius));edge=radius*Math.asin(Math.min(.98,(innerWidth/2+70)/radius));
    // Where two or three are seen at a time, what is left over between them is shared out: below the limb the names stand closer than their places do.
    const rooms=marks.map(node=>Math.max((node.dataset.to-node.dataset.from)*full,(Number(node.dataset.need)||0)+gap)),most=Math.max(...rooms),seen=Math.floor(2*half/most),share=seen&&seen<4?Math.min(1.2,2*half/(seen*most)):1;
    let end=0;places=marks.map((node,index)=>{const room=rooms[index]*share,place={key:node.dataset.key,marks:node,label:labels[index],note:node.dataset.note||'',apart:node.dataset.apart||'',wide:room,at:end+room/2};end+=room;return place;});
    for(const place of places){place.marks.style.transform=`rotate(${(place.at/radius).toFixed(6)}rad)`;place.label.style.setProperty('--g',place.wide.toFixed(1)+'px');}
    const next=JSON.stringify([wide,innerWidth,k,places.map(place=>[place.key,place.wide])]);
    if(next!==shape){
      const first=!shape;shape=next;stops=[];
      for(let index=0;index<places.length;index++){
        let last=index;const left=places[index].at-places[index].wide/2;while(last+1<places.length&&places[last+1].at+places[last+1].wide/2-left<=2*half+1)last++;
        stops.push({first:index,last,at:(left+places[last].at+places[last].wide/2)/2});if(last===places.length-1)break;
      }
      // What was in sight stays in sight when the window or the number of servers changes, the chosen one before all others.
      const chosen=places.findIndex(place=>place.label.matches('[aria-current=true],[aria-pressed=true]')),find=key=>places.findIndex(place=>place.key===key),old=before[was?.first];
      if(hand&&old){const same=find(old.key),by=same<0?0:places[same].at-old.at;hand.start+=by;hand.t+=by;}
      else{
        stop();const seen=was&&before.slice(was.first,was.last+1).map(place=>place.key),from=first?-1:find(seen.find(key=>find(key)>=0)),holds=row=>chosen<0||!first&&!seen.includes(places[chosen].key)||chosen>=row.first&&chosen<=row.last;
        at=(stops.find(row=>row.first>=from&&holds(row))||stops.find(holds)||stops.at(-1)).at;
      }
      ground();
    }
    for(const place of places)place.marks.style.setProperty('--late',clamp((place.at-at)/wide,-.5,.5).toFixed(3));
    if(hand?.moved)paint(hand.t);else if(motion){paint(at,true);cull(now());}else paint(at,true);
  }

  // Taken by hand. Up and down still scrolls the page (touch-action), and what was a pull is not a press; nor is one that
  // stops it in full glide. With only `left` (up to 24px) to go it is as good as standing, and a press is a press.
  const past=t=>{const low=stops[0].at,high=stops.at(-1).at,over=t<low?t-low:t>high?t-high:0,most=Math.min(110,half*.5);return over?t-over+Math.sign(over)*most*(1-1/(Math.abs(over)*.55/most+1)):t;};
  view.addEventListener('pointerdown',event=>{
    if(!turning()||!event.isPrimary||event.button!==0||event.target.closest('.sky-turns'))return;
    const to=motion?.to,t=at=stop(),left=to===undefined?0:Math.max(1,Math.abs(to-t));if(left)paint(t);
    hand={id:event.pointerId,x:event.clientX,start:t,t,left,moved:false,seen:[{x:event.clientX,time:event.timeStamp}]};
  });
  view.addEventListener('pointermove',event=>{
    if(!hand||event.pointerId!==hand.id)return;const gone=event.clientX-hand.x;
    if(!hand.moved){if(Math.abs(gone)<6)return;hand.moved=true;hand.x=event.clientX;view.classList.add('held');view.setPointerCapture(event.pointerId);return;}
    hand.seen.push({x:event.clientX,time:event.timeStamp});while(hand.seen.length>2&&event.timeStamp-hand.seen[0].time>90)hand.seen.shift();
    hand.t=past(hand.start-gone);if(!hand.frame)hand.frame=requestAnimationFrame(()=>{if(!hand)return;hand.frame=0;paint(hand.t);turned();});
  });
  const letGo=(event,thrown)=>{
    if(!hand||event.pointerId!==hand.id)return;const {t,moved,left,seen}=hand;cancelAnimationFrame(hand.frame);hand=null;view.classList.remove('held');at=t;
    if(!moved&&!left)return;
    // The click that comes after it belongs to the pull.
    if(moved||left>24){const swallow=click=>{click.stopPropagation();click.preventDefault();};addEventListener('click',swallow,{capture:true,once:true});setTimeout(()=>removeEventListener('click',swallow,true),60);}
    const first=seen[0],last=seen.at(-1),speed=thrown&&moved&&event.timeStamp-last.time<70&&last.time>first.time?(first.x-last.x)/(last.time-first.time):0,start=nearest(t);
    let end=nearest(t+speed*280);if(Math.abs(speed)>.35&&end===start&&(end.at-t)*speed<=0)end=stops[clamp(stops.indexOf(start)+Math.sign(speed),0,stops.length-1)];
    const way=end.at-t;void go(end.at,{easing:THROW,duration:Math.abs(speed)>.1&&way*speed>0?clamp(SLOPE*Math.abs(way/speed),360,1200):460});announce();
  };
  view.addEventListener('pointerup',event=>letGo(event,true));view.addEventListener('pointercancel',event=>letGo(event,false));
  view.addEventListener('dragstart',event=>{if(turning())event.preventDefault();});
  controls.addEventListener('click',event=>{const button=event.target.closest('[data-turn]');if(button)step(Number(button.dataset.turn));});
  view.addEventListener('focusin',event=>{const place=places.find(row=>row.label.contains(event.target));if(place&&!hand)void reveal(place.key);});
  view.addEventListener('keydown',event=>{
    const dir={ArrowLeft:-1,ArrowRight:1,Home:-Infinity,End:Infinity}[event.key];if(!dir||!turning()||event.altKey||event.ctrlKey||event.metaKey)return;
    const index=places.findIndex(place=>place.label.contains(event.target));
    if(index>=0&&places[index].label.matches('button')){event.preventDefault();places[clamp(index+dir,0,places.length-1)].label.focus({preventScroll:true});}
    else if(event.target.closest('.sky-turn')&&Number.isFinite(dir)){event.preventDefault();step(dir);}
  });
  if(globalThis.ResizeObserver)new ResizeObserver(update).observe(view);
  // Where the place stands that would be at x (-.5 to .5) if everything fitted: pixels along the limb, and the limb's radius.
  const along=x=>places[clamp(Math.round((x+.5)*places.length-.5),0,places.length-1)].at;
  return {update,reveal,get turned(){return turning()?{radius,along}:null;}};
}
