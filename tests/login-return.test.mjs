// Where signing in returns to, and which addresses open a task. Only an in-app hash or a known guide chapter is ever followed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {generateKeyPairSync,createSign} from 'node:crypto';
import {centralLogin,returnRoute as serverReturn,returnLocation as serverLocation} from '../accounts/oidc.mjs';
import {chapters} from '../guide.mjs';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';
import {returnRoute,returnLocation,jobForRoute,pageForRoute} from '../dist/navigation.js';

test('sign-in returns only to a page or known guide chapter of this site',()=>{
  for(const value of ['#jobs','#jobs/7c4ada62-ebcc-4bc3-87c6-e6495e632870','#datasets/transfers','#admin/members']){
    assert.equal(returnRoute(value),value);assert.equal(serverReturn(value),value);
    assert.equal(returnLocation(value),'/'+value);assert.equal(serverLocation(value),'/'+value);
  }
  for(const value of ['/guide',...chapters.map(c=>'/guide/'+c.id),'/guide/training#section-2']){
    assert.equal(returnRoute(value),value,value);assert.equal(serverReturn(value),value,value);
    assert.equal(returnLocation(value),value,value);assert.equal(serverLocation(value),value,value);
  }
  for(const value of [
    null,undefined,'','#','jobs','/#jobs','https://elsewhere.example/','//elsewhere.example',
    '//elsewhere.example/guide/start','/guide/unknown','/guide/../../etc','/guide/start?a=1',
    '/guide/start#<b>','/guide/start\nLocation: x','/resume','/auth/login','/api/call',
    '#jobs?x=1','#jobs/<b>','#'+'a'.repeat(200),'#jobs\nLocation: x',
  ]){
    assert.equal(returnRoute(value),null,String(value));assert.equal(serverReturn(value),'',String(value));
    assert.equal(returnLocation(value),'/',String(value));assert.equal(serverLocation(value),'/',String(value));
  }
});

test('#jobs/<id> opens the tasks page with that task',()=>{
  assert.equal(jobForRoute('#jobs/7c4ada62-ebcc-4bc3-87c6-e6495e632870'),'7c4ada62-ebcc-4bc3-87c6-e6495e632870');
  assert.equal(jobForRoute('jobs/abc'),'abc');
  assert.equal(pageForRoute('#jobs/abc'),'jobs');
  for(const value of ['#jobs','#jobs/','#jobs/-x','#jobs/a/b','#jobs/'+'a'.repeat(65),'#datasets/abc'])assert.equal(jobForRoute(value),null,value);
  assert.equal(pageForRoute('#jobs'),'jobs');assert.equal(pageForRoute('#jobs/a/b'),null);
});

test('protected guide routes keep the chapter across sign-in and reject forged next targets',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'stargate-guide-return-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bootstrap=join(dir,'bootstrap.json'),password='Guide-Return-Fixture-2026!';
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const home=`http://home.test:${port}`,team=`http://team.test:${port}`;
  const {server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),bootstrap,origin:home,secure:false,bridge:async()=>({}),
    teams:[{id:'vision',name:'视觉组',origin:team,machines:[MACHINES[0].id],bridge:async()=>({})}],
  });
  for(const portal of service.portals)clearInterval(portal.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));

  const req=(host,path,{method='GET',headers={},body}={})=>new Promise((resolve,reject)=>{
    const r=http.request({host:'127.0.0.1',port,path,method,headers:{Host:host,...headers}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
    });
    r.on('error',reject);if(body)r.write(body);r.end();
  });

  // Signed-out visitor on a protected guide chapter or alias carries that chapter in next.
  for(const [path,expectedNext] of [
    ['/guide','/guide'],
    ['/guide/training','/guide/training'],
    ['/guide/projects','/guide/development'],
  ]){
    const moved=await req(`home.test:${port}`,path);
    assert.equal(moved.status,302,path);
    assert.equal(moved.headers.location,'/auth/login?next='+encodeURIComponent(expectedNext),path);
  }
  assert.equal((await req(`home.test:${port}`,'/guide/does-not-exist')).status,404);

  // Already signed in: /auth/login follows known guide chapters without double-slash open redirect.
  const login=await req(`home.test:${port}`,'/api/login',{
    method:'POST',
    headers:{'Content-Type':'application/json',Origin:home},
    body:JSON.stringify({username:'admin',password,client:'browser'}),
  });
  assert.equal(login.status,200);
  const Cookie=login.headers['set-cookie'][0].split(';')[0];

  for(const [next,expected] of [
    ['/guide','/guide'],
    ['/guide/training','/guide/training'],
    ['/guide/training#section-2','/guide/training#section-2'],
    ['#jobs/abc','/#jobs/abc'],
    ['/guide/nope','/'],
    ['//evil.example/guide/start','/'],
    ['https://evil.example/','/'],
  ]){
    const res=await req(`home.test:${port}`,'/auth/login?next='+encodeURIComponent(next),{headers:{Cookie}});
    assert.equal(res.status,302,next);
    assert.equal(res.headers.location,expected,next);
  }
});

test('OIDC centralLogin preserves a guide chapter and discards forged targets after callback',async t=>{
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...publicKey.export({format:'jwk'}),kid:'test-key-1',use:'sig',alg:'RS256'};
  let lastAuth;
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
        const header=Buffer.from(JSON.stringify({alg:'RS256',typ:'JWT',kid:jwk.kid})).toString('base64url');
        const now=Math.floor(Date.now()/1000);
        const payload=Buffer.from(JSON.stringify({
          iss:origin,sub:'uid-1',aud:'stargate-test',exp:now+300,iat:now,nonce:lastAuth.nonce,preferred_username:'alice',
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
  t.after(()=>new Promise(resolve=>issuerServer.close(resolve)));
  const issuerOrigin=`http://127.0.0.1:${issuerServer.address().port}`;
  const service={
    accounts:{
      config:{issuer:issuerOrigin,clientId:'stargate-test',clientSecret:'secret-1',portalOrigin:'https://portal.example'},
      oidcSession:()=>'session-tok-1',
    },
    refreshAccounts(){},
    save(){},
  };
  const handler=centralLogin(service,'http://127.0.0.1:4100',false);
  const invoke=async(path,cookieHeader='')=>{
    const headersOut={};let status=0;
    const res={writeHead(code,h){status=code;Object.assign(headersOut,h);},end(){}};
    const handled=await handler({url:path,method:'GET',headers:cookieHeader?{cookie:cookieHeader}:{}},res,{},tok=>`team_session=${tok}`);
    assert.equal(handled,true);
    return {status,headers:headersOut};
  };
  for(const [next,expectedLocation] of [
    ['/guide/training','/guide/training'],
    ['/guide/training#section-2','/guide/training#section-2'],
    ['#jobs/run-1','/#jobs/run-1'],
    ['/guide/nope','/'],
    ['//evil.example/guide/start','/'],
    ['https://evil.example/','/'],
  ]){
    const start=await invoke('/auth/login?next='+encodeURIComponent(next));
    assert.equal(start.status,302);
    const authUrl=new URL(start.headers.Location);
    lastAuth={state:authUrl.searchParams.get('state'),nonce:authUrl.searchParams.get('nonce')};
    const txCookie=start.headers['Set-Cookie'][0].split(';')[0];
    const finish=await invoke(`/auth/callback?code=ok&state=${encodeURIComponent(lastAuth.state)}`,txCookie);
    assert.equal(finish.status,302,next);
    assert.equal(finish.headers.Location,expectedLocation,next);
  }
});
