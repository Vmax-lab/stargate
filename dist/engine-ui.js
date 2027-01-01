// A server drawn the way an engine section is drawn from below: one circle per card, card 0 at the top and on clockwise.
// Solid white is free, dark is in use (with a thin edge when it is mine), a dashed ring could not be read. The same drawing at every size:
// the compute page's first screen, a server's row, a task's row, a task's detail.
import {escapeUI as esc} from './workbench-ui.js';
export function engineHTML(cards,{name='',size='',centre='',numbers=false}={}){
  const pairs=Math.max(1,Math.ceil(cards.length/2));
  return `<span class="engine${size?' '+size:''}"${name?` role="img" aria-label="${esc(name)}"`:' aria-hidden="true"'} data-of="${cards.length}">${cards.map(({state,card='',aim=false},index)=>`<i class="${state}${aim?' aim':''}"${card?` data-card="${esc(card)}"`:''} data-turn="${(index/cards.length).toFixed(4)}" data-pair="${index%pairs}">${numbers?index:''}</i>`).join('')}${centre?`<span class="engine-centre">${centre}</span>`:''}</span>`;
}
// Places go through CSSOM: the portal CSP blocks inline style attributes.
export function placeEngines(root){
  for(const mark of root?.querySelectorAll('.engine>i[data-turn]')||[]){mark.style.setProperty('--turn',mark.dataset.turn);mark.style.setProperty('--pair',mark.dataset.pair);}
  for(const plot of root?.querySelectorAll('.engine[data-of]')||[])plot.style.setProperty('--of',plot.dataset.of);
}
// The cards one task holds, on the server it runs on. Nothing is drawn while it holds none.
export function taskEngine(job,machines,options){
  const count=machines.find(machine=>machine.id===job.machine)?.cards,held=new Set(job.gpuRelease?[]:job.assignedIndices||[]);
  return count&&held.size?engineHTML(Array.from({length:count},(_,index)=>({state:held.has(index)?'held':'idle'})),options):'';
}
