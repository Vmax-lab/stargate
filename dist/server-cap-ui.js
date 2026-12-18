import {draftMessage,webHint} from './server-cap.js';
import {cardRequest,placementFromForm,elasticFromForm} from './gpu-allocation-ui.js';
import {schedulingFromForm} from './scheduling-ui.js';
import {elasticAllocation} from './gpu-allocation.js';

export function showCapHint(element,hint){
  element.hidden=!hint;
  if(!hint)return;
  let box=element.querySelector('details');
  if(!box){
    box=document.createElement('details');
    box.append(document.createElement('summary'),document.createElement('span'));
    element.replaceChildren(box);
  }
  const summary=box.firstElementChild,line=hint.summary+' ⓘ'+(hint.risk?'\n'+hint.risk:'');
  if(summary.textContent!==line)summary.textContent=line;
  if(box.lastElementChild.textContent!==hint.detail)box.lastElementChild.textContent=hint.detail;
}

export function projectHint(store,form,choice,machine,borrow,receipt){
  if(receipt)return webHint(receipt,store.principal.userId);
  if(!choice||borrow||!store.data?.execution?.serverCardLimit)return '';
  const data=new FormData(form),job={...cardRequest(choice),machine,
    minVramGiB:Number(data.get('memory')),interactive:data.get('interactive')==='on',
    priority:data.get('custom-policy')?'normal':data.get('priority')};
  if(!job.slice){
    try{
      const policy=schedulingFromForm(data);
      job.elastic=elasticFromForm(data,job.cards,policy);
      if(job.elastic)job.allowedGpuCounts=elasticAllocation(job.elastic,job.cards,policy).allowed;
      job.placement=placementFromForm(data,job.cards,job.elastic,policy,job.priority);
    }catch{return '';} // An incomplete draft is validated by the existing submit form.
  }
  return draftMessage(store,job);
}
