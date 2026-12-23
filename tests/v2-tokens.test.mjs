// Visual v2, first batch: the dark (Carbon) tokens, the new scale tokens, and the self-hosted
// Chinese font shards. The light (Porcelain) theme of the guide stays as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {STARBASE_ASSETS,NOTO_SC_SHARDS} from '../frontend-assets.mjs';

const dist=fileURLToPath(new URL('../dist/',import.meta.url)),read=name=>readFile(join(dist,name),'utf8');
const plain=css=>css.replace(/\/\*[\s\S]*?\*\//g,'');
const rules=css=>[...plain(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([,selector,body])=>({selector:selector.trim(),body}));
const tokens=(css,selector)=>{
  const rule=rules(css).find(rule=>rule.selector===selector);assert.ok(rule,selector);
  return Object.fromEntries([...rule.body.matchAll(/(--[a-z0-9-]+):([^;]+)/g)].map(([,name,value])=>[name,value.trim()]));
};
const resolve=(map,value)=>{for(let depth=0;depth<8&&/var\(/.test(value);depth++)value=value.replace(/var\((--[a-z0-9-]+)\)/g,(_,name)=>map[name]);return value;};
const luminance=hex=>{const [r,g,b]=hex.slice(1).match(/../g).map(part=>{const c=parseInt(part,16)/255;return c<=.03928?c/12.92:((c+.055)/1.055)**2.4;});return .2126*r+.7152*g+.0722*b;};
const contrast=(a,b)=>{const [x,y]=[luminance(a),luminance(b)].sort((p,q)=>q-p);return (x+.05)/(y+.05);};
async function files(dir,match){
  const out=[];for(const entry of await readdir(dir,{withFileTypes:true})){
    const path=join(dir,entry.name);if(entry.isDirectory())out.push(...await files(path,match));else if(match.test(entry.name))out.push(path);
  }
  return out;
}

test('the dark theme uses the v2 colours, and Porcelain is unchanged',async()=>{
  const css=await read('starbase-tokens.css'),dark=tokens(css,'.sb'),light=tokens(css,'.sb.light');
  const v2={'--void':'#000000','--bg-1':'#0A0A0C','--bg-2':'#111114','--bg-3':'#18181C','--bg-4':'#222227','--grid':'#141418',
    '--line':'#1F1F24','--line-2':'#2C2C33','--line-3':'#44444C','--line-ctl':'#6C6E76','--ink':'#EDEEF0','--ink-2':'#B4B6BB','--ink-3':'#8E9097','--ink-4':'#5F6167',
    '--run':'#3EDC97','--queue':'#F2B33D','--prep':'#62B6F2','--err':'#FF6A5C','--hatch':'rgba(237,238,240,.22)','--scrim':'rgba(0,0,0,.66)'};
  for(const [name,value] of Object.entries(v2))assert.equal(resolve(dark,dark[name]),value,name);
  assert.equal(resolve(dark,dark['--bg']),'#000000');assert.equal(resolve(dark,dark['--primary']),'#EDEEF0');assert.equal(resolve(dark,dark['--seg-on']),'#222227');
  assert.deepEqual(['--fill-mine','--fill-used','--fill-anon'].map(name=>resolve(dark,dark[name])),['#EDEEF0','#8E9097','#5F6167']);
  assert.equal(light['--bg'],'#F3F3F0');assert.equal(light['--ink'],'#0B0C0E');assert.equal(light['--ink-3'],'#63656C');
});

// Only the subject itself may be disabled. Neither :not(:disabled) nor a disabled ancestor is enough.
const disabledOnly=selector=>selector.replace(/:is\([^()]*\)/g,'*').split(',').every(part=>
  /(?::disabled|\[aria-disabled=["']?true["']?\])$/.test(part.trim()));

test('a disabled selector cannot exempt an enabled control from text contrast',()=>{
  assert.ok(disabledOnly('.sb :is(.button,.jr-btn):disabled, .chat-send[aria-disabled=true]'));
  for(const selector of ['button:not(:disabled)','button:disabled, a','fieldset:disabled button','fieldset:disabled :is(input,select)','button[aria-disabled=false]'])
    assert.equal(disabledOnly(selector),false,selector);
});

test('text colours meet AA on every dark surface, controls meet 3:1, and ink-4 text is disabled',async()=>{
  const dark=tokens(await read('starbase-tokens.css'),'.sb'),value=name=>resolve(dark,dark[name]);
  for(const surface of ['--bg','--bg-1','--bg-2','--bg-3'])for(const text of ['--ink','--ink-2','--ink-3','--run','--queue','--prep','--err'])
    assert.ok(contrast(value(text),value(surface))>=4.5,`${text} on ${surface}`);
  assert.ok(contrast(value('--line-ctl'),value('--bg-2'))>=3,'control borders');
  for(const path of await files(dist,/\.css$/)){
    if(relative(dist,path).startsWith('themes'))continue;
    for(const rule of rules(await readFile(path,'utf8')))if(!disabledOnly(rule.selector))
      assert.doesNotMatch(rule.body,/(?:^|;)\s*(?:color|--btn-fg|--text-fg)\s*:\s*var\(--ink-4\)/,`${relative(dist,path)} ${rule.selector}`);
  }
});

test('the ink levels and font stacks are defined once, the new scale tokens are there, and the old names are gone',async()=>{
  for(const path of await files(dist,/\.css$/)){
    const name=relative(dist,path);if(name==='starbase-tokens.css'||name.startsWith('themes'))continue;
    for(const rule of rules(await readFile(path,'utf8')))if(/\.sb\b/.test(rule.selector))
      assert.doesNotMatch(rule.body,/--(ink(-[234])?|sans|display|mono):/,`${name} ${rule.selector} redefines an ink level or font stack`);
  }
  const css=await read('starbase-tokens.css'),dark=tokens(css,'.sb');
  for(const name of ['--fs-h2','--fs-h3','--num-hero','--num-xl','--num-l','--num-m','--w-thin','--w-light','--w-reg','--w-med','--s-1','--s-1h','--s-2','--s-3','--s-4','--s-5','--s-6','--s-8','--s-10','--s-12','--s-16','--s-24','--s-32',
    '--cols','--col-gap','--r-0','--r-xs','--r-s','--r-pill','--h-ctl','--h-touch','--z-base','--z-sticky','--z-topbar','--z-popover','--z-drawer','--z-sheet','--z-toast','--z-cover',
    '--t-instant','--t-quick','--t-base','--t-slow','--t-pulse','--ease-out','--ease-precise','--ease-io'])assert.ok(name in dark,name);
  for(const stack of ['--sans','--display','--mono'])assert.match(dark[stack],/"Noto Sans SC"/,stack+' reaches the Chinese shards');
  // --fill-other, --h-md and --shell-ease were renamed in v2; nothing defines or reads the old names now.
  // (Workshop theme packages may still list --fill-other; it no longer reaches any rule.)
  for(const name of ['--fill-other','--h-md'])assert.ok(!(name in dark),name);
  assert.ok(!('--shell-ease' in tokens(await read('portal-shell.css'),'.sb.root')));
  for(const path of await files(dist,/\.css$/))if(!relative(dist,path).startsWith('themes'))
    assert.doesNotMatch(await readFile(path,'utf8'),/var\(--(fill-other|h-md|shell-ease|shell-spring)\)/,relative(dist,path));
  assert.match(css,/@media \(max-width:759px\)\{\.sb\{--fs-h2:20px;--fs-h3:17px;--num-hero:52px;--num-xl:34px;--num-l:28px;--num-m:20px;--cols:4;--col-gap:12px\}\}/);
});

test('Chinese is self-hosted in GB 2312 shards that never hold up the first render',async()=>{
  const css=await read('fonts-sc.css'),faces=[...plain(css).matchAll(/@font-face\{([^}]*)\}/g)].map(match=>match[1]);
  assert.equal(faces.length,NOTO_SC_SHARDS);
  const covered=new Map(),gb2312=new TextDecoder('gb18030');
  for(const face of faces){
    assert.match(face,/font-family:'Noto Sans SC'/);assert.match(face,/font-display:swap/);assert.match(face,/font-weight:100 900/);
    const url=face.match(/url\('\.\/([^']+)'\)/)[1];assert.ok(STARBASE_ASSETS['/'+url],url+' is served');await readFile(join(dist,url));
    for(const part of face.match(/unicode-range:([^;]+)/)[1].split(',')){
      const [from,to=from]=part.replace('U+','').split('-').map(hex=>parseInt(hex,16));
      for(let point=from;point<=to;point++){assert.ok(!covered.has(point),`U+${point.toString(16)} is in two shards`);covered.set(point,url);}
    }
  }
  // GB 2312's 6763 Han characters; D7FA–D7FE are empty in GB 2312 (GB 18030 fills them).
  for(let high=0xB0;high<=0xF7;high++)for(let low=0xA1;low<=0xFE;low++){
    if(high===0xD7&&low>=0xFA)continue;
    const char=gb2312.decode(Uint8Array.of(high,low));if(char!=='�'&&char.length===1)assert.ok(covered.has(char.codePointAt(0)),`${char} has a shard`);
  }
  assert.doesNotMatch(plain(await read('fonts.css')),/Noto Sans SC/,'fonts.css stays small and render-blocking for Latin only');
  for(const page of ['index.html','signed-out.html']){
    const html=await read(page);
    assert.match(html,/<link rel="stylesheet" href="\.?\/fonts-sc\.css" media="print" data-chinese-fonts \/>/,page);
    assert.doesNotMatch(html,/rel="preload"[^>]*noto-sans-sc/,page+' preloads no Chinese shard');
  }
  assert.deepEqual((await files(dist,/\.(ttf|otf)$/i)).map(path=>relative(dist,path)),[],'no original font files in the repository');
  const readme=await read('vendor/fonts/README.md');assert.match(readme,/2894aab31764f10f29c421bdfd2340d3b382d384/);
  assert.match(await read('vendor/fonts/notosanssc-OFL.txt'),/SIL Open Font License, Version 1\.1/);
});
