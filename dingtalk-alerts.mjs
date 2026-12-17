import {installDingTalk} from './dingtalk.mjs';
import {borrowedServer} from './teams.mjs';

const portalTypes=['gpu','maintenance','storage'];
const beijing=ms=>new Date(ms+28800000).toISOString().slice(5,16).replace('T',' ');
const visible=(service,id)=>service.machines.some(m=>m.id===id)&&!borrowedServer(service,id);
export const storageAlertKey=row=>[row.id,row.revision,row.status].join(':');

function message(service,type,event,origin){
  const {machine,active,changed,since,level,post}=event;
  let subject='全站',url=origin+'/';
  if(machine){
    if(!visible(service,machine))return null;
    // Inventory IDs can themselves be hostnames. Only use the local ordinal.
    const machines=service.machines.filter(m=>!borrowedServer(service,m.id));
    subject='GPU 服务器（本站清单第 '+(machines.findIndex(m=>m.id===machine)+1)+' 台）';
  }
  let title;
  if(type==='storage'){
    const row=service.db.prepare('SELECT id,revision,status,author_id,audience_json FROM community_posts_v2 WHERE id=?').get(post);
    if(row?.author_id!=='system:storage'||JSON.parse(row.audience_json).type!=='all'||storageAlertKey(row)!==event.key)return null;
    title=subject+(active?' 数据盘使用率达到 '+level+'%':' 数据盘预警已解除（低于 88%）');
    url+='#community/'+post;
  }else if(type==='maintenance')title=subject+(active?' 已进入维护':' 已退出维护');
  else if(type==='gpu')title=subject+(active?' 连续无法连接':' 已恢复连接');
  else title=active?'外部探测无法访问主站':'外部探测确认主站恢复访问';
  const time=(!active&&since?beijing(since)+' 至 ':'')+beijing(changed);
  const text='### '+title+'\n\n北京时间 '+time+'\n\n[查看站内信息]('+url+')';
  return {message:{msgtype:'markdown',markdown:{title,text},at:{isAtAll:false}}};
}

// One cursor and latest event per resource. A recovery supersedes an unsent
// outage, including one in backoff. Its time range still describes the outage.
export function installAlerts(service,config,{external=false,renderers={},clock=Date.now,timer=true}={}){
  const {db}=service,types=external?['vps']:portalTypes;
  function render(type,key,origin){
    const row=db.prepare('SELECT data FROM dingtalk_alerts WHERE type=? AND event_key=?').get(type,key);
    return row&&message(service,type,JSON.parse(row.data),origin);
  }
  const alerts=Object.fromEntries(types.map(type=>[type,(_,key,origin)=>render(type,key,origin)]));
  installDingTalk(service,config,{...renderers,...alerts},{clock,timer,interval:external?30000:4000,duringMaintenance:types});
  const channel=service.dingTalk,enabled=type=>channel.setting(type)===true;
  service.groupAlerts=null;
  if(!types.some(enabled))return;
  try{
    db.exec(`CREATE TABLE IF NOT EXISTS dingtalk_alerts(
      type TEXT,resource TEXT,event_key TEXT,data TEXT NOT NULL,
      PRIMARY KEY(type,resource),UNIQUE(type,event_key))`);
  }catch{return;}

  // change returns undefined for an ignored sample, null to persist only
  // the debounce counters, or a new key to atomically queue a transition.
  function update(type,resource,change){
    if(!enabled(type))return;
    try{
      db.exec('SAVEPOINT group_alert');
      const last=db.prepare('SELECT event_key,data FROM dingtalk_alerts WHERE type=? AND resource=?').get(type,resource);
      const state=last?JSON.parse(last.data):{active:false};
      const key=change(state);
      if(key!==undefined){
        if(key&&key!==last?.event_key){
          if(last?.event_key)channel.forget(type,last.event_key);
          channel.capture(type,key);
        }
        db.prepare('INSERT OR REPLACE INTO dingtalk_alerts VALUES(?,?,?,?)')
          .run(type,resource,key||last?.event_key||null,JSON.stringify(state));
      }
      db.exec('RELEASE group_alert');
    }catch{
      // Notification storage must not roll back maintenance or a site notice.
      try{db.exec('ROLLBACK TO group_alert; RELEASE group_alert');}catch{}
      console.warn('群告警暂时无法保存，请检查通知数据库。');
    }
  }

  function contact(machine,up,stamp){
    const type=external?'vps':'gpu',now=clock();
    if(!external&&!visible(service,machine))return;
    if(!Number.isFinite(stamp)||now-stamp>180000||stamp-now>30000)return;
    update(type,machine||'',state=>{
      if(stamp<=state.stamp)return;
      const gap=stamp-state.stamp,outage=up===false;
      state.stamp=stamp;
      if(typeof up!=='boolean'||state.active===outage){
        state.count=0;
        return null;
      }
      if(!state.count||gap>(external?75000:180000)){
        state.count=0;state.first=stamp;
      }
      state.count++;
      const confirmed=outage?state.count>=3&&stamp-state.first>=60000:state.count>=2;
      if(!confirmed)return null;
      state.count=0;
      if(outage)state.since=state.first;
      Object.assign(state,{machine,active:outage,changed:stamp});
      return JSON.stringify([machine,stamp]);
    });
  }

  function maintenance({global,machines}){
    const set=(machine,active)=>update('maintenance',machine||'',state=>{
      if(state.active===active)return;
      const changed=clock();
      if(active)state.since=changed;
      Object.assign(state,{machine,active,changed,revision:(state.revision||0)+1});
      return JSON.stringify([machine,state.revision]);
    });
    set(null,!!global);
    for(const {id} of service.machines)if(visible(service,id))set(id,Object.hasOwn(machines,id));
  }

  function storage(machine,post,level,now){
    update('storage',String(post),state=>{
      const row=db.prepare('SELECT id,revision,status,created_at,audience_json FROM community_posts_v2 WHERE id=?').get(post);
      if(!row||JSON.parse(row.audience_json).type!=='all')return;
      Object.assign(state,{machine,post,level,active:level>0,changed:now,since:row.created_at,key:storageAlertKey(row)});
      return state.key;
    });
  }
  service.groupAlerts={contact,maintenance,storage};
}

export function forgetStorageAlert(service,id){
  try{
    const key=service.db.prepare("DELETE FROM dingtalk_alerts WHERE type='storage' AND resource=? RETURNING event_key").get(String(id));
    if(key)service.dingTalk?.forget('storage',key.event_key);
  }catch{} // The channel may never have been enabled.
}
