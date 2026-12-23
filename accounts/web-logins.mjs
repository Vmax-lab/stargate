// Only the portal's publisher owns this schema. No HTTP or other asynchronous
// work while holding the shared login lock. A declined callback can still
// advance the end marker, so return null (commit), not an exception (rollback).
import {loginDigest,tokenHash} from '../login-sessions.mjs';

const fail=(message,status=503)=>{throw Object.assign(Error(message),{status});};
const unavailable='暂时无法确认账号状态，请稍后重试。';
function write(db,action,message=unavailable){
  try{
    db.exec('BEGIN IMMEDIATE');
    try{
      const result=action(Date.now());
      db.exec('COMMIT');
      return result;
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }catch(error){
    if([401,403,429].includes(error.status))throw error;
    fail(message);
  }
}

function current(db,key,now){
  return key&&db.prepare(`SELECT w.sid_hash,l.user_id,l.username,l.role,s.epoch
    FROM login_sessions_v2 l JOIN identity_session_scopes s ON s.token_hash=l.token_hash AND s.app_id='amax'
    LEFT JOIN web_logins w ON w.app_id=s.app_id AND w.session_key=l.token_hash
    WHERE l.token_hash=? AND l.expires_at>?`).get(key,now);
}

// An expired or revoked cookie can be cleared locally, but can no longer
// identify a login to end on other sites. Storage failures must propagate.
function authenticated(sessions,key){
  try{return sessions.principalFromHash(key);}
  catch(error){if([401,403].includes(error.status))return null;throw error;}
}

// Called only after authentication, for a browser's own dashboard.
export function linkedBrowser(accounts,token){
  if(accounts.config.one_sign_out!==true)return false;
  try{return !!current(accounts.db,tokenHash(token),Date.now())?.sid_hash;}
  catch{fail(unavailable);}
}

function endLogin(db,digest,now){
  db.prepare(`INSERT INTO ended_web_logins VALUES(?,?)
    ON CONFLICT(sid_hash) DO UPDATE SET last_seen_at=max(last_seen_at,excluded.last_seen_at)`).run(digest,now);
  db.prepare(`DELETE FROM login_sessions_v2 WHERE token_hash IN (
    SELECT w.session_key FROM web_logins w JOIN identity_session_scopes s
      ON s.token_hash=w.session_key AND s.app_id=w.app_id
    WHERE w.sid_hash=? AND w.app_id IN ('amax','mission'))`).run(digest);
  db.prepare(`DELETE FROM identity_session_scopes WHERE (app_id,token_hash) IN (
    SELECT app_id,session_key FROM web_logins
    WHERE sid_hash=? AND app_id IN ('amax','mission'))`).run(digest);
  db.prepare('DELETE FROM web_logins WHERE sid_hash=?').run(digest);
}

function forgetLocal(db,key){
  db.prepare(`DELETE FROM login_sessions_v2 WHERE token_hash IN
    (SELECT token_hash FROM identity_session_scopes WHERE app_id='amax' AND token_hash=?)`).run(key);
  db.prepare("DELETE FROM identity_session_scopes WHERE app_id='amax' AND token_hash=?").run(key);
  db.prepare("DELETE FROM web_logins WHERE app_id='amax' AND session_key=?").run(key);
}

export function issueBrowser(accounts,claims,cookie){
  const {db,sessions,config}=accounts;
  return write(db,now=>{
    const user=accounts.get(claims.team_id);
    if(!user?.enabled)fail('账号尚未同步或无权进入平台，请稍后重试。',403);
    const identity=sessions.identityAccess(user.id);
    if(identity.provider_pk!==Number(claims.portal_pk))fail('账号尚未同步或无权进入平台，请稍后重试。',403);
    const {sid,auth_time:authTime}=claims;
    if(typeof sid!=='string'||!sid.trim()||/[\p{C}\p{Z}]/u.test(sid.replaceAll(' ',''))||
       !Number.isSafeInteger(authTime)||authTime<=0)fail('登录信息不完整，请重新登录。',403);
    const digest=loginDigest(sid),age=now-authTime*1000;
    if(db.prepare('UPDATE ended_web_logins SET last_seen_at=max(last_seen_at,?) WHERE sid_hash=?').run(now,digest).changes||
       age< -60000||age>=30*86400_000)return null;

    const key=tokenHash(cookie),old=current(db,key,now);
    if(old?.sid_hash===digest){
      // Replacing this key would let a simultaneous logout miss its target.
      return old.user_id===user.id&&old.epoch===identity.epoch&&old.username===user.username&&old.role===user.role?cookie:null;
    }
    if(old){
      if(old.sid_hash&&config.one_sign_out===true&&authenticated(sessions,key))endLogin(db,old.sid_hash,now);
      else forgetLocal(db,key);
    }
    const token=sessions.issue({userId:user.id,username:user.username,role:user.role});
    db.prepare("INSERT INTO web_logins(app_id,session_key,sid_hash,expires_at) VALUES('amax',?,?,NULL)").run(tokenHash(token),digest);
    return token;
  });
}

export function signOutBrowser({db,sessions,config},token){
  return write(db,now=>{
    const key=tokenHash(token),old=current(db,key,now);
    const principal=old&&authenticated(sessions,key);
    if(!principal||!old.sid_hash||config.one_sign_out!==true){
      forgetLocal(db,key);
      return {username:principal?.username};
    }
    // Authentik provider URL and client come solely from private configuration.
    const target=new URL('end-session/',config.issuer.replace(/\/?$/,'/'));
    target.searchParams.set('client_id',config.clientId);
    endLogin(db,old.sid_hash,now);
    return {username:principal.username,endSession:target.href};
  },'暂时无法退出，请稍后再试');
}
