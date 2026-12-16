// Some panels are rebuilt from HTML whenever the page refreshes (every 15 s, after admin data
// arrives, every 2 s while a local import runs). Sections a person opened or closed (<details>,
// including the ⓘ notes) keep that state across the rebuild instead of snapping back. A section is
// known by its owner (the transfer or import it belongs to, or the nearest id), its class and its
// label, so a changing count does not lose it; sections new after the rebuild keep their default.
function sections(root){
  const seen=new Map();
  return [...root.querySelectorAll('details')].map(details=>{
    const summary=details.querySelector(':scope>summary'),owner=details.parentElement?.closest('[data-transfer-id],[data-local-op],[id]');
    const label=summary?.getAttribute('aria-label')||summary?.firstElementChild?.textContent||'';
    const name=[owner?.dataset.transferId||owner?.dataset.localOp||owner?.id||'',details.id,details.className,label].join('|'),count=seen.get(name)||0;seen.set(name,count+1);
    return [details,name+'|'+count];
  });
}
export function keepOpen(root,rebuild){
  const before=new Map(sections(root).map(([details,name])=>[name,details.open]));
  rebuild();
  if(before.size)for(const [details,name] of sections(root))if(before.has(name)&&details.open!==before.get(name))details.open=before.get(name);
}
