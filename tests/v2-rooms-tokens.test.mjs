// Visual v2, the remaining pages (V2-F) and the shared sheets (V2-F2): their stylesheets take colours and corners from the
// tokens (a corner is a radius token, 0, or 50% for a round dot; ordinary corners are at most 8px), never blur what is behind
// them, and only ever move transform and opacity (AGENTS §7). The few literals that must stay are listed below with the reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const dist=resolve(import.meta.dirname,'../dist');
const FILES=['projects-room','datasets','data-room','collab-room','community','admin-room','members','terminal',
  'job-diagnostics','workbench','guide','announcements','maintenance','copy-help','starbase-surfaces','starbase-overlays',
  'starbase-status','starbase-navigation-glass','shell','jobs-room','resources','sky',
  // V2-F2: the sheets that took the retired light layer's rules or lost its literal corners, and the base sheets.
  'admin','starbase-shell','starbase-motion','starbase-controls','starbase-responsive','maintenance-experience','login','signed-out'];
// Literal colours that stay, by file and selector.
const ALLOWED=[
  // A QR code needs a white quiet zone to scan, whatever the theme.
  {file:'admin-room',selector:'.sb .adm-qr img',value:'#fff'},
  // <html> sits outside .sb, where the tokens live; it paints the page before the stylesheets apply.
  {file:'shell',selector:'html',value:'#000'},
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
// translate and scale are transform by another name; display, overlay and content-visibility switch once and do not move.
const MOVING=new Set(['transform','translate','scale','opacity','visibility','display','overlay','content-visibility','none']);
// The app and the standalone guide have independent palettes.
async function radii(){
  const own=async(file,selector)=>{
    const map=Object.fromEntries(blocks(await readFile(resolve(dist,file+'.css'),'utf8')).filter(block=>block.selector===selector).flatMap(block=>declarations(block.body)));
    const value=name=>{let v=map[name];for(let depth=0;depth<8&&/var\(/.test(v);depth++)v=v.replace(/var\((--[a-z0-9-]+)\)/g,(_,next)=>map[next]);return v;};
    return Object.fromEntries(Object.keys(map).filter(name=>/^--r-/.test(name)).map(name=>[name,value(name)]));
  };
  return {app:await own('starbase-tokens','.sb'),guide:await own('guide',':root')};
}
const RADII=await radii();
const SWITCH_PARTS={'--r-switch':'.sb .adm-tog::before','--r-knob':'.sb .adm-tog::after'};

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
          const allowed=token&&token[1] in reach&&token[1]!=='--r-pill'&&
            (!(token[1] in SWITCH_PARTS)||(name==='admin-room'&&selector===SWITCH_PARTS[token[1]]));
          if(!(part==='0'||part==='50%'||allowed))found.push('radius '+where);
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

test('the B radius scale caps ordinary corners at 8px and keeps switch parts separate',async()=>{
  const expected={xs:4,ctl:6,s:6,card:8,overlay:8,meter:2,switch:999,knob:999,pill:999};
  for(const [key,px] of Object.entries(expected))assert.equal(RADII.app['--r-'+key],px+'px',key);
  const tokens=await readFile(resolve(dist,'starbase-tokens.css'),'utf8');
  assert.match(tokens,/--r-s:\s*var\(--r-ctl\)/);
  const admin=blocks(await readFile(resolve(dist,'admin-room.css'),'utf8'));
  for(const [token,selector] of Object.entries(SWITCH_PARTS))
    assert.ok(admin.some(b=>b.selector===selector&&b.body.includes('border-radius:var('+token+')')),selector);
  assert.ok(Object.keys(RADII.app).length>=4&&Object.keys(RADII.guide).length);
  for(const [scope,map] of Object.entries(RADII))for(const [name,value] of Object.entries(map)){
    const px=value==='0'?0:Number(/^(\d+(?:\.\d+)?)px$/.exec(value)?.[1]);
    // The panel behind the avatar frames pictures and is rounder than a control.
    if(scope==='app'&&(name in SWITCH_PARTS||name==='--r-pill'||name==='--r-panel'))continue;
    assert.ok(px<=(scope==='app'?8:4),`${scope} ${name}: ${value}`);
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
