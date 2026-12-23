// Visual & accessibility check for STARGATE's browser auth failure page across 1440 / 390 / 320 widths:
// renders dist/state.html + /state.css cleanly without page errors, broken assets, or horizontal overflow.
import assert from 'node:assert/strict';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {chromium} from 'playwright';
import {createPortalServer} from '../portal-server.mjs';

const dir=await mkdtemp(join(tmpdir(),'stargate-auth-state-ui-'));
let server,service,issuerServer,browser;
const errors=[];
try{
  issuerServer=http.createServer((req,res)=>{
    const origin=`http://127.0.0.1:${issuerServer.address().port}`;
    if(req.url==='/.well-known/openid-configuration'){
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({
        issuer:origin,authorization_endpoint:origin+'/authorize',token_endpoint:origin+'/token',jwks_uri:origin+'/jwks',
        response_types_supported:['code'],subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256'],
      }));
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>issuerServer.listen(0,'127.0.0.1',resolve));
  const issuerOrigin=`http://127.0.0.1:${issuerServer.address().port}`;

  const projectionPath=join(dir,'projection.sqlite');
  const pdb=new DatabaseSync(projectionPath);
  pdb.exec(`
    CREATE TABLE account_metadata(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE accounts(id TEXT PRIMARY KEY, username TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, enabled INTEGER NOT NULL);
    CREATE TABLE identity_users(id TEXT PRIMARY KEY, provider_pk INTEGER NOT NULL, epoch TEXT NOT NULL);
    CREATE TABLE identity_access(user_id TEXT NOT NULL, app_id TEXT NOT NULL, allowed INTEGER NOT NULL, expires REAL);
    CREATE TABLE identity_session_scopes(token_hash TEXT PRIMARY KEY, app_id TEXT NOT NULL, epoch TEXT NOT NULL);
  `);
  pdb.prepare('INSERT INTO account_metadata VALUES(?,?)').run('authority','authentik');
  pdb.prepare('INSERT INTO account_metadata VALUES(?,?)').run('initialized','1');
  pdb.prepare('INSERT INTO account_metadata VALUES(?,?)').run('updated_at',String(Date.now()));
  pdb.prepare('INSERT INTO accounts VALUES(?,?,?,?,?)').run('u1','alice','成员甲','member',1);
  pdb.prepare('INSERT INTO identity_users VALUES(?,?,?)').run('u1',1,'ep-1');
  pdb.prepare('INSERT INTO identity_access VALUES(?,?,?,?)').run('u1','amax',1,null);
  pdb.close();

  await writeFile(join(dir,'amax-identity.json'),JSON.stringify({
    issuer:issuerOrigin,clientId:'stargate-ui',clientSecret:'secret',portalOrigin:'https://portal.example',
    bridgeKey:'bridge',projectionDatabase:projectionPath,
  }));

  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const origin=`http://127.0.0.1:${port}`;
  ({server,service}=await createPortalServer({database:join(dir,'portal.sqlite'),origin,secure:false,bridge:async()=>({})}));
  clearInterval(service.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));

  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  for(const width of [1440,390,320]){
    const ctx=await browser.newContext({viewport:{width,height:760},reducedMotion:'reduce'});
    const page=await ctx.newPage();page.setDefaultTimeout(15000);
    const badAssets=[];
    page.on('pageerror',e=>errors.push(`${width}: `+e.message));
    page.on('response',r=>{if(r.url().startsWith(origin)&&!r.url().includes('/auth/callback')&&r.status()>=400)badAssets.push(`${r.status()} ${r.url()}`);});

    const resp=await page.goto(origin+'/auth/callback?code=stale&state=expired');
    assert.equal(resp.status(),401);
    assert.equal(await page.locator('#so-title').innerText(),'需要重新登录');
    assert.equal(await page.locator('.so-scope').innerText(),'当前登录已失效，请重新登录。');
    const buttons=await page.locator('.so-actions a.so-button').evaluateAll(nodes=>nodes.map(n=>({
      text:n.textContent.trim(),href:n.getAttribute('href'),height:Math.round(n.getBoundingClientRect().height),
    })));
    assert.equal(buttons.length,2);
    assert.equal(buttons[0].text,'重新登录');assert.equal(buttons[0].href,'/auth/login');
    assert.equal(buttons[1].text,'回主站');assert.equal(buttons[1].href,'https://portal.example/');
    for(const b of buttons)assert.ok(b.height>=43.99,`touch target >=44 at ${width}: ${JSON.stringify(b)}`);

    const markWidth=await page.locator('.so-mark .wordmark').evaluate(el=>Math.round(el.getBoundingClientRect().width));
    assert.ok(markWidth>=150&&markWidth<=220,`wordmark sized cleanly (${markWidth}px) at ${width}`);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`no horizontal overflow at ${width}`);
    assert.deepEqual(badAssets,[],'all stylesheets load 200');
    await ctx.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS auth state page UI smoke (1440 / 390 / 320)');
}finally{
  await browser?.close();
  if(server)await new Promise(resolve=>{server.closeAllConnections?.();server.close(resolve);});
  if(issuerServer)await new Promise(resolve=>{issuerServer.closeAllConnections?.();issuerServer.close(resolve);});
  await rm(dir,{recursive:true,force:true});
}
