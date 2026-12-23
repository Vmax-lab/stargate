// Redraws a block from HTML by changing only what differs. Rows, cards and buttons that are still there stay the same
// elements, so the 15-second refresh keeps focus, scrolling, what is being pressed and any movement that is under way.
import {arm,leaving,renewed,became} from './flow-ui.js';
// What a node is, when its place in the list is not enough to tell.
const NAMES=['data-key','id','data-job','data-card','data-resource-machine','data-resource-card','data-resource-jump','data-strip-jump','data-resource-detail','data-resource-info','data-workbench-job','data-dataset-row','data-owner-row','data-transfer-id','data-local-op','data-inbox-item','data-usb-drive','data-note-id','data-comment-id','data-message-id','data-room-id','data-path','data-user','data-legend','data-gpu','data-part','data-pane','data-tab','data-scope','data-adm-user','data-adm-scope'];
function nameOf(node){
  if(node.nodeType!==1)return '';
  for(const name of NAMES){const value=node.getAttribute(name);if(value!==null)return node.tagName+name+value;}
  return '';
}
const alike=(a,b)=>a.nodeType===b.nodeType&&a.nodeName===b.nodeName&&(a.nodeType!==1||a.classList[0]===b.classList[0]);
function place(parent,node,before){
  // Moving a node normally drops focus and restarts what it plays; moveBefore keeps both where the browser has it.
  if(parent.moveBefore&&node.isConnected)parent.moveBefore(node,before);
  else{const active=document.activeElement,held=node.contains(active);parent.insertBefore(node,before);if(held)active.focus({preventScroll:true});}
}
function attributes(node,next){
  for(const {name,value} of [...next.attributes])if(node.getAttribute(name)!==value&&name!=='open'){
    node.setAttribute(name,value);
    if(name==='value'&&'value' in node)node.value=value;
    if(name==='checked')node.checked=true;
    if(name==='selected')node.selected=true;
  }
  // Styles are only ever set by script, and an open section belongs to whoever opened it.
  for(const {name} of [...node.attributes])if(!next.hasAttribute(name)&&name!=='style'&&name!=='open'){node.removeAttribute(name);if(name==='checked')node.checked=false;}
}
function node(old,next,changed){
  if(old.isEqualNode(next))return;
  if(old.nodeType!==1){if(old.data!==next.data){old.data=next.data;if(old.nodeType===3&&old.parentElement)changed.add(old.parentElement);}return;}
  const kept=old.dataset.keep;attributes(old,next);
  // What another function fills by itself (a log, a file list) stays as it is while it belongs to the same thing.
  if(kept!==undefined&&kept===next.dataset.keep)return;
  if(old.tagName!=='TEXTAREA'&&old.tagName!=='IFRAME')children(old,next,changed);
}
function children(parent,next,changed){
  // A guest was put here by someone else (an opened list under its row) and is left where it is.
  const guest=node=>node.nodeType===1&&node.hasAttribute('data-guest'),skip=node=>{while(node&&guest(node))node=node.nextSibling;return node;};
  const wanted=[...next.childNodes],names=new Set(wanted.map(nameOf)),named=new Map();
  for(const child of [...parent.childNodes]){
    const name=nameOf(child);if(!name||guest(child))continue;
    if(names.has(name)&&!named.has(name))named.set(name,child);else{leaving(child);child.remove();}
  }
  let at=skip(parent.firstChild);
  for(const want of wanted){
    const name=nameOf(want);let match=name?named.get(name):null;
    if(!name)for(let child=at;child;child=child.nextSibling)if(!nameOf(child)&&!guest(child)&&alike(child,want)){match=child;break;}
    if(!match){parent.insertBefore(want,at);continue;}
    if(match===at)at=skip(at.nextSibling);else place(parent,match,at);
    node(match,want,changed);
  }
  while(at){const rest=skip(at.nextSibling);leaving(at);at.remove();at=rest;}
}
// `next` is HTML, or the nodes themselves.
export function patch(root,next){
  arm();const inert=document.createElement('template'),changed=new Set();
  // The holder is of the root's kind, so table rows and list items parse as they would in place.
  const holder=inert.content.appendChild(inert.content.ownerDocument.importNode(root,false));
  if(typeof next==='string')holder.innerHTML=next;else holder.append(next);
  children(root,holder,changed);renewed(changed);
}
// The same for nodes that carry their own listeners: one that has not changed stays, one that has is exchanged for the
// new one in the same place, and the focus goes along.
export function swap(root,nodes){
  arm();const old=[...root.children],kept=new Set(),names=new Map();
  for(const child of old){const name=nameOf(child);if(name)names.set(name,child);}
  const final=[...nodes].map(next=>{
    const name=nameOf(next),match=name?names.get(name):old.find(child=>!kept.has(child)&&!nameOf(child)&&child.isEqualNode(next));
    if(!match||kept.has(match))return next;
    kept.add(match);if(match.isEqualNode(next))return match;
    const path=[];for(let at=match.contains(document.activeElement)?document.activeElement:match;at!==match;at=at.parentElement)path.unshift([...at.parentElement.children].indexOf(at));
    became(match,next);match.replaceWith(next);
    if(path.length){const again=path.reduce((at,index)=>at?.children[index],next);again?.focus({preventScroll:true});}
    return next;
  });
  for(const child of old)if(!kept.has(child)){leaving(child);child.remove();}
  let at=root.firstElementChild;
  for(const next of final){if(next===at)at=at.nextElementSibling;else place(root,next,at);}
}
