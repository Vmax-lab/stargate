// Sheets open and close by their stylesheet (starbase-motion.css), so every way of closing them looks the same.
// Where there is something to fill in, the keyboard starts there; under a finger the sheet itself is in focus, so no keyboard
// covers it. Left alone the browser would light the cross.
export function openSheet(dialog){
  if(dialog.open)return;dialog.showModal();
  const field=matchMedia('(pointer:fine)').matches&&[...dialog.querySelectorAll('input:not([type=hidden],[type=checkbox],[type=radio],[type=file],:disabled),textarea:not(:disabled),select:not(:disabled)')].find(node=>node.getClientRects().length);
  if(field)field.focus();else{dialog.tabIndex=-1;dialog.focus();}
}
export function closeSheet(dialog){if(dialog.open)dialog.close();}
// Tidying up waits until the sheet has gone, or it would leave empty-handed. Reopened meanwhile, it is left alone.
export function afterExit(dialog,run){
  const moves=dialog.isConnected?dialog.getAnimations().map(motion=>motion.finished):[];
  return Promise.allSettled(moves).then(()=>{if(!dialog.open)run();});
}

// One confirm sheet for destructive actions.
export function confirmSheet({title,body,action,run,signal,onClose}){
  if(signal?.aborted)return;
  const dialog=document.createElement('dialog');dialog.className='pr-sheet sg-confirm';dialog.setAttribute('aria-label',title);
  dialog.innerHTML='<div class="pr-sheet-in"><div class="jr-confirm-title"></div><p class="jr-confirm-body"></p><p class="jr-error" hidden></p><div class="jr-actions"><button type="button" class="jr-btn ghost" data-confirm-back>返回</button><button type="button" class="jr-btn primary danger" data-confirm-go></button></div></div>';
  const q=selector=>dialog.querySelector(selector),go=q('[data-confirm-go]'),close=()=>closeSheet(dialog);
  q('.jr-confirm-title').textContent=title;q('.jr-confirm-body').textContent=body;go.textContent=action;
  q('[data-confirm-back]').addEventListener('click',close);dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
  go.addEventListener('click',async()=>{go.disabled=true;try{await run();close();}catch(error){q('.jr-error').textContent=error.message;q('.jr-error').hidden=false;go.disabled=false;}});
  const abort=()=>{dialog.close();dialog.remove();};
  signal?.addEventListener('abort',abort,{once:true});
  dialog.addEventListener('close',()=>{signal?.removeEventListener('abort',abort);if(!signal?.aborted)onClose?.();afterExit(dialog,()=>dialog.remove());},{once:true});
  document.body.append(dialog);openSheet(dialog);q('[data-confirm-back]').focus();
}
