// The sky the pages share (sky.css): the planet's limb with what this page counts standing on it. A mark says how things
// are, the words beside it say how many. x runs from -.5 at the left end of the limb to .5 at the right.
export const SKY_BAND='<div class="sky-limb" aria-hidden="true"></div><div class="sky-arc rise" aria-hidden="true"></div>';
export const skyMark=(state,x,key)=>`<i class="${state}" data-key="${key}" data-x="${x.toFixed(4)}"></i>`;
// Marks around x, closer together the more there are, never wider than `room`.
export function skyGroup(marks,x,room,gap=.012){
  const step=marks.length>1?Math.min(gap,room/(marks.length-1)):0;
  return marks.map(([state,key],index)=>skyMark(state,x+(index-(marks.length-1)/2)*step,key)).join('');
}
// Places go through CSSOM: the portal CSP blocks inline style attributes.
export function placeSky(view){for(const node of view.querySelectorAll('[data-x]'))node.style.setProperty('--x',node.dataset.x);}
// The beams rise again on each visit, never on a refresh.
document.addEventListener('gpuq-route-entered',event=>{for(const arc of document.querySelectorAll(`[data-page="${CSS.escape(event.detail?.next||'')}"] .sky-arc`)){arc.classList.remove('rise');arc.getBoundingClientRect();arc.classList.add('rise');}});

// Decorative, approximate readings; no external service or network request.
export function skyReading(date=new Date()){
  const days=864e5,phase=((date.getTime()-Date.UTC(2000,0,6,18,14))/(29.530588853*days)%1+1)%1;
  const moon=phase<.03||phase>.97?'新月':phase<.22?'蛾眉月':phase<.28?'上弦月':phase<.47?'盈凸月':phase<.53?'满月':phase<.72?'亏凸月':phase<.78?'下弦月':'残月';
  const k=Math.cos(2*Math.PI*phase),wax=phase<.5,path=`M0,-6 A6,6 0 0 ${wax?1:0} 0,6 A${Math.max(.001,Math.abs(k)*6)},6 0 0 ${wax?(k>0?0:1):(k>0?1:0)} 0,-6`;
  const epoch=Date.UTC(2026,10,15),period=780*days,window=epoch+Math.max(0,Math.ceil((date.getTime()-epoch)/period))*period;
  const marsDays=Math.max(0,Math.ceil((window-date.getTime())/days));
  return {utc:date.toISOString().slice(11,19)+' UTC',moon,path,marsDays,mars:`火星窗口 ≈ ${marsDays} 天`};
}
