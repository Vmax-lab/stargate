import {isIPv4,isIPv6} from 'node:net';
import {systemAuthor} from './storage-notices.mjs';
import {storageAlertKey} from './dingtalk-alerts.mjs';

// The publisher chooses what to share. Only network endpoints force a link.
// Inspect the whole original, including text beyond the Markdown excerpt.
function linkOnly(post){
  const text=post.title+'\n'+post.body;
  for(const [ip] of text.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g)){
    const [a,b,c,d]=ip.split('.').map(Number);
    if(b>255||c>255||d>255)continue;
    if(a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127)return true;
  }
  // A time like 10:00 has no hostname. Accept DNS names, IPv4 and bracketed IPv6.
  for(const [,host,port] of text.matchAll(/(?<![\w.-])([\w.-]+|\[[a-f\d:.]+\]):(\d{1,5})(?!\w)/gi)){
    if(Number(port)>65535)continue;
    if(host.startsWith('[')?isIPv6(host.slice(1,-1)):isIPv4(host)||/[a-z]/i.test(host))return true;
  }
  return false;
}

function escapeMarkdown(value){
  return value.replace(/[\\`*_{}[\]()<>#!|~]/g,'\\$&')
    .replace(/^( {0,3})([-+](?=\s)|[-=](?=[-=]+ *$))/gm,'$1\\$2')
    .replace(/^( {0,3}\d+)\.(?=\s)/gm,'$1\\.');
}

function groupMessage(post,origin,brief){
  const title=brief?'STARGATE 平台公告':post.title.replace(/\s+/g,' ');
  const chars=[...post.body];
  const body=brief?'请登录本站阅读公告。':chars.slice(0,1200).join('')+(chars.length>1200?'…':'');
  const text='### '+escapeMarkdown(title)+'\n\n'+escapeMarkdown(body)+'\n\n[查看站内公告 '+post.id+' · 第 '+post.revision+' 版]('+origin+'/#community/'+post.id+')';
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
  const brief=linkOnly(post);
  return {message:groupMessage(post,origin,brief),brief};
}

export function announcementStatus(service,row){
  const channel=service.dingTalk;
  if(!channel)return '未配置，仅站内发布';
  const storage=row.author_id===systemAuthor;
  const item=storage?channel.status('storage',storageAlertKey(row)):channel.status('announcement',announcementKey(row.id));
  if(!item){
    if(!eligible(row))return '仅站内';
    const setting=channel.setting('announcement');
    return setting===true?'未同步':setting.replace(/^钉钉/,'');
  }
  const label={queued:item.attempts?'等待重试':'待发送',sent:item.brief?'已发送站内链接':'已发送',
    unavailable:'未知',sending:'发送中',unknown:'未知，请核对群消息',failed:'发送失败',cancelled:'已取消',
    full:'队列已满，未发送',expired:'已过期，未发送'};
  const brief=item.brief||item.state==='queued'&&row.revision===1&&eligible(row)&&linkOnly(row);
  return (storage?'存储告警':row.revision===1?'':'第 1 版')+(label[item.state]||'未知')+
    (brief?'（含内网 IP 或主机端口）':'');
}
