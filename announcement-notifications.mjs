import {systemAuthor} from './storage-notices.mjs';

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

// Only the initial edition is mirrored. Edits show that edition's status.
export const announcementKey=(id,revision=1)=>id+':'+revision;

export function captureAnnouncement(service,row,enabled=true){
  if(enabled===true&&eligible(row))service.dingTalk?.capture('announcement',announcementKey(row.id,row.revision));
}

export function renderAnnouncement(service,key,origin){
  const [id,revision]=key.split(':');
  const post=service.db.prepare('SELECT * FROM community_posts_v2 WHERE id=? AND revision=?').get(id,revision);
  if(!post||!eligible(post))return null;
  const brief=linkOnly(service,post);
  return {message:groupMessage(post,origin,brief),brief};
}

export function announcementStatus(service,row){
  const channel=service.dingTalk;
  if(!channel)return '未配置，仅站内发布';
  const item=channel.status('announcement',announcementKey(row.id));
  if(!item){
    if(!eligible(row))return '仅站内';
    const setting=channel.setting('announcement');
    return setting===true?'未同步':setting.replace(/^钉钉/,'');
  }
  const label={queued:item.attempts?'等待重试':'待发送',sent:item.brief?'已发送站内链接':'已发送',
    unavailable:'未知',sending:'发送中',unknown:'未知，请核对群消息',failed:'发送失败',cancelled:'已取消',
    full:'队列已满，未发送',expired:'已过期，未发送'};
  return (row.revision===1?'':'第 1 版')+(label[item.state]||'未知');
}
