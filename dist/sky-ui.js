// The sky the pages share (sky.css): the planet's limb with what this page counts standing on it. A mark says how things
// are, the words beside it say how many. x runs from -.5 at the left end of the limb to .5 at the right.
export const skyBand=(marks='')=>`<div class="sky-limb" aria-hidden="true"></div><div class="sky-arc rise" aria-hidden="true">${marks}</div>`;
export const skyMark=(state,x,key)=>`<i class="${state}" data-key="${key}" data-x="${x.toFixed(4)}"></i>`;
// Marks around x, closer together the more there are, never wider than `room`.
export function skyGroup(marks,x,room,gap=.012){
  const step=marks.length>1?Math.min(gap,room/(marks.length-1)):0;
  return marks.map(([state,key],index)=>skyMark(state,x+(index-(marks.length-1)/2)*step,key)).join('');
}
// Places side by side on the limb, each with its name under it. `at` says where each stands, for the lines between them.
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const SKY_PLACES=`${skyBand()}<svg class="sky-links" aria-hidden="true"></svg><ul class="sky-names" aria-hidden="true"></ul>`;
export function showPlaces(view,rows,patch){
  const at=new Map(rows.map(({key},index)=>[key,(index+.5)/rows.length-.5]));
  view.classList.toggle('many',rows.length>6);
  patch(view.querySelector('.sky-arc'),rows.map(({key,state,count=1})=>count>1?skyGroup(Array.from({length:Math.min(count,6)},(_,index)=>[state,key+index]),at.get(key),.6/rows.length):skyMark(state,at.get(key),key)).join(''));
  patch(view.querySelector('.sky-names'),rows.map(({key,name,note=''})=>`<li data-key="${esc(key)}" data-x="${at.get(key).toFixed(4)}" data-w="${(1/rows.length).toFixed(4)}" title="${esc(name)}"><span>${esc(String(name).replace(/^amax-/,''))}</span>${note?`<small>${esc(note)}</small>`:''}</li>`).join(''));
  placeSky(view);return at;
}
// A stretch of the limb itself, lit from one place to another.
export const skySpan=(state,from,to,key)=>`<b class="sky-span ${state}" data-key="${key}" data-from="${from.toFixed(4)}" data-to="${to.toFixed(4)}"></b>`;
// Places go through CSSOM: the portal CSP blocks inline style attributes.
export function placeSky(view){for(const node of view?.querySelectorAll('[data-x],[data-from]')||[])for(const name of ['x','from','to','w'])if(node.dataset[name]!==undefined)node.style.setProperty('--'+name,node.dataset[name]);}
// Lines over the limb from one place to another: drawn as far as they are known to have come, dotted for the rest, and
// dotted all the way when that is not known. Drawn in pixels, so they are drawn again when the page changes its width.
const drawn=new WeakMap(),widths=globalThis.ResizeObserver&&new ResizeObserver(rows=>{for(const {target} of rows)drawLinks(target);});
function drawLinks(view){
  const wide=view.clientWidth,k=Number(getComputedStyle(view).getPropertyValue('--k')),svg=view.querySelector('.sky-links');if(!wide||!k||!svg)return;
  const fall=x=>(x*x/(2*k)+x**4/(8*k**3))*wide,n=value=>value.toFixed(1);
  svg.innerHTML=drawn.get(view).map(({from,to,share,state})=>{
    const x0=(from+.5)*wide,x2=(to+.5)*wide,y0=fall(from),y2=fall(to),lift=Math.min(wide<600?30:58,12+Math.abs(x2-x0)*.18),cx=(x0+x2)/2,cy=2*(fall((from+to)/2)-lift)-(y0+y2)/2;
    const at=(a,b)=>[(1-a)*(1-b)*x0+(a+b-2*a*b)*cx+a*b*x2,(1-a)*(1-b)*y0+(a+b-2*a*b)*cy+a*b*y2].map(n).join(' '),part=(name,a,b)=>`<path class="${name}" d="M${at(a,a)}Q${at(a,b)} ${at(b,b)}"/>`;
    return `<g class="${state}">${share===null?part('ahead',0,1):(share<1?part('ahead',share,1):'')+(share>0?part('come',0,share):'')+(share<1?`<path class="head" d="M${at(share,share)}h0"/>`:'')}</g>`;
  }).join('');
}
export function linkSky(view,links){if(!drawn.has(view))widths?.observe(view);drawn.set(view,links);drawLinks(view);}
// The beams rise again on each visit, never on a refresh.
globalThis.document?.addEventListener('gpuq-route-entered',event=>{for(const arc of document.querySelectorAll(`[data-page="${CSS.escape(event.detail?.next||'')}"] .sky-arc`)){arc.classList.remove('rise');arc.getBoundingClientRect();arc.classList.add('rise');}});

// Decorative, approximate readings; no external service or network request.
export function skyReading(date=new Date()){
  const days=864e5,phase=((date.getTime()-Date.UTC(2000,0,6,18,14))/(29.530588853*days)%1+1)%1;
  const moon=phase<.03||phase>.97?'新月':phase<.22?'蛾眉月':phase<.28?'上弦月':phase<.47?'盈凸月':phase<.53?'满月':phase<.72?'亏凸月':phase<.78?'下弦月':'残月';
  const k=Math.cos(2*Math.PI*phase),wax=phase<.5,path=`M0,-6 A6,6 0 0 ${wax?1:0} 0,6 A${Math.max(.001,Math.abs(k)*6)},6 0 0 ${wax?(k>0?0:1):(k>0?1:0)} 0,-6`;
  const epoch=Date.UTC(2026,10,15),period=780*days,window=epoch+Math.max(0,Math.ceil((date.getTime()-epoch)/period))*period;
  const marsDays=Math.max(0,Math.ceil((window-date.getTime())/days));
  return {utc:date.toISOString().slice(11,19)+' UTC',moon,path,marsDays,mars:`火星窗口 ≈ ${marsDays} 天`};
}
