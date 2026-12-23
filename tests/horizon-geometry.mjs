// What someone sees of a horizon, turned or not. Runs in the page: how the names stand, what the arrows say, and where
// the marks and the lines meet. A name counts as seen only when it is whole and fully lit.
export const lookAt=selector=>{
  const view=document.querySelector(selector);
  // The letters themselves, not the boxes they stand in; what is cut off at a box's edge is not there.
  const text=node=>{const range=document.createRange(),walk=document.createTreeWalker(node,NodeFilter.SHOW_TEXT),rows=[];while(walk.nextNode()){range.selectNodeContents(walk.currentNode);const box=walk.currentNode.parentElement.getBoundingClientRect();for(const row of range.getClientRects())if(row.width>1&&row.height>1)rows.push({left:Math.max(row.left,box.left),right:Math.min(row.right,box.right),top:row.top,bottom:row.bottom});}return {left:Math.min(...rows.map(row=>row.left)),right:Math.max(...rows.map(row=>row.right)),top:Math.min(...rows.map(row=>row.top)),bottom:Math.max(...rows.map(row=>row.bottom)),rows};};
  const places=[...view.querySelectorAll('.sky-place')],labels=[...view.querySelector('.resource-switch,.sky-names').children];
  const names=labels.map((node,index)=>({key:places[index].dataset.key,seen:getComputedStyle(node).opacity==='1'&&node.getClientRects().length>0,cut:[...node.querySelectorAll('.server-id-head,.dr-nm,span')].some(part=>getComputedStyle(part).overflowX!=='visible'&&part.scrollWidth>part.clientWidth+1),press:node.matches('button')?node.getBoundingClientRect().height:null,...text(node)}));
  const seen=names.filter(name=>name.seen),arrows=[...view.querySelectorAll('.sky-turn')].filter(node=>node.getClientRects().length).map(node=>({says:node.getAttribute('aria-label'),count:Number(node.getAttribute('aria-label').match(/还有 (\d+)/)?.[1]||0),end:node.getAttribute('aria-disabled')==='true',high:node.getBoundingClientRect().height,wide:node.getBoundingClientRect().width,...text(node)}));
  const apart=(a,b)=>{let least=Infinity;for(const x of a.rows)for(const y of b.rows)if(x.top<y.bottom&&y.top<x.bottom)least=Math.min(least,Math.max(x.left-y.right,y.left-x.right));return least;};
  // The mark's foot in the page, whatever turns around it.
  const foot=mark=>{let point=new DOMPoint(mark.offsetWidth/2,mark.offsetHeight+(parseFloat(getComputedStyle(mark).bottom)||0));for(let node=mark;node&&node!==document.body;node=node.offsetParent){const style=getComputedStyle(node),[x,y]=style.transformOrigin.split(' ').map(parseFloat);point=new DOMMatrix().translate(node.offsetLeft+x,node.offsetTop+y).multiply(new DOMMatrix(style.transform)).translate(-x,-y).transformPoint(point);}return {x:point.x-scrollX,y:point.y-scrollY};};
  const feet=Object.fromEntries(places.map(place=>[place.dataset.key,[...place.querySelectorAll('i')].map(foot)]));
  const ends=[...view.querySelectorAll('.sky-links g')].map(line=>[...line.querySelectorAll('.ahead,.come')].flatMap(path=>{const matrix=path.getScreenCTM(),long=path.getTotalLength();return [path.getPointAtLength(0),path.getPointAtLength(long)].map(point=>{const {x,y}=new DOMPoint(point.x,point.y).matrixTransform(matrix);return {x,y};});}));
  const pairs=seen.flatMap((a,index)=>seen.slice(index+1).map(b=>({of:a.key+' × '+b.key,gap:apart(a,b)})));
  return {turns:view.classList.contains('turns'),wide:view.clientWidth,touch:getComputedStyle(view).touchAction,names,seen:seen.map(name=>name.key),arrows,feet,ends,
    near:pairs.filter(pair=>pair.gap<(innerWidth<760?8:20)),off:seen.filter(name=>name.left<0||name.right>innerWidth).map(name=>name.key),
    hit:seen.flatMap(name=>arrows.filter(arrow=>apart(name,arrow)<4).map(arrow=>name.key+' × '+arrow.says)),overflow:document.documentElement.scrollWidth-innerWidth};
};
export const settled=page=>page.waitForFunction(()=>document.getAnimations().every(motion=>motion.playState!=='running'||motion.effect?.getComputedTiming().iterations===Infinity));
// Turns until one place is in sight, as someone would who looks for it; where everything fits there is nothing to do.
export async function turnTo(page,selector,key){
  for(let stop=0;stop<40;stop++){
    await settled(page);const {names,seen,turns}=await page.evaluate(lookAt,selector);if(!turns||seen.includes(key))return;
    const at=names.findIndex(name=>name.key===key),first=names.findIndex(name=>name.seen);await page.locator(`${selector} [data-turn="${at<first?-1:1}"]`).click();
  }
  throw Error(key+' never comes round');
}
// Presses the right arrow until there is nothing more on that side; `each` looks at every stop.
export async function toTheEnd(page,selector,each){
  for(let stop=0;stop<40;stop++){
    await settled(page);const seen=await page.evaluate(lookAt,selector);await each(seen,stop);
    if(!seen.turns||seen.arrows[1].end)return;
    await page.locator(selector+' [data-turn="1"]').click();
  }
  throw Error('the end never comes');
}
