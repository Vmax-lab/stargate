// Visual v2, the remaining pages (V2-F) and the shared sheets (V2-F2): their stylesheets take colours and corners from the
// tokens (a corner is a radius token, 0, or 50% for a round dot; no radius token is over 8px, the v3 overlay corner), never blur what is behind
// them, and only ever move transform and opacity (AGENTS §7). The few literals that must stay are listed below with the reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const dist=resolve(import.meta.dirname,'../dist');
const FILES=['projects-room','datasets','data-room','collab-room','community','admin-room','members','terminal',
  'job-diagnostics','workbench','guide','announcements','maintenance','copy-help','starbase-surfaces','starbase-overlays',
  'starbase-status','starbase-navigation-glass','shell','jobs-room','resources',
  // V2-F2: the sheets that took the retired light layer's rules or lost its literal corners, and the base sheets.
  'admin','starbase-shell','starbase-motion','starbase-controls','starbase-responsive','maintenance-experience','login','signed-out'];
// Literal colours that stay, by file and selector.
const ALLOWED=[
  // A QR code needs a white quiet zone to scan, whatever the theme.
  {file:'admin-room',selector:'.sb .adm-qr img',value:'#fff'},
  // <html> sits outside .sb, where the tokens live; it paints the page before the stylesheets apply.
  {file:'shell',selector:'html',value:'#000'},
  // A mask only reads alpha: #000 here means "fully shown", not a colour on screen.
  {file:'resources',selector:'.sb:has(#page-resources:not([hidden])) .page-heading::before',value:'linear-gradient(#000 40%,transparent)'},
];
// The guide is a standalone light document (no .sb, no app tokens): its palette is defined once, as :root custom properties.
const PALETTE={guide:':root'};

// Declaration blocks with their selectors; @media wrappers are looked through, comments dropped.
function blocks(css){
  const plain=css.replace(/\/\*[\s\S]*?\*\//g,''),out=[];
  for(const match of plain.matchAll(/([^{}]*)\{([^{}]*)\}/g))out.push({selector:match[1].split(';').pop().trim(),body:match[2]});
  return out;
}
const declarations=body=>body.split(';').map(part=>part.trim()).filter(Boolean).map(part=>{const at=part.indexOf(':');return [part.slice(0,at).trim(),part.slice(at+1).trim()];});
const colour=/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/gi;
function topLevel(value){const parts=[];let depth=0,current='';for(const ch of value){if(ch==='(')depth++;if(ch===')')depth--;if(ch===','&&!depth){parts.push(current);current='';}else current+=ch;}parts.push(current);return parts.map(part=>part.trim());}
const MOVING=new Set(['transform','opacity','visibility','none']);
// The radius tokens each sheet can reach: the app's on .sb, the guide's own on :root. --r-pill is not a corner.
async function radii(){
  const own=async(file,selector)=>{
    const map=Object.fromEntries(blocks(await readFile(resolve(dist,file+'.css'),'utf8')).filter(block=>block.selector===selector).flatMap(block=>declarations(block.body)));
    const value=name=>{let v=map[name];for(let depth=0;depth<8&&/var\(/.test(v);depth++)v=v.replace(/var\((--[a-z0-9-]+)\)/g,(_,next)=>map[next]);return v;};
    return Object.fromEntries(Object.keys(map).filter(name=>/^--r-/.test(name)&&name!=='--r-pill').map(name=>[name,value(name)]));
  };
  return {app:await own('starbase-tokens','.sb'),guide:await own('guide',':root')};
}
const RADII=await radii();

async function problems(name){
  const css=await readFile(resolve(dist,name+'.css'),'utf8'),found=[];
  for(const {selector,body} of blocks(css)){
    const inKeyframes=/^(from|to|[\d.,%\s]+)$/.test(selector);
    for(const [property,value] of declarations(body)){
      const where=`${name}.css ${selector} { ${property}:${value} }`;
      const palette=PALETTE[name]===selector&&property.startsWith('--');
      for(const literal of value.match(colour)||[]){
        if(palette)continue;
        if(ALLOWED.some(rule=>rule.file===name&&rule.selector===selector&&value.toLowerCase()===rule.value))continue;
        found.push('colour '+where);
      }
      if(property==='border-radius'){
        const reach=RADII[name==='guide'?'guide':'app'];
        for(const part of value.split(/\s+/)){
          const token=/^var\((--r-[a-z0-9-]+)\)$/.exec(part);
          if(!(part==='0'||part==='50%'||token&&token[1] in reach))found.push('radius '+where);
        }
      }
      if(/^(-webkit-)?backdrop-filter$/.test(property)&&value!=='none')found.push('blur '+where);
      if(property==='transition'||property==='transition-property'){
        for(const item of topLevel(value.replace(/!important/,'')))if(!MOVING.has(item.split(/\s+/)[0]))found.push('transition '+where);
      }
      if(inKeyframes&&!['transform','opacity','offset'].includes(property))found.push('keyframe '+where);
    }
  }
  return found;
}

test('page stylesheets take colours and corners from the tokens, no blur, motion on transform and opacity',async()=>{
  const all=[];
  for(const name of FILES)all.push(...await problems(name));
  assert.deepEqual(all,[]);
});

// v3 option B (owner, 12-17): controls 4px, cards 6px, overlays 8px, so the cap is the overlay corner.
test('every radius token is at most 8px',async()=>{
  assert.ok(Object.keys(RADII.app).length>=4&&Object.keys(RADII.guide).length);
  for(const [scope,map] of Object.entries(RADII))for(const [name,value] of Object.entries(map)){
    const px=value==='0'?0:Number(/^(\d+(?:\.\d+)?)px$/.exec(value)?.[1]);
    assert.ok(px<=8,`${scope} ${name}: ${value}`);
  }
});

test('the allowlist is short and every entry is still in use',async()=>{
  for(const rule of ALLOWED){
    const css=await readFile(resolve(dist,rule.file+'.css'),'utf8');
    assert.ok(blocks(css).some(block=>block.selector===rule.selector&&block.body.toLowerCase().includes(rule.value)),JSON.stringify(rule));
  }
});

test('pages no longer re-define the state colours or the spring easing',async()=>{
  for(const name of FILES){
    const css=(await readFile(resolve(dist,name+'.css'),'utf8')).replace(/\/\*[\s\S]*?\*\//g,'');
    if(name!=='guide')assert.doesNotMatch(css,/--(run|queue|prep|err|primary|on-primary)\s*:/,name);
    assert.doesNotMatch(css,/--jr-spring|cubic-bezier\(\.34,1\.32/,name);
  }
});
