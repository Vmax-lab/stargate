// The opening is the loading screen. Its markup and splash.css are the first
// things in the page, so the sunrise is already playing while the rest of the
// platform downloads; past one cycle splash.css shows a scan line. The cover
// opens once the sunrise has played through and the first room has rendered,
// and never later than 15 s after the page started (splash.css also steps aside
// then if this script never runs).
// The Chinese font rules arrive as a print-only sheet so they never hold up the first render;
// switching it on here lets the page's Chinese text swap to Noto Sans SC as shards arrive.
for(const sheet of document.querySelectorAll('link[data-chinese-fonts]'))sheet.media='all';
// The first reading did not arrive: the cover stays, says so, and a press anywhere on it (or the network coming back) tries again.
export function startupFailed(error){
  const root=document.querySelector('#startup-wordmark'),status=root.querySelector('.startup-status'),label=root.getAttribute('aria-label'),loading=status.textContent;
  const text=error?.code==='OFFLINE'?'连不上服务器，请检查网络。':error?.status>=500||!error?.status?'平台暂时打不开。':error.message;
  status.innerHTML='<span role="alert"></span><b>重试</b>';status.firstChild.textContent=text;root.setAttribute('aria-label',text+'重试');root.classList.add('failed');root.focus();
  return new Promise(resolve=>{const again=()=>{root.removeEventListener('click',again);removeEventListener('online',again);root.classList.remove('failed');root.setAttribute('aria-label',label);status.textContent=loading;resolve();};
    root.addEventListener('click',again);addEventListener('online',again);});
}
const LIMIT=15000,INTRO=/^(lift-|auth-lambda-ignite$)/;
export function installWordmark(){
  const root=document.querySelector('#startup-wordmark');if(!root||root.hidden)return;
  let done=false,cap=0;
  // Where the horizon and the wordmark go as the cover opens: onto the page's own, when it shows them.
  function aim(){
    const box=node=>node?.getClientRects().length?node.getBoundingClientRect():null,sky=document.querySelector('.resource-horizon'),limb=box(sky?.querySelector('.resource-limb')),from=root.querySelector('.lift-limb'),word=root.querySelector('.lift-word'),name=box(document.querySelector('#app-topbar .brand-wordmark'));
    if(limb&&from){root.classList.add('meeting');const own=parseFloat(getComputedStyle(root).getPropertyValue('--r'))/100*innerWidth,scale=sky.clientWidth*parseFloat(getComputedStyle(sky).getPropertyValue('--k'))/own;
      root.style.setProperty('--limb-to',`translate(${limb.left+limb.width/2-innerWidth/2}px,${limb.top+200-from.offsetTop-120}px) scale(${scale})`);}
    if(name&&word){root.classList.add('landing');let left=0,top=0;for(let at=word;at&&at!==root;at=at.offsetParent){left+=at.offsetLeft;top+=at.offsetTop;}
      root.style.setProperty('--word-to',`translate(${name.left-left}px,${name.top+name.height/2-top-word.offsetHeight*name.width/word.offsetWidth/2}px) scale(${name.width/word.offsetWidth})`);}
  }
  function finish(){if(done)return;done=true;clearTimeout(cap);aim();root.classList.add('leaving');setTimeout(()=>{root.hidden=true;root.replaceChildren();root.dispatchEvent(new Event('close'));},460);}
  const cycle=Promise.all(root.getAnimations({subtree:true}).filter(animation=>INTRO.test(animation.animationName)).map(animation=>animation.finished.catch(()=>{})));
  // shellUI runs this just before app.js renders the first room in the same
  // task, so the next task sees it rendered; two frames let it paint underneath.
  // Only the Latin faces are waited for: Chinese shards swap in whenever they
  // arrive, so a slow shard never holds the cover.
  const latin=document.fonts?Promise.all(['1em Geist','300 1em Barlow','1em Barlow','1em "Geist Mono"'].map(face=>document.fonts.load(face).catch(()=>{}))):null;
  const ready=Promise.all([latin,new Promise(resolve=>setTimeout(resolve))]).then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  Promise.all([cycle,ready]).then(finish);
  cap=setTimeout(finish,Math.max(0,LIMIT-performance.now()));
  root.addEventListener('click',finish);
}
