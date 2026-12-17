import {createHmac} from 'node:crypto';
import {privateFile} from './job-notifications.mjs';
import {systemAuthor} from './storage-notices.mjs';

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
    const {accessToken,secret}=config;
    // The signed URL and all upstream errors stay inside this closure.
    return {origin,async send(message){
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

// Only a plain announcement excerpt may leave the site. If either field might
// identify a person, task or host, keep both behind the site's normal login.
function linkOnly(service,post){
  const plain=(post.title+'\n'+post.body).replace(/：(?=\s|\p{Script=Han})/gu,' ').normalize('NFKC').toLowerCase();
  if(/账号|帐号|用户名|密码|令牌|内网|主机名|地址|工号|学号|手机号|的任务|的作业|任务号|作业号|编号/.test(plain))return true;
  // Keep prose and common platform terms. Free-form identifiers, URLs, markup,
  // mentions and host:port pairs are not part of the group format.
  const prose=plain.replace(/\b(?:gpu|cpu|cli|api|stargate|gpuctl|mig|cuda|gb|gib|notice|maintenance|update)\b/g,'')
    .replace(/\b\d{1,2}:\d{2}\b/g,'');
  if(/[^\p{Script=Han}\s0-9。、「」“”‘’《》—,!?;()%+\-]|\d{5}|(?:任务|作业)\s*\d/u.test(prose))return true;
  const mentions=value=>typeof value==='string'&&value.length>0&&plain.includes(value.normalize('NFKC').toLowerCase());
  return service.store.users.some(user=>[user.username,user.name,user.id].some(mentions))||
    service.machines.some(machine=>mentions(machine.id));
}

function groupMessage(post,origin,brief){
  const title=brief?'STARGATE 平台公告':post.title.replace(/\s+/g,' ');
  const chars=[...post.body];
  const body=brief?'请登录本站阅读公告。':chars.slice(0,1200).join('')+(chars.length>1200?'…':'');
  const text='### '+title+'\n\n'+body+'\n\n[查看站内公告 '+post.id+' · 第 '+post.revision+' 版]('+origin+'/#community/'+post.id+')';
  return {msgtype:'markdown',markdown:{title,text},at:{isAtAll:false}};
}

const eligible=row=>row.kind==='announcement'&&row.author_id!==systemAuthor&&JSON.parse(row.audience_json).type==='all';

export function installDingTalk(service,config,{clock=Date.now,timer=true}={}){
  const {db}=service;
  let active=false,inFlight,after=0;
  try{
    // One status per post, removed with it. Only the bounded pending subset is polled.
    db.exec(`CREATE TABLE IF NOT EXISTS community_dingtalk(
      post INTEGER PRIMARY KEY REFERENCES community_posts_v2(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL,brief INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS community_dingtalk_pause(id INTEGER PRIMARY KEY,until_ms INTEGER);
      CREATE INDEX IF NOT EXISTS community_dingtalk_queue ON community_dingtalk(due) WHERE state='queued';`);
    after=db.prepare('SELECT until_ms FROM community_dingtalk_pause WHERE id=1').get()?.until_ms||0;
    if(!config.send)db.exec("UPDATE community_dingtalk SET state='cancelled' WHERE state='queued'");
  }catch{service.dingTalk={reason:unavailable,status:()=>'未知'};return;}

  function capture(row,enabled){
    if(service.dingTalk.reason||!config.send||!eligible(row)||(enabled!==undefined&&enabled!==true))return;
    try{
      db.prepare(`INSERT OR IGNORE INTO community_dingtalk(post,revision,state,due)
        SELECT ?,?,CASE WHEN count(*)>=100 THEN 'full' ELSE 'queued' END,?
        FROM community_dingtalk WHERE state='queued'`).run(row.id,row.revision,clock());
    }catch{service.dingTalk.reason=unavailable;}
  }
  function status(row){
    try{
      const item=db.prepare('SELECT * FROM community_dingtalk WHERE post=?').get(row.id);
      if(!item){
        if(!eligible(row))return '仅站内';
        return service.dingTalk.reason?.replace(/^钉钉/,'')||'未同步';
      }
      const label={queued:item.attempts?'等待重试':'待发送',sent:item.brief?'已发送站内链接':'已发送',unknown:inFlight===row.id?'发送中':'未知，请核对群消息',
        failed:'发送失败',cancelled:'已取消',full:'队列已满，未发送',expired:'已过期，未发送'};
      return (item.revision===row.revision?'':'第 '+item.revision+' 版')+(label[item.state]||'未知');
    }catch{return '未知';}
  }
  function cancel(id){
    try{db.prepare("UPDATE community_dingtalk SET state='cancelled' WHERE post=? AND state='queued'").run(id);}
    catch{service.dingTalk.reason=unavailable;}
  }
  const paused=()=>service.closing||service.globalMaintenanceActive?.();
  async function flush(){
    if(active||!config.send||clock()<after)return;
    active=true;
    try{
      if(paused())return;
      const request=await service.enqueue(()=>{
        if(paused())return;
        const row=db.prepare(`SELECT p.*,q.revision AS edition,q.attempts FROM community_dingtalk q
          JOIN community_posts_v2 p ON p.id=q.post WHERE q.state='queued' AND q.due<=? ORDER BY q.due,q.post LIMIT 1`).get(clock());
        if(!row)return;
        if(!eligible(row)||row.revision!==row.edition){cancel(row.id);return;}
        if(clock()-row.created_at>24*60*minute){
          db.prepare("UPDATE community_dingtalk SET state='expired' WHERE post=?").run(row.id);
          return;
        }
        const brief=linkOnly(service,row);
        const message=groupMessage(row,config.origin,brief);
        // Commit uncertainty BEFORE dispatch. A crash or lost reply must never replay a POST.
        const claim=db.prepare("UPDATE community_dingtalk SET state='unknown',attempts=attempts+1,brief=? WHERE post=? AND state='queued'");
        if(!claim.run(Number(brief),row.id).changes)return;
        inFlight=row.id;
        after=clock()+4000;
        // Start before an edit can run. Only the network result waits outside
        // the serialized queue, so other writes continue during delivery.
        return {row,result:config.send(message)};
      });
      if(!request)return;
      const {row,result}=request;
      const outcome=await result;
      if(outcome==='limited')after=clock()+10*minute;
      if(outcome==='unknown'||service.closing)return;
      await service.enqueue(()=>{
        if(service.closing)return;
        if(outcome==='limited')db.prepare('INSERT OR REPLACE INTO community_dingtalk_pause VALUES(1,?)').run(after);
        const retry=outcome==='limited'||outcome==='rejected';
        const state=retry?(row.attempts>=2?'failed':'queued'):outcome;
        const due=Math.max(after,clock()+30_000*2**row.attempts);
        db.prepare(`UPDATE community_dingtalk SET state=CASE WHEN ?='queued' AND
          NOT EXISTS(SELECT 1 FROM community_posts_v2 WHERE id=post AND revision=?) THEN 'cancelled' ELSE ? END,
          due=? WHERE post=?`).run(state,row.revision,state,due,row.id);
      });
    }catch{
      // A busy service queue can try again on the next tick. If dispatch began,
      // the durable 'unknown' already prevents a duplicate.
    }finally{inFlight=null;active=false;}
  }
  service.dingTalk={reason:config.reason,capture,cancel,status,flush};
  if(config.send&&timer){
    service.dingTalkTimer=setInterval(flush,4000);
    service.dingTalkTimer.unref();
  }
}
