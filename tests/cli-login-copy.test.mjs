// CLI login/register/logout copy: distinguishes central vs team vs local strictly from /runtime.js
// (never guessing from the hostname), falls back clearly when mode cannot be confirmed, keeps
// --json and --password-stdin stdout/exit-code contracts unchanged, and verifies interactive PTY.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {createPortalServer} from '../portal-server.mjs';
import {MACHINES} from '../dist/machines.js';
import {parseRuntimeSite,detectSiteMode,loginGuidance,centralRegisterGuidance,formatAuthHint} from '../client-login-copy.mjs';

const cliPath=fileURLToPath(new URL('../cli.mjs',import.meta.url));

function runCli(args,{stdin}={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cliPath,...args],{stdio:[stdin===undefined?'ignore':'pipe','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',chunk=>stdout+=chunk);
    child.stderr.on('data',chunk=>stderr+=chunk);
    child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));
    if(stdin!==undefined){child.stdin.write(stdin);child.stdin.end();}
  });
}

function runCliPty(args,inputText=''){
  const py=`
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
cmd = sys.argv[2:]
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
payload = sys.argv[1].encode('utf-8')
sent = False
chunks = []
deadline = time.time() + 15
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            data = os.read(master, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
        joined = b''.join(chunks)
        if payload and not sent and (b'Password:' in joined or b'\\xe7\\x94\\xa8\\xe6\\x88\\xb7\\xe5\\x90\\x8d:' in joined):
            os.write(master, payload)
            sent = True
    elif proc.poll() is not None:
        break
code = proc.wait(timeout=5)
while True:
    r, _, _ = select.select([master], [], [], 0.05)
    if not r:
        break
    try:
        data = os.read(master, 4096)
    except OSError:
        break
    if not data:
        break
    chunks.append(data)
os.close(master)
sys.stdout.buffer.write(b''.join(chunks))
sys.exit(code)
`;
  return new Promise((resolve,reject)=>{
    const child=spawn('python3',['-c',py,inputText,process.execPath,cliPath,...args],{stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',c=>stdout+=c);
    child.stderr.on('data',c=>stderr+=c);
    child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));
  });
}

test('parseRuntimeSite and loginGuidance rely strictly on /runtime.js, never on the hostname',()=>{
  const central=parseRuntimeSite('globalThis.GPUQ_OWN_ACCOUNTS=false;globalThis.GPUQ_CENTRAL_IDENTITY={"portal":"https://www.example"};globalThis.GPUQ_SITE=null;');
  assert.deepEqual(central,{mode:'central',siteName:null,portalOrigin:'https://www.example'});
  // Even if the hostname looks like a team subdomain, /runtime.js decides the mode.
  const centralText=loginGuidance('https://team-looking.example',central);
  assert.match(centralText,/目标站点：STARGATE（https:\/\/team-looking\.example）/);
  assert.match(centralText,/登录 STARGATE，请输入统一用户名和密码。/);
  assert.doesNotMatch(centralText,/独立账号/);
  assert.match(centralRegisterGuidance('https://gpu.example',central),/https:\/\/www\.example\/register/);

  const team=parseRuntimeSite('globalThis.GPUQ_OWN_ACCOUNTS=true;globalThis.GPUQ_CENTRAL_IDENTITY=null;globalThis.GPUQ_SITE={"name":"视觉组"};');
  assert.deepEqual(team,{mode:'team',siteName:'视觉组',portalOrigin:null});
  // Even if the hostname looks like a main site, /runtime.js says team.
  const teamText=loginGuidance('https://amax.example',team);
  assert.match(teamText,/目标站点：视觉组团队站（https:\/\/amax\.example）/);
  assert.match(teamText,/请使用该团队站的独立账号。/);
  assert.doesNotMatch(teamText,/统一用户名/);
  assert.equal(centralRegisterGuidance('https://amax.example',team),null);

  const unnamedTeam=parseRuntimeSite('globalThis.GPUQ_OWN_ACCOUNTS=true;globalThis.GPUQ_CENTRAL_IDENTITY=null;globalThis.GPUQ_SITE=null;');
  assert.match(loginGuidance('https://v.example',unnamedTeam),/目标站点：团队站（https:\/\/v\.example）/);

  const local=parseRuntimeSite('globalThis.GPUQ_OWN_ACCOUNTS=false;globalThis.GPUQ_CENTRAL_IDENTITY=null;globalThis.GPUQ_SITE={"name":"示例组"};');
  assert.deepEqual(local,{mode:'local',siteName:'示例组',portalOrigin:null});
  assert.match(loginGuidance('https://local.example',local),/目标站点：示例组（https:\/\/local\.example）\n请输入本站账号的用户名和密码。/);

  for(const bad of ['',null,'not runtime js','globalThis.GPUQ_OWN_ACCOUNTS=false;']){
    const unknown=parseRuntimeSite(bad);
    assert.equal(unknown.mode,'unknown');
    // Hostnames containing "team" or "amax" must never cause mode guessing.
    const msg=loginGuidance('https://team.amax.example',unknown);
    assert.match(msg,/目标服务器：https:\/\/team\.amax\.example/);
    assert.match(msg,/暂时无法确认/);
    assert.match(msg,/统一用户名和密码/);
    assert.match(msg,/独立账号/);
  }
});

test('formatAuthHint adds gpuctl login hint only on 401 outside login/register',()=>{
  assert.equal(formatAuthHint({status:401,message:'state：HTTP 401 — 会话失效'},'state'),'state：HTTP 401 — 会话失效 请运行 gpuctl login 重新登录。');
  assert.equal(formatAuthHint({status:401,message:'login：HTTP 401 — 用户名或密码错误'},'login'),'login：HTTP 401 — 用户名或密码错误');
  assert.equal(formatAuthHint({status:401,message:'register：HTTP 401 — 无效'},'register'),'register：HTTP 401 — 无效');
  assert.equal(formatAuthHint({status:403,message:'state：HTTP 403 — 禁止'},'state'),'state：HTTP 403 — 禁止');
  assert.equal(formatAuthHint({status:401,message:'请运行 gpuctl login'},'jobs'),'请运行 gpuctl login');
});

test('detectSiteMode handles HTTP errors and timeouts gracefully without throwing',async()=>{
  const errMode=await detectSiteMode(new URL('https://team.example'),{fetchImpl:async()=>new Response('oops',{status:500})});
  assert.equal(errMode.mode,'unknown');
  const netMode=await detectSiteMode(new URL('https://amax.example'),{fetchImpl:async()=>{throw new TypeError('offline');}});
  assert.equal(netMode.mode,'unknown');
});

test('gpuctl keeps --json/--password-stdin pure, updates logout text, adds 401 hint, and shows interactive mode copy',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'stargate-cli-copy-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bootstrap=join(dir,'bootstrap.json'),password='Cli-Login-Copy-2026!';
  await writeFile(bootstrap,JSON.stringify({username:'admin',password}));
  const reserve=createServer();await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
  const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
  const origin=`http://127.0.0.1:${port}`;
  const {server,service}=await createPortalServer({
    database:join(dir,'portal.sqlite'),bootstrap,origin,secure:false,bridge:async()=>({}),
  });
  clearInterval(service.executionTimer);
  await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));

  const sessionFile=join(dir,'session.json');

  // 1. --password-stdin --json: pure JSON on stdout, zero extra guidance on stderr.
  const jsonLogin=await runCli(['login','admin','--url',origin,'--session-file',sessionFile,'--password-stdin','--json'],{stdin:password+'\n'});
  assert.equal(jsonLogin.code,0,jsonLogin.stderr);
  assert.equal(jsonLogin.stderr,'','--json --password-stdin emits no interactive guidance');
  const parsedLogin=JSON.parse(jsonLogin.stdout);
  assert.equal(parsedLogin.ok,true);
  assert.equal(parsedLogin.data.loggedIn,true);

  // 2. gpuctl logout human output uses exact wording; JSON output stays unchanged.
  const logoutHuman=await runCli(['logout','--url',origin,'--session-file',sessionFile]);
  assert.equal(logoutHuman.code,0,logoutHuman.stderr);
  assert.equal(logoutHuman.stdout.trim(),'已退出当前命令行会话。');

  const relogin=await runCli(['login','admin','--url',origin,'--session-file',sessionFile,'--password-stdin'],{stdin:password+'\n'});
  assert.equal(relogin.code,0,relogin.stderr);
  assert.equal(relogin.stderr,'','non-interactive --password-stdin emits no guidance');
  const logoutJson=await runCli(['logout','--url',origin,'--session-file',sessionFile,'--json']);
  assert.equal(logoutJson.code,0,logoutJson.stderr);
  assert.equal(JSON.parse(logoutJson.stdout).ok,true);

  // 3. Expired/invalid session (401): human error mentions gpuctl login; --json error stays valid JSON.
  await writeFile(sessionFile,JSON.stringify({url:origin,token:'a'.repeat(64),principal:{userId:'u1',username:'admin',role:'admin'}}));
  const expiredHuman=await runCli(['state','--url',origin,'--session-file',sessionFile]);
  assert.equal(expiredHuman.code,1);
  assert.match(expiredHuman.stderr,/gpuctl login/);
  const expiredJson=await runCli(['state','--url',origin,'--session-file',sessionFile,'--json']);
  assert.equal(expiredJson.code,1);
  const expiredObj=JSON.parse(expiredJson.stderr);
  assert.equal(expiredObj.ok,false);
  assert.doesNotMatch(expiredObj.error,/请运行 gpuctl login 重新登录/);

  // 4. Interactive PTY tests against mock central, team, and unknown /runtime.js servers.
  let runtimeBody='',runtimeStatus=200;
  const mockServer=http.createServer((req,res)=>{
    if(req.url==='/runtime.js'){
      res.writeHead(runtimeStatus,{'Content-Type':'text/javascript; charset=utf-8'});
      return res.end(runtimeBody);
    }
    if(req.url==='/api/login'&&req.method==='POST'){
      let raw='';req.on('data',c=>raw+=c);req.on('end',()=>{
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({token:'b'.repeat(64),principal:{userId:'u1',username:'alice',role:'member'},state:{demo:false,gpuqConnected:true}}));
      });
      return;
    }
    res.writeHead(404,{'Content-Type':'application/json'});
    res.end(JSON.stringify({error:'Not found'}));
  });
  await new Promise(resolve=>mockServer.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>mockServer.close(resolve)));
  const mockOrigin=`http://127.0.0.1:${mockServer.address().port}`;
  const mockSession=join(dir,'mock-session.json');

  // 4a. Central mode interactive login & register.
  runtimeStatus=200;
  runtimeBody='globalThis.GPUQ_OWN_ACCOUNTS=false;globalThis.GPUQ_CENTRAL_IDENTITY={"portal":"https://portal.example"};globalThis.GPUQ_SITE=null;';
  const centralPty=await runCliPty(['login','alice','--url',mockOrigin,'--session-file',mockSession],'secret123\r');
  assert.equal(centralPty.code,0,centralPty.stdout+centralPty.stderr);
  assert.match(centralPty.stdout,/登录 STARGATE，请输入统一用户名和密码。/);
  assert.match(centralPty.stdout,/已登录：alice/);

  const centralReg=await runCliPty(['register','alice','--url',mockOrigin,'--session-file',mockSession]);
  assert.equal(centralReg.code,1);
  assert.match(centralReg.stdout,/https:\/\/portal\.example\/register/);
  assert.doesNotMatch(centralReg.stdout,/Invite code:/);

  // 4b. Team mode interactive login.
  runtimeStatus=200;
  runtimeBody='globalThis.GPUQ_OWN_ACCOUNTS=true;globalThis.GPUQ_CENTRAL_IDENTITY=null;globalThis.GPUQ_SITE={"name":"视觉组"};';
  const teamPty=await runCliPty(['login','alice','--url',mockOrigin,'--session-file',mockSession],'secret123\r');
  assert.equal(teamPty.code,0,teamPty.stdout+teamPty.stderr);
  assert.match(teamPty.stdout,/视觉组团队站/);
  assert.match(teamPty.stdout,/请使用该团队站的独立账号。/);
  assert.doesNotMatch(teamPty.stdout,/统一用户名/);

  // 4c. Unreachable/500 /runtime.js -> unknown mode lists server URL and both account types.
  runtimeStatus=503;runtimeBody='down';
  const unknownPty=await runCliPty(['login','alice','--url',mockOrigin,'--session-file',mockSession],'secret123\r');
  assert.equal(unknownPty.code,0,unknownPty.stdout+unknownPty.stderr);
  assert.match(unknownPty.stdout,new RegExp(`目标服务器：${mockOrigin.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}`));
  assert.match(unknownPty.stdout,/暂时无法确认/);
  assert.match(unknownPty.stdout,/统一用户名和密码/);
  assert.match(unknownPty.stdout,/独立账号/);
});
