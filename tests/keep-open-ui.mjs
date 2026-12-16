// Panels rebuilt on every refresh keep the sections a person opened or closed (dist/keep-open.js).
// The list below is rebuilt the way the transfer list is: cards keyed by transfer, an overflow
// section whose count changes, and an ⓘ note.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {chromium} from 'playwright';

const root=resolve(import.meta.dirname,'../dist'),origin='https://keep-open.test';
const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
try{
  const page=await browser.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="transfer-list"></div>'});
    return route.fulfill({contentType:'text/javascript',body:await readFile(resolve(root,'.'+url.pathname))});
  });
  await page.goto(origin);
  await page.evaluate(async()=>{
    const {keepOpen}=await import('/keep-open.js'),list=document.querySelector('#transfer-list');
    window.build=ids=>keepOpen(list,()=>{
      list.replaceChildren();
      list.insertAdjacentHTML('beforeend','<details class="ui-info"><summary aria-label="说明">i</summary><p>传输说明</p></details><details class="transfer-options" open><summary><span>选项</span></summary></details>');
      const overflow=document.createElement('details');overflow.className='transfer-overflow';overflow.innerHTML=`<summary>还有 ${ids.length} 项需要处理</summary>`;list.append(overflow);
      for(const id of ids){const card=document.createElement('article');card.dataset.transferId=id;card.innerHTML='<details class="transfer-details"><summary>任务详情</summary><p>'+id+'</p></details>';overflow.append(card);}
    });
    window.state=()=>Object.fromEntries([...list.querySelectorAll('details')].map(node=>[(node.closest('[data-transfer-id]')?.dataset.transferId||'')+node.className,node.open]));
  });
  await page.evaluate(()=>build(['a','b','c']));
  // Open the ⓘ, the overflow, transfer b's details; close the options that start open.
  await page.evaluate(()=>{for(const selector of ['.ui-info','.transfer-overflow','[data-transfer-id=b] details'])document.querySelector(selector).open=true;document.querySelector('.transfer-options').open=false;});
  // A refresh: transfer a finished and left, d is new, so the overflow count changed too.
  await page.evaluate(()=>build(['b','c','d']));
  assert.deepEqual(await page.evaluate(()=>state()),{'ui-info':true,'transfer-options':false,'transfer-overflow':true,
    'btransfer-details':true,'ctransfer-details':false,'dtransfer-details':false},'kept by transfer, by label and class; new ones keep their default');
  assert.equal(await page.locator('[data-transfer-id=b] details').isVisible(),true);
  // Local imports: each import's conflict list starts open; one closed by hand stays closed while
  // the list is rebuilt every 2 s, and the other import's list keeps its default.
  await page.evaluate(()=>{const list=document.querySelector('#transfer-list');window.imports=ops=>import('/keep-open.js').then(({keepOpen})=>keepOpen(list,()=>{
    list.innerHTML=ops.map(op=>`<li data-local-op="${op}"><details class="dr-local-conflicts" open><summary>冲突文件（${op.length} 个）</summary></details></li>`).join('');}));});
  await page.evaluate(()=>imports(['op-1','op-22']));await page.evaluate(()=>{document.querySelector('[data-local-op=op-1] details').open=false;});
  await page.evaluate(()=>imports(['op-22','op-1']));
  assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('[data-local-op]')].map(node=>[node.dataset.localOp,node.querySelector('details').open])),[['op-22',true],['op-1',false]]);
  await page.evaluate(()=>build(['a','b','c']));
  // Everything closed, including the section that starts open: a rebuild keeps it all closed.
  await page.evaluate(()=>{for(const node of document.querySelectorAll('details'))node.open=false;build(['b']);});
  assert.equal(await page.evaluate(()=>document.querySelectorAll('details[open]').length),0);
  assert.deepEqual(errors,[]);console.log('keep-open PASS');
}finally{await browser.close();}
