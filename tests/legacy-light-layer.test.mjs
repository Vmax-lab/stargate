// The old light layer (styles.css, workspace.css) is retired (V2-F2): its last live rules moved into the page
// stylesheets on tokens. Nothing may link, serve or ship either file again; the portal answers 404 for them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,access} from 'node:fs/promises';
import {resolve} from 'node:path';
import {STARBASE_ASSETS} from '../frontend-assets.mjs';

const root=resolve(import.meta.dirname,'..'),RETIRED=['styles.css','workspace.css'];
const exists=path=>access(path).then(()=>true,()=>false);

test('the retired light-layer stylesheets are gone and nothing links or serves them',async()=>{
  for(const name of RETIRED){
    assert.equal(await exists(resolve(root,'dist',name)),false,`dist/${name} is back`);
    assert.equal(STARBASE_ASSETS['/'+name],undefined,`frontend-assets.mjs lists ${name}`);
    const pattern=new RegExp(name.replace('.','\\.'));
    for(const file of ['dist/index.html','dist/login.html','dist/signed-out.html','portal-server.mjs','frontend-assets.mjs'])
      assert.doesNotMatch(await readFile(resolve(root,file),'utf8'),pattern,`${file} references ${name}`);
  }
});
