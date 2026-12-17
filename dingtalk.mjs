import {createHmac} from 'node:crypto';
import {privateFile} from './job-notifications.mjs';

const minute=60_000;
const disabled='钉钉未配置，仅站内发布';
const invalid='钉钉配置无效，请检查本站 dingtalk.json 和权限';
const unavailable='钉钉队列不可用，请检查本站数据库';

export async function loadDingTalk(path,origin,{fetchImpl=fetch}={}){
  try{
    const raw=await privateFile(path,4096,{mode:0o600});
    const config=JSON.parse(raw);
    const credential=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{32,128}$/.test(value);
    if(config?.origin!==origin||!origin.startsWith('https://')||new URL(origin).origin!==origin||
       !credential(config.accessToken)||!credential(config.secret)||!config.secret.startsWith('SEC'))return {reason:invalid};
    const {accessToken,secret,events}=config;
    if(!events||typeof events!=='object'||Array.isArray(events))return {reason:invalid};
    // The signed URL and all upstream errors stay inside this closure.
    return {origin,events,async send(message){
      try{
        const timestamp=String(Date.now());
        const sign=createHmac('sha256',secret).update(timestamp+'\n'+secret).digest('base64');
        const url=new URL('https://oapi.dingtalk.com/robot/send');
        url.search=new URLSearchParams({access_token:accessToken,timestamp,sign});
        const response=await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
          headers:{'Content-Type':'application/json'},body:JSON.stringify(message)});
        if(response.status===429){await response.body?.cancel();return 'limited';}
        let body='';
        for await(const chunk of response.body){
          body+=Buffer.from(chunk).toString('utf8');
          if(Buffer.byteLength(body)>32768)return 'unknown';
        }
        const {errcode}=JSON.parse(body);
        if(errcode===130101)return 'limited';
        if(Number.isInteger(errcode)&&errcode!==0)return 'rejected';
        return response.ok&&errcode===0?'sent':'unknown';
      }catch{return 'unknown';}
    }};
  }catch(error){return {reason:error.code==='ENOENT'?disabled:invalid};}
}

// One channel per site. Only registered, explicitly enabled event types can send.
// A renderer reads the current source by its stable key, returning null if withdrawn.
// No payloads or contacts are stored here. Forget a terminal key with its source.
export function installDingTalk(service,config,renderers,{clock=Date.now,timer=true,interval=4000,duringMaintenance=[]}={}){
  const {db}=service;
  const enabled=new Map(Object.entries(renderers).filter(([type])=>config.send&&config.events?.[type]===true));
  let active=false,inFlight=null,after=0,problem=config.reason;
  clearInterval(service.dingTalkTimer);
  service.dingTalkTimer=null;
  const setting=type=>problem||(enabled.has(type)?true:'钉钉未开启此类通知，仅站内发布');
  try{
    // The partial index is the bounded outbox. Terminal statuses live with
    // their source, outside the index, to preserve idempotence across restarts.
    db.exec(`CREATE TABLE IF NOT EXISTS dingtalk_events(
      type TEXT NOT NULL,event_key TEXT NOT NULL,state TEXT NOT NULL,
      created_at INTEGER NOT NULL,due INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
      brief INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(type,event_key));
      CREATE INDEX IF NOT EXISTS dingtalk_outbox ON dingtalk_events(due) WHERE state='queued';
      CREATE TABLE IF NOT EXISTS dingtalk_pause(id INTEGER PRIMARY KEY,until_ms INTEGER);`);
    after=db.prepare('SELECT until_ms FROM dingtalk_pause WHERE id=1').get()?.until_ms||0;
    for(const {type} of db.prepare("SELECT DISTINCT type FROM dingtalk_events WHERE state='queued'").all()){
      if(!enabled.has(type))db.prepare("UPDATE dingtalk_events SET state='cancelled' WHERE type=? AND state='queued'").run(type);
    }
  }catch{problem=unavailable;}

  function pauseUntil(time){
    after=time;
    db.prepare('INSERT OR REPLACE INTO dingtalk_pause VALUES(1,?)').run(time);
  }
  const current=(type,key)=>inFlight?.type===type&&inFlight.event_key===key;
  function capture(type,key){
    if(setting(type)!==true)return;
    try{
      const now=clock();
      db.prepare(`INSERT OR IGNORE INTO dingtalk_events(type,event_key,state,created_at,due)
        SELECT ?,?,CASE WHEN count(*)>=? THEN 'full' ELSE 'queued' END,?,?
        FROM dingtalk_events WHERE state='queued'`).run(type,key,inFlight?99:100,now,now);
    }catch{problem=unavailable;}
  }
  function status(type,key){
    try{
      const row=db.prepare('SELECT state,attempts,brief FROM dingtalk_events WHERE type=? AND event_key=?').get(type,key);
      if(row&&current(type,key))row.state='sending';
      return row;
    }catch{return {state:'unavailable'};}
  }
  function cancel(type,key){
    try{
      db.prepare("UPDATE dingtalk_events SET state='cancelled' WHERE type=? AND event_key=? AND state='queued'").run(type,key);
    }catch{problem=unavailable;}
  }
  function forget(type,key){
    try{db.prepare('DELETE FROM dingtalk_events WHERE type=? AND event_key=?').run(type,key);}
    catch{problem=unavailable;}
  }

  function dispatch(){
    if(service.closing)return;
    const maintenance=service.globalMaintenanceActive?.();
    // The outbox contains at most 100 rows. A paused announcement must not
    // prevent the maintenance notice behind it from reaching the group.
    const row=db.prepare(`SELECT * FROM dingtalk_events WHERE state='queued' AND due<=? ORDER BY due,rowid`)
      .all(clock()).find(item=>!maintenance||duringMaintenance.includes(item.type));
    if(!row)return;
    const {type,event_key:key}=row;
    if(clock()-row.created_at>24*60*minute){
      db.prepare("UPDATE dingtalk_events SET state='expired' WHERE type=? AND event_key=?").run(type,key);
      return;
    }
    let payload;
    try{payload=enabled.get(type)?.(service,key,config.origin);}
    catch{
      db.prepare("UPDATE dingtalk_events SET state='failed' WHERE type=? AND event_key=?").run(type,key);
      return;
    }
    if(!payload){cancel(type,key);return;}
    // Commit uncertainty BEFORE dispatch. A crash or lost reply must never replay a POST.
    const claim=db.prepare(`UPDATE dingtalk_events SET state='unknown',attempts=attempts+1,brief=?
      WHERE type=? AND event_key=? AND state='queued'`);
    pauseUntil(clock()+interval);
    if(!claim.run(payload.brief?1:0,type,key).changes)return;
    inFlight=row;
    // Start before an edit can run. Await the network outside the portal's write queue.
    return {result:config.send(payload.message)};
  }
  function record(outcome){
    if(service.closing)return;
    const {type,event_key:key,attempts}=inFlight;
    if(outcome==='limited')pauseUntil(after);
    let state=outcome==='sent'?'sent':'unknown';
    if(outcome==='limited'||outcome==='rejected'){
      state=attempts>=2?'failed':'queued';
      if(state==='queued'&&!enabled.get(type)(service,key,config.origin))state='cancelled';
    }
    const due=Math.max(after,clock()+30_000*2**attempts);
    db.prepare("UPDATE dingtalk_events SET state=?,due=? WHERE type=? AND event_key=? AND state='unknown'").run(state,due,type,key);
  }
  async function flush(){
    if(active||!enabled.size||clock()<after)return;
    active=true;
    try{
      if(service.closing)return;
      const request=await service.enqueue(dispatch);
      if(!request)return;
      const outcome=await request.result;
      if(outcome==='limited')after=clock()+10*minute;
      if(outcome==='unknown'||service.closing)return;
      await service.enqueue(()=>record(outcome));
    }catch{
      // A busy queue can try later. After dispatch the stored state is already unknown.
    }finally{inFlight=null;active=false;}
  }
  service.dingTalk={setting,capture,cancel,forget,status,flush};
  if(enabled.size&&timer&&!problem){
    service.dingTalkTimer=setInterval(flush,interval);
    service.dingTalkTimer.unref();
  }
}
