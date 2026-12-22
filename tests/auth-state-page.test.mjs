// Browser auth failures (/auth/callback, /auth/login) render dist/state.html with plain-Chinese
// status copy (expired, denied, unavailable), while API routes continue to return JSON.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {generateKeyPairSync,createSign} from 'node:crypto';
import {authFailureView} from '../accounts/oidc.mjs';
import {createPortalServer} from '../portal-server.mjs';

test('authFailureView maps expired, denied, rate-limited, and upstream fault errors cleanly',()=>{
  const opts={portalOrigin:'https://portal.example'};

  const expired=authFailureView(Object.assign(Error('登录验证已失效'),{status:401}),{...opts,next:'/guide/training'});
  assert.equal(expired.httpStatus,401);
  assert.equal(expired.title,'需要重新登录');
  assert.equal(expired.message,'当前登录已失效，重新登录后回到刚才的页面。');
  assert.deepEqual(expired.actions,[
    {label:'重新登录',href:'/auth/login?next=%2Fguide%2Ftraining',primary:true},
    {label:'回主站',href:'https://portal.example/'},
  ]);

  const expiredNoNext=authFailureView(Object.assign(Error('登录验证已失效'),{status:401}),opts);
  assert.equal(expiredNoNext.message,'当前登录已失效，请重新登录。');
  assert.equal(expiredNoNext.actions[0].href,'/auth/login');

  const forgedNext=authFailureView(Object.assign(Error('登录验证已失效'),{status:401}),{...opts,next:'https://evil.example/'});
  assert.equal(forgedNext.message,'当前登录已失效，请重新登录。','forged next does not promise returning to previous page');
  assert.equal(forgedNext.actions[0].href,'/auth/login','forged next is discarded');

  const invalidGrant=authFailureView(Object.assign(Error('invalid_grant'),{error:'invalid_grant',next:'#jobs/run-1'}),opts);
  assert.equal(invalidGrant.httpStatus,401);
  assert.equal(invalidGrant.title,'需要重新登录');
  assert.equal(invalidGrant.message,'当前登录已失效，重新登录后回到刚才的页面。');
  assert.equal(invalidGrant.actions[0].href,'/auth/login?next=%23jobs%2Frun-1');

  const denied=authFailureView(Object.assign(Error('无权进入'),{status:403}),opts);
  assert.equal(denied.httpStatus,403);
  assert.equal(denied.title,'此账号暂不能使用 STARGATE');
  assert.deepEqual(denied.actions,[
    {label:'查看服务状态',href:'https://portal.example/account#amax',primary:true},
    {label:'回主站',href:'https://portal.example/'},
  ]);

  const accessDenied=authFailureView(Object.assign(Error('access_denied'),{error:'access_denied'}),opts);
  assert.equal(accessDenied.httpStatus,403);
  assert.equal(accessDenied.title,'此账号暂不能使用 STARGATE');

  const fault=authFailureView(Error('fetch failed'),opts);
  assert.equal(fault.httpStatus,503);
  assert.equal(fault.title,'暂时无法确认账号状态');
  assert.equal(fault.message,'请稍后重试，暂时不用改密码。');
  assert.deepEqual(fault.actions,[
    {label:'重试',href:'/auth/login',primary:true},
    {label:'回主站',href:'https://portal.example/'},
  ]);

  const limited=authFailureView(Object.assign(Error('too many'),{status:429}),opts);
  assert.equal(limited.httpStatus,429);
  assert.equal(limited.title,'暂时无法确认账号状态');
  assert.match(limited.message,/请求较多/);
});

test('portal renders state.html for /auth/callback and /auth/login failures while keeping /api/* JSON',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'stargate-auth-state-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));

  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),kid:'state-key-1',use:'sig',alg:'RS256'};
  let lastAuth,tokenMode='ok',tokenClaims={team_id:'user-allowed',portal_pk:101};

  const issuerServer=http.createServer((req,res)=>{
    const url=new URL(req.url,`http://127.0.0.1:${issuerServer.address().port}`);
    const origin=url.origin;
    if(url.pathname==='/.well-known/openid-configuration'){
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({
        issuer:origin,
        authorization_endpoint:origin+'/authorize',
        token_endpoint:origin+'/token',
        jwks_uri:origin+'/jwks',
        response_types_supported:['code'],
        subject_types_supported:['public'],
        id_token_signing_alg_values_supported:['RS256'],
      }));
    }
    if(url.pathname==='/jwks'){
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({keys:[jwk]}));
    }
    if(url.pathname==='/token'&&req.method==='POST'){
      let raw='';req.on('data',c=>raw+=c);req.on('end',()=>{
        if(tokenMode==='down'){res.writeHead(502,{'Content-Type':'application/json'});return res.end('{"error":"server_error"}');}
        const header=Buffer.from(JSON.stringify({alg:'RS256',typ:'JWT',kid:jwk.kid})).toString('base64url');
        const now=Math.floor(Date.now()/1000);
        const payload=Buffer.from(JSON.stringify({
          iss:origin,sub:'sub-1',aud:'stargate-state-test',exp:now+300,iat:now,nonce:lastAuth.nonce,...tokenClaims,
        })).toString('base64url');
        const signer=createSign('RSA-SHA256');signer.update(`${header}.${payload}`);
        const sig=signer.sign(privateKey).toString('base64url');
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({access_token:'at-1',token_type:'Bearer',id_token:`${header}.${payload}.${sig}`}));
      });
      return;
    }
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>issuerServer.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{issuerServer.closeAllConnections?.();issuerServer.close(resolve);}));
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
  pdb.prepare('INSERT INTO accounts VALUES(?,?,?,?,?)').run('user-allowed','alice','成员甲','member',1);
  pdb.prepare('INSERT INTO accounts VALUES(?,?,?,?,?)').run('user-denied','bob','成员乙','member',1);
  pdb.prepare('INSERT INTO identity_users VALUES(?,?,?)').run('user-allowed',101,'ep-1');
  pdb.prepare('INSERT INTO identity_users VALUES(?,?,?)').run('user-denied',102,'ep-1');
  pdb.prepare('INSERT INTO identity_access VALUES(?,?,?,?)').run('user-allowed','amax',1,null);
  pdb.prepare('INSERT INTO identity_access VALUES(?,?,?,?)').run('user-denied','amax',0,null);
  pdb.close();

  await writeFile(join(dir,'amax-identity.json'),JSON.stringify({
    issuer:issuerOrigin,
    clientId:'stargate-state-test',
    clientSecret:'secret-state-test',
    portalOrigin:'https://portal.example',
    bridgeKey:'bridge-test',
    projectionDatabase:projectionPath,
  }));

  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const origin=`http://127.0.0.1:${port}`;
  const {server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),origin,secure:false,bridge:async()=>({}),
  });
  clearInterval(service.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections?.();server.close(resolve);}));

  const logged=[];
  t.mock.method(console,'error',(...args)=>logged.push(args.join(' ')));

  const req=(path,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
    const r=http.request({host:'127.0.0.1',port,path,method,headers:{Connection:'close',...headers}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
    });
    r.on('error',reject);if(body)r.write(body);r.end();
  });

  // 1. Static /state.css is served cleanly, while raw /state.html is not exposed.
  assert.equal((await req('/state.css')).status,200);
  assert.equal((await req('/state.html')).status,404);

  // 2. Expired / missing callback state -> 401 HTML page (not raw JSON).
  const expired=await req('/auth/callback?code=stale&state=missing-tx');
  assert.equal(expired.status,401);
  assert.match(expired.headers['content-type'],/text\/html/);
  assert.match(expired.headers['cache-control'],/no-store/);
  assert.match(expired.text,/<h1 id="so-title">需要重新登录<\/h1>/);
  assert.match(expired.text,/当前登录已失效，请重新登录。/);
  assert.match(expired.text,/href="\/auth\/login"[^>]*>重新登录<\/a>/);
  assert.match(expired.text,/href="https:\/\/portal\.example\/"[^>]*>回主站<\/a>/);
  assert.doesNotMatch(expired.text,/\{\{/);

  // 2b. Expired transaction owned by this browser keeps next on 重新登录; wrong cookie never learns next.
  const startLogin=async(next='')=>{
    const start=await req('/auth/login'+(next?'?next='+encodeURIComponent(next):''));
    assert.equal(start.status,302);
    const authUrl=new URL(start.headers.location);
    lastAuth={state:authUrl.searchParams.get('state'),nonce:authUrl.searchParams.get('nonce')};
    return {state:lastAuth.state,cookie:start.headers['set-cookie'][0].split(';')[0]};
  };
  const txExpired=await startLogin('/guide/training');
  const foreign=await req(`/auth/callback?code=ok&state=${encodeURIComponent(txExpired.state)}`,{headers:{Cookie:'amax_oidc='+'0'.repeat(64)}});
  assert.equal(foreign.status,401);
  assert.match(foreign.text,/href="\/auth\/login"[^>]*>重新登录<\/a>/,'wrong browser cookie never leaks next');
  const realNow=Date.now;
  try{
    Date.now=()=>realNow()+360000;
    const ownedExpired=await req(`/auth/callback?code=ok&state=${encodeURIComponent(txExpired.state)}`,{headers:{Cookie:txExpired.cookie}});
    assert.equal(ownedExpired.status,401);
    assert.match(ownedExpired.text,/当前登录已失效，重新登录后回到刚才的页面。/);
    assert.match(ownedExpired.text,/href="\/auth\/login\?next=%2Fguide%2Ftraining"[^>]*>重新登录<\/a>/,'same browser keeps next after expiry');
  }finally{Date.now=realNow;}

  // 3. Denied user (no amax access) -> 403 HTML page with 查看服务状态 + 回主站.
  tokenMode='ok';tokenClaims={team_id:'user-denied',portal_pk:102};
  const txDenied=await startLogin('/guide/training');
  const denied=await req(`/auth/callback?code=ok&state=${encodeURIComponent(txDenied.state)}`,{headers:{Cookie:txDenied.cookie}});
  assert.equal(denied.status,403);
  assert.match(denied.headers['content-type'],/text\/html/);
  assert.match(denied.text,/<h1 id="so-title">此账号暂不能使用 STARGATE<\/h1>/);
  assert.match(denied.text,/href="https:\/\/portal\.example\/account#amax"[^>]*>查看服务状态<\/a>/);
  assert.match(denied.text,/href="https:\/\/portal\.example\/"[^>]*>回主站<\/a>/);

  // 4. Upstream OIDC fault -> 503 HTML page preserving original next on 重试 button.
  tokenMode='down';
  const txFault=await startLogin('/guide/training');
  const fault=await req(`/auth/callback?code=ok&state=${encodeURIComponent(txFault.state)}`,{headers:{Cookie:txFault.cookie}});
  assert.equal(fault.status,503);
  assert.match(fault.headers['content-type'],/text\/html/);
  assert.match(fault.text,/<h1 id="so-title">暂时无法确认账号状态<\/h1>/);
  assert.match(fault.text,/请稍后重试，暂时不用改密码。/);
  assert.match(fault.text,/href="\/auth\/login\?next=%2Fguide%2Ftraining"[^>]*>重试<\/a>/);
  assert.match(fault.text,/href="https:\/\/portal\.example\/"[^>]*>回主站<\/a>/);

  // 5. Stale identity projection -> 503 HTML page preserving #jobs/<id> on 重试 button.
  tokenMode='ok';tokenClaims={team_id:'user-allowed',portal_pk:101};
  service.accounts.db.prepare("UPDATE account_metadata SET value=? WHERE key='updated_at'").run(String(Date.now()-120000));
  const txStale=await startLogin('#jobs/demo-42');
  const stale=await req(`/auth/callback?code=ok&state=${encodeURIComponent(txStale.state)}`,{headers:{Cookie:txStale.cookie}});
  assert.equal(stale.status,503);
  assert.match(stale.headers['content-type'],/text\/html/);
  assert.match(stale.text,/<h1 id="so-title">暂时无法确认账号状态<\/h1>/);
  assert.match(stale.text,/href="\/auth\/login\?next=%23jobs%2Fdemo-42"[^>]*>重试<\/a>/);

  // 5b. Each auth page failure wrote a server log line without leaking cookies or secrets.
  assert.ok(logged.length>=4,'server logs each auth failure');
  for(const line of logged){
    assert.match(line,/^\[auth\] \/auth\/(callback|login) failed \((401|403|503)\):/);
    assert.doesNotMatch(line,/secret-state-test|amax_oidc=/);
  }

  // 6. API requests STILL return JSON (never HTML) on 401/403/503!
  const api401=await req('/api/call',{
    method:'POST',
    headers:{'Content-Type':'application/json',Origin:origin},
    body:JSON.stringify({operation:'state',args:{}}),
  });
  assert.equal(api401.status,401);
  assert.match(api401.headers['content-type'],/application\/json/);
  assert.equal(typeof JSON.parse(api401.text).error,'string');

  const apiLogin409=await req('/api/login',{
    method:'POST',
    headers:{'Content-Type':'application/json',Origin:origin},
    body:JSON.stringify({username:'alice',password:'x',client:'browser'}),
  });
  assert.equal(apiLogin409.status,409);
  assert.match(apiLogin409.headers['content-type'],/application\/json/);
  assert.equal(JSON.parse(apiLogin409.text).url,'/auth/login');

  // Only an authenticated cookie may initiate cross-site logout. The
  // authorization code goes through the signed, loopback provider above.
  const {db}=service.accounts;
  const callback=(tx,browser='')=>req('/auth/callback?code=ok&state='+encodeURIComponent(tx.state),{
    headers:{Cookie:[tx.cookie,browser].filter(Boolean).join('; ')},
  });
  const call=(operation,cookie,extra={})=>req('/api/call',{method:'POST',
    headers:{'Content-Type':'application/json',Origin:origin,Cookie:cookie,...extra},
    body:JSON.stringify({operation,args:{next:'https://ignored.example/'},...(extra.Origin===''?{client:{name:'gpuctl',protocol:2}}:{})})});
  const sessionCookie=response=>response.headers['set-cookie'].find(value=>value.startsWith('amax_session=')).split(';')[0];
  const retry=response=>{
    assert.equal(response.status,302);
    const target=new URL(response.headers.location);
    assert.equal(target.searchParams.get('prompt'),'login');
    lastAuth={state:target.searchParams.get('state'),nonce:target.searchParams.get('nonce')};
    return {state:lastAuth.state,cookie:response.headers['set-cookie'][0].split(';')[0]};
  };
  db.prepare("UPDATE account_metadata SET value=? WHERE key='updated_at'").run(String(Date.now()));
  const fresh=Math.floor(Date.now()/1000);
  tokenClaims={...tokenClaims,sid:'synthetic-browser-login',auth_time:fresh};
  const noSchema=await callback(await startLogin());
  assert.equal(noSchema.status,503);
  assert.match(noSchema.text,/暂时无法确认/);
  assert.ok(!noSchema.headers['set-cookie']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM login_sessions_v2').get().n,0);
  db.exec(`CREATE TABLE web_logins(app_id TEXT,session_key TEXT,sid_hash TEXT,expires_at INTEGER,PRIMARY KEY(app_id,session_key));
    CREATE TABLE ended_web_logins(sid_hash TEXT PRIMARY KEY,last_seen_at INTEGER);`);
  const tx=await startLogin('#jobs/demo-42');
  const login=await callback(tx),browser=sessionCookie(login);
  assert.equal(login.headers.location,'/#jobs/demo-42');
  assert.equal((await callback(tx)).status,401);
  assert.ok(sessionCookie(await callback(await startLogin(),browser))===browser);
  assert.equal(JSON.parse((await call('state',browser)).text).logoutTogether,undefined);
  service.accounts.config.one_sign_out=true;
  const state=await call('state',browser);
  assert.equal(JSON.parse(state.text).logoutTogether,true);
  const cli=service.accounts.sessions.issue({userId:'user-allowed',username:'alice',role:'member'});
  const local=await call('logout',browser,{Authorization:'Bearer '+cli});
  assert.equal(local.status,200);
  assert.ok(!local.headers['set-cookie']);
  assert.equal(JSON.parse(local.text).result.endSession,undefined);
  assert.equal((await call('logout',browser,{Origin:'https://foreign.example'})).status,403);
  assert.equal((await call('logout',browser,{Origin:''})).status,403);
  db.exec("CREATE TRIGGER stop BEFORE DELETE ON web_logins BEGIN SELECT RAISE(ABORT,'stop'); END");
  const failed=await call('logout',browser);
  assert.equal(failed.status,503);
  assert.equal(JSON.parse(failed.text).error,'暂时无法退出，请稍后再试');
  assert.ok(!failed.headers['set-cookie']);
  assert.equal((await call('state',browser)).status,200);
  db.exec('DROP TRIGGER stop');
  const ended=await call('logout',browser);
  assert.equal(ended.status,200);
  assert.equal(JSON.parse(ended.text).result.endSession,issuerOrigin+'/end-session/?client_id=stargate-state-test');
  assert.ok(ended.headers['set-cookie'].some(value=>value.startsWith('amax_session=;')&&value.includes('Max-Age=0')));
  assert.equal((await call('state',browser)).status,401);

  const first=await startLogin('/guide/training#section-2'),again=retry(await callback(first));
  assert.ok(first.state!==again.state&&first.cookie!==again.cookie);
  const refused=await callback(again);
  assert.equal(refused.status,401);
  assert.ok(!refused.headers.location&&!refused.headers['set-cookie']);
  assert.match(refused.text,/next=%2Fguide%2Ftraining%23section-2/);
  const {sid_hash:digest}=db.prepare('SELECT sid_hash FROM ended_web_logins').get();
  const visible=JSON.stringify([logged,state,ended,refused]);
  assert.ok(!visible.includes(tokenClaims.sid)&&!visible.includes(digest));
  tokenClaims={...tokenClaims,sid:'old-login',auth_time:fresh-30*86400};
  const renew=retry(await callback(await startLogin('#jobs/demo-42')));
  tokenClaims={...tokenClaims,sid:'new-login',auth_time:fresh};
  assert.equal((await callback(renew)).headers.location,'/#jobs/demo-42');
});
