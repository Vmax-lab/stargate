// The opening is the loading screen. Its markup and splash.css are the first
// things in the page, so the sunrise is already playing while the rest of the
// platform downloads; past one cycle splash.css shows a scan line. The cover
// opens once the sunrise has played through and the first room has rendered,
// and never later than 15 s after the page started (splash.css also steps aside
// then if this script never runs).
// The Chinese font rules arrive as a print-only sheet so they never hold up the first render;
// switching it on here lets the page's Chinese text swap to Noto Sans SC as shards arrive.
for(const sheet of document.querySelectorAll('link[data-chinese-fonts]'))sheet.media='all';
const LIMIT=15000,INTRO=/^(lift-|auth-lambda-ignite$)/;
export function installWordmark(){
  const root=document.querySelector('#startup-wordmark');if(!root||root.hidden)return;
  let done=false,cap=0;
  function finish(){if(done)return;done=true;clearTimeout(cap);root.classList.add('leaving');setTimeout(()=>{root.hidden=true;root.replaceChildren();root.dispatchEvent(new Event('close'));},400);}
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
