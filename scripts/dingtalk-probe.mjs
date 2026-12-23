// Standalone observer. Never imported by Portal or a node service at startup.
import {DatabaseSync} from 'node:sqlite';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {loadDingTalk} from '../dingtalk.mjs';
import {installAlerts} from '../dingtalk-alerts.mjs';

async function reachable(url,health,request){
  try{
    const response=await request(url,{signal:AbortSignal.timeout(5000),redirect:'error',cache:'no-store'});
    if(!health||response.status!==200){
      await response.body?.cancel();
      return !health&&response.ok;
    }
    let body='';
    for await(const chunk of response.body){
      body+=Buffer.from(chunk).toString('utf8');
      if(body.length>4096)return false;
    }
    const value=JSON.parse(body);
    return value?.ok===true&&value.service==='gpuq-console';
  }catch{return false;}
}

export function createProbe(db,config,control,{request=fetch,clock=Date.now}={}){
  const {origin}=config;
  if(!config.send||config.events.vps!==true)throw Error('未启用外部探测');
  if(control===origin||!control.startsWith('https://')||new URL(control).origin!==control)
    throw Error('请为联网对照配置独立 HTTPS 入口');
  const service={db,enqueue:fn=>fn()};
  installAlerts(service,config,{external:true,timer:false,clock});
  if(!service.groupAlerts)throw Error('探测记录不可用');
  let busy=false;
  async function tick(){
    if(busy)return;
    busy=true;
    try{
      const stamp=clock();
      const up=await reachable(origin+'/healthz',true,request)?true:
        await reachable(control+'/',false,request)?false:null;
      service.groupAlerts.contact(null,up,stamp);
      if(up!==null)await service.dingTalk.flush();
    }finally{busy=false;}
  }
  return {tick};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077);
  try{
    const [directory,origin,control]=process.argv.slice(2);
    if(!isAbsolute(directory))throw Error();
    const config=await loadDingTalk(join(directory,'dingtalk.json'),origin);
    const db=new DatabaseSync(join(directory,'probe.sqlite'));
    const {tick}=createProbe(db,config,control);
    const run=()=>tick().catch(()=>console.warn('本站外部探测暂时不可用。'));
    setInterval(run,30000);
    await run();
  }catch{
    console.error('外部探测未启动，请检查私有目录、机器人配置和两个不同的 HTTPS 入口。');
    process.exitCode=1;
  }
}
