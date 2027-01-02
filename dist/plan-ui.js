// The last day of tasks on one line of time, like the sheet a launch is flown by: dotted while it waits, a line while it runs,
// and how it ended at the end of that line. What finds no free lane is counted under it, by what it is doing. It repeats the list under it, so it is a shortcut for the mouse, not a second list.
import {escapeUI as esc} from './workbench-ui.js';
import {remainingTime} from './job-progress.js';
import {jobDot,jobTimes} from './job-state-ui.js';
const HOUR=3600,two=n=>String(n).padStart(2,'0');
export function planHTML(jobs,{now=Date.now()/1000,wide=1280,me='',lanes=8}={}){
  const small=wide<720,back=small?10:24,ahead=small?3:6,from=now-back*HOUR,to=now+ahead*HOUR,x=time=>(Math.max(from,Math.min(to,time))-from)/(to-from),unit=(to-from)/wide;
  const rows=jobs.map(job=>{
    const kind=jobDot(job),{startedAt,finishedAt}=jobTimes(job),made=Date.parse(job.createdAt)/1000,end=finishedAt??(kind==='run'||kind==='queue'?now:null);
    if(!Number.isFinite(made)||end===null||end<from)return null;
    const left=kind==='run'?remainingTime(job):null,ends=left?now+left.seconds:null,name=String(job.name||'训练'),note=kind==='queue'?' · 排队':'';
    // A name stands over its own line; one that would run into the line of now stands after it, or before it where there is no room after.
    const begins=Math.max(from,startedAt??made),room=([...name+note].reduce((sum,char)=>sum+(char>'\u2e80'?13:7.4),0)+18)*unit,cross=begins+room>now,side=!cross?'':small||finishedAt!==null?'before':'past',stands=side==='before'?end:side?now:begins,first=Math.min(begins,Math.max(from,made),side==='before'?end-room:Infinity);
    return {job,kind,made,startedAt,end,ends,name,note,begins,side,stands,first,takes:Math.max(end,ends?Math.min(ends,to):0,side==='before'?0:stands+room+(side?12*unit:0))};
  }).filter(Boolean).sort((a,b)=>(b.kind==='run')-(a.kind==='run')||(b.kind==='queue')-(a.kind==='queue')||b.begins-a.begins);
  const taken=[],drawn=[],left=[];
  for(const row of rows){
    const {first}=row;let lane=taken.findIndex(spans=>spans.every(([a,b])=>row.takes+6*unit<a||first>b+6*unit));
    if(lane<0){if(taken.length>=lanes){left.push(row);continue;}lane=taken.push([])-1;}
    taken[lane].push([first,row.takes]);drawn.push({...row,lane});
  }
  const ticks=[],step=small?3:6,day=new Date((from+HOUR)*1000);day.setMinutes(0,0,0);while(day.getHours()%step)day.setHours(day.getHours()+1);
  for(let t=day.getTime()/1000;t<to-HOUR/2;t+=step*HOUR)if(t-now>(small?44:52)*unit||now-t>(small?52:60)*unit)ticks.push(`<li data-a="${x(t).toFixed(4)}">${two(new Date(t*1000).getHours())}:00</li>`);
  const bar=(name,a,b)=>b-a>0?`<i class="${name}" data-a="${x(a).toFixed(4)}" data-w="${(x(b)-x(a)).toFixed(4)}"></i>`:'';
  return `<ol class="plan-hours" data-key="hours">${ticks.join('')}</ol><div class="plan-now" data-key="now" data-a="${x(now).toFixed(4)}"><span>现在</span></div><div class="plan-lanes" data-key="lanes" data-lanes="${Math.max(1,taken.length)}">${drawn.map(({job,kind,made,startedAt,end,ends,name,note,side,stands,lane})=>`<div class="plan-job ${kind}${job.userId===me?'':' other'}" data-key="${esc(job.id)}" data-plan-job="${esc(job.id)}" data-lane="${lane}"><span class="plan-name${side?' '+side:''}" data-a="${x(stands).toFixed(4)}">${esc(name)}<small>${esc(note)}</small></span>${bar('wait',made,startedAt??end)}${startedAt?bar('ran',startedAt,end):''}${ends?bar('ahead',now,ends):''}<b data-a="${x(end).toFixed(4)}"></b></div>`).join('')}</div>${left.length?`<p class="plan-more" data-key="more">还有 ${left.length} 个没画：${[['在跑','run'],['排队','queue'],['状态待核对','unknown']].map(([word,kind])=>[word,left.filter(row=>row.kind===kind).length]).concat([['已结束',left.filter(row=>!['run','queue','unknown'].includes(row.kind)).length]]).filter(([,count])=>count).map(([word,count])=>word+' '+count).join(' · ')}。都在下面的列表里</p>`:''}`;
}
export function placePlan(root){
  for(const node of root.querySelectorAll('[data-a],[data-w],[data-lane],[data-lanes]'))for(const key of ['a','w','lane','lanes'])if(node.dataset[key]!==undefined)node.style.setProperty('--'+key,node.dataset[key]);
}
