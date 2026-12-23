import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {PortalService} from '../portal-service.mjs';
import {createSubmittedJob,normalizeJobSubmission} from '../job-submission.mjs';
import {MACHINES} from '../dist/machines.js';
import {DatabaseSync} from 'node:sqlite';
import {CentralAccounts} from '../accounts/central.mjs';
import {loginDigest,tokenHash} from '../login-sessions.mjs';
import {linkedBrowser,signOutBrowser} from '../accounts/web-logins.mjs';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'web-logins-')),path=join(dir,'accounts.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const now=1800000000000;
  t.mock.method(Date,'now',()=>now);
  const init=new DatabaseSync(path);
  init.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE account_metadata(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO account_metadata VALUES('authority','authentik'),('initialized','1'),('updated_at','${now}');
    CREATE TABLE accounts(id TEXT PRIMARY KEY,username TEXT,name TEXT,role TEXT,enabled INTEGER);
    INSERT INTO accounts VALUES('u','member','成员','member',1),('v','admin','管理员','admin',1);
    CREATE TABLE identity_users(id TEXT PRIMARY KEY,provider_pk INTEGER,epoch TEXT);
    INSERT INTO identity_users VALUES('u',1,'v1'),('v',2,'v1');
    CREATE TABLE identity_access(user_id TEXT,app_id TEXT,allowed INTEGER,expires REAL);
    INSERT INTO identity_access VALUES('u','amax',1,NULL),('v','amax',1,NULL);
    CREATE TABLE identity_session_scopes(token_hash TEXT PRIMARY KEY,app_id TEXT,epoch TEXT);
    CREATE TABLE web_logins(app_id TEXT,session_key TEXT,sid_hash TEXT,expires_at INTEGER,PRIMARY KEY(app_id,session_key));
    CREATE TABLE ended_web_logins(sid_hash TEXT PRIMARY KEY,last_seen_at INTEGER);`);
  init.close();
  const accounts=new CentralAccounts(path,{one_sign_out:true,issuer:'https://auth.example/application/o/amax/',clientId:'compute'});
  t.after(()=>accounts.close());
  const {db,sessions}=accounts;
  const claims={team_id:'u',portal_pk:1,sid:'browser one',auth_time:now/1000};
  const login=(cookie,changes)=>accounts.oidcSession({...claims,...changes},cookie);
  const local=()=>sessions.issue({userId:'u',username:'member',role:'member'});
  const counts=()=>['login_sessions_v2','identity_session_scopes','web_logins','ended_web_logins']
    .map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
  return {accounts,db,sessions,path,now,claims,login,local,counts};
}
const missing=error=>error.status===401;
const unavailable=error=>error.status===503&&error.message.includes('暂时无法');

test('only verified, timely OIDC claims with a live grant can create a browser session',t=>{
  const {db,claims,login,counts}=fixture(t);
  for(const changes of [{sid:undefined},{sid:''},{sid:' '},{sid:'line\nbreak'},{sid:5},
    {auth_time:undefined},{auth_time:0},{auth_time:1.5},{auth_time:String(claims.auth_time)},{portal_pk:2}]){
    assert.throws(()=>login(null,changes),error=>error.status===403);
  }
  for(const age of [30*86400,-61])assert.ok(login(null,{auth_time:claims.auth_time-age})===null);
  assert.deepEqual(counts(),[0,0,0,0]);
  for(const age of [30*86400-1,-60])assert.ok(login(null,{auth_time:claims.auth_time-age}));
  db.exec("UPDATE identity_access SET allowed=0");
  assert.throws(()=>login(),error=>error.status===403);
  db.exec("DROP TABLE web_logins; UPDATE identity_access SET allowed=1");
  assert.throws(()=>login(),unavailable);
  assert.equal(db.prepare('SELECT count(*) n FROM login_sessions_v2').get().n,2);
});

test('repeat, mismatched user or epoch, delayed callback and end-marker extension',t=>{
  const {db,accounts,now,login,counts}=fixture(t);
  const token=login();
  assert.ok(login(token)===token);
  assert.ok(login(token,{team_id:'v',portal_pk:2})===null);
  db.exec("UPDATE identity_users SET epoch='v2'");
  assert.ok(login(token)===null);
  db.exec("UPDATE identity_users SET epoch='v1'");
  assert.deepEqual(counts(),[1,1,1,0]);
  signOutBrowser(accounts,token);
  db.exec('UPDATE ended_web_logins SET last_seen_at=1');
  const other=login(null,{sid:'independent'});
  assert.ok(login(other)===null);
  assert.equal(db.prepare('SELECT last_seen_at FROM ended_web_logins').get().last_seen_at,now);
  assert.ok(linkedBrowser(accounts,other));
  assert.deepEqual(counts(),[1,1,1,1]);
});

test('only the same web login is ended across apps, never a CLI, another browser or mismatched scope',t=>{
  const {db,accounts,sessions,claims,login,local,counts}=fixture(t);
  const a=login(),other=login(null,{sid:'second'}),cli=local(),m=local(),mismatch=local();
  const digest=loginDigest(claims.sid);
  db.prepare("UPDATE identity_session_scopes SET app_id='mission' WHERE token_hash=?").run(tokenHash(m));
  const insert=db.prepare('INSERT INTO web_logins VALUES(?,?,?,?)');
  insert.run('www','local-key',digest,Date.now()+10000);
  for(const value of [m,mismatch])insert.run('mission',tokenHash(value),digest,null);
  assert.ok(!linkedBrowser(accounts,cli));
  assert.equal(signOutBrowser(accounts,a).endSession,'https://auth.example/application/o/amax/end-session/?client_id=compute');
  assert.deepEqual(counts(),[3,3,1,1]);
  for(const token of [other,cli,mismatch])assert.equal(sessions.principal(token).userId,'u');
  assert.throws(()=>sessions.principal(a),missing);
});

test('switch defaults off and only literal true enables joint logout, old sessions stay local',t=>{
  const {accounts,db,login,local,counts}=fixture(t);
  for(const value of [undefined,false,'true',1]){
    accounts.config.one_sign_out=value;
    const a=login();
    assert.equal(linkedBrowser(accounts,a),false);
    assert.equal(signOutBrowser(accounts,a).endSession,undefined);
    assert.deepEqual(counts(),[0,0,0,0]);
  }
  accounts.config.one_sign_out=true;
  assert.equal(signOutBrowser(accounts,local()).endSession,undefined);
  assert.deepEqual(counts(),[0,0,0,0]);
  const prior=local(),old=login(prior);
  assert.throws(()=>accounts.sessions.principal(prior),missing);
  db.exec("UPDATE identity_users SET epoch='v2'");
  login(old,{sid:'next'});
  assert.deepEqual(counts(),[1,1,1,0]);
});

test('an expired, revoked or already ended cookie cannot end another site’s login',t=>{
  const {accounts,db,login,counts}=fixture(t);
  for(const change of ["UPDATE login_sessions_v2 SET expires_at=1","UPDATE identity_users SET epoch='v2'",
    "UPDATE identity_access SET allowed=0"]){
    const token=login();
    db.exec(change);
    assert.equal(signOutBrowser(accounts,token).endSession,undefined);
    assert.equal(signOutBrowser(accounts,token).endSession,undefined);
    assert.deepEqual(counts(),[0,0,0,0]);
    db.exec("UPDATE identity_users SET epoch='v1';UPDATE identity_access SET allowed=1");
  }
});

test('replacement rolls back even after ending the old login, including scope and marker',t=>{
  const {accounts,db,login,counts}=fixture(t);
  const old=login();
  const replace=()=>login(old,{sid:'new',team_id:'v',portal_pk:2});
  db.exec("CREATE TRIGGER stop BEFORE INSERT ON web_logins BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.throws(replace,unavailable);
  assert.deepEqual(counts(),[1,1,1,0]);
  assert.ok(linkedBrowser(accounts,old));
  db.exec('DROP TRIGGER stop');
  const next=replace();
  assert.deepEqual(counts(),[1,1,1,1]);
  assert.equal(accounts.sessions.principal(next).userId,'v');
  assert.throws(()=>accounts.sessions.principal(old),missing);
  accounts.config.one_sign_out=false;
  login(next,{sid:'third'});
  assert.deepEqual(counts(),[1,1,1,1]);
});

test('a lock or failure in any sign-out step preserves the previous session',t=>{
  const {accounts,db,path,login,counts}=fixture(t);
  const a=login(),other=new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1');
  try{
    other.exec('BEGIN IMMEDIATE');
    assert.throws(()=>signOutBrowser(accounts,a),unavailable);
    assert.throws(()=>login(),unavailable);
  }finally{other.close();}
  for(const step of ['INSERT ON ended_web_logins','DELETE ON login_sessions_v2','DELETE ON identity_session_scopes','DELETE ON web_logins']){
    db.exec(`CREATE TRIGGER stop BEFORE ${step} BEGIN SELECT RAISE(ABORT,'test'); END`);
    assert.throws(()=>signOutBrowser(accounts,a),unavailable);
    assert.deepEqual(counts(),[1,1,1,0]);
    assert.ok(linkedBrowser(accounts,a));
    db.exec('DROP TRIGGER stop');
  }
  // Allow all four statements to finish, then fail COMMIT itself.
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE deferred_link(k TEXT REFERENCES login_sessions_v2(token_hash) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER late AFTER DELETE ON web_logins BEGIN INSERT INTO deferred_link VALUES(OLD.session_key); END`);
  assert.throws(()=>signOutBrowser(accounts,a),unavailable);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(counts(),[1,1,1,0]);
  assert.ok(linkedBrowser(accounts,a));
});

test('renewal after a concurrent sign-out cannot reinsert a login or return a principal',t=>{
  const {accounts,db,path,sessions,login,counts}=fixture(t);
  const a=login(),peer=new CentralAccounts(path,accounts.config);
  t.after(()=>peer.close());
  db.exec('UPDATE login_sessions_v2 SET touched_at=1');
  const read=sessions.userById;
  sessions.userById=id=>{
    const user=read(id);
    signOutBrowser(peer,a); // second SQLite connection commits just before the touch
    return user;
  };
  assert.throws(()=>sessions.principal(a),missing);
  assert.deepEqual(counts(),[0,0,0,1]);
});

test('a shared sign-out suppresses in-flight terminal output, never stopping the shell or job',async t=>{
  const {accounts,path,login}=fixture(t);
  const dir=dirname(path),database=join(dir,'business.sqlite');
  writeFileSync(join(dir,'amax-identity.json'),JSON.stringify({...accounts.config,projectionDatabase:path}));
  const dispatch=[],slow=Promise.withResolvers();
  const service=await PortalService.open(database,undefined,undefined,(_machine,operation)=>{
    dispatch.push(operation);
    return slow.promise;
  });
  clearInterval(service.executionTimer);
  try{
    const token=login(null,{team_id:'v',portal_pk:2}),principal=service.principal(token);
    const machine=MACHINES[0].id,args={machine,project:'sample',cards:1,argv:['true'],key:randomUUID()};
    const job=createSubmittedJob(normalizeJobSubmission(args,principal),service.store.get(principal.userId),false);
    job.state='RUNNING';service.store.jobs.push(job);service.save(job);
    const exchange=()=>service.invoke(token,'terminal.exchange',{
      machine,id:randomUUID(),clientId:randomUUID(),writerToken:randomUUID(),offset:0,input:'YQ==',
    });
    const pending=assert.rejects(exchange(),missing);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(dispatch,['terminal.exchange']);
    signOutBrowser(accounts,token); // separate connection from the portal handling the terminal
    slow.resolve({data:'YQ==',offset:1,exited:false});
    await pending;
    await assert.rejects(exchange(),missing);
    assert.deepEqual(dispatch,['terminal.exchange']);
    assert.equal(service.jobRows.loadLive().find(row=>row.id===job.id)?.state,'RUNNING');
  }finally{slow.resolve({});service.close();}
});
