import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pinnedUploadAgent} from '../../../client-direct-upload.mjs';
import {createPersonalFileTransport} from '../../../client-personal-file-campus.mjs';
import {stackExecInput} from './stack.mjs';

async function fixture(ctx,request){
  const script=await readFile(new URL('./dataset-fixture.py',import.meta.url),'utf8');
  const {stdout}=await stackExecInput(ctx.stack,'gray-node-1',JSON.stringify(request),
    'runuser','-u','gpuops','--','python3','-I','-B','-c',script);
  return JSON.parse(stdout);
}

export async function hasCampusDirect(ctx){
  return ctx.shared.campusDirect??=await fixture(ctx,{action:'probe'});
}

// 只根据节点配置选路。已开通直传后，票据、连接和字节校验失败都应让灰度失败。
export async function datasetChunk(ctx,member,{dataset,path,key,totalSize},offset,bytes){
  if(!await hasCampusDirect(ctx)){
    return fixture(ctx,bytes
      ?{action:'chunk',userId:member.userId,dataset,path,key,offset,data:bytes.toString('base64')}
      :{action:'get',dataset,path,offset});
  }
  const transport=await createPersonalFileTransport((op,args)=>ctx.client.call(member.token,op,args),{
    machine:ctx.machine,context:{area:'dataset',dataset},path,agentFactory:pinnedUploadAgent,
    action:bytes?'put':'get',identity:bytes?{uploadId:key,totalSize,overwrite:true}:{},
  });
  try{return await transport.request(bytes?{offset,bytes,final:false}:{offset});}
  finally{await transport.close();}
}

// 一次送入同一批小图，避免本地栈为每张图片启动一个容器进程。
export async function importImages(ctx,member,dataset,folder,paths){
  const images=[];
  for(const path of paths){
    const bytes=await readFile(join(folder,path));
    images.push({key:ctx.key(),path,size:bytes.length,data:bytes.toString('base64')});
  }
  const count=await fixture(ctx,{action:'images',userId:member.userId,dataset,images});
  ctx.check('节点导入全部图片',count===paths.length);
}
