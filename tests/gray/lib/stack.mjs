import {readFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pipeline} from 'node:stream/promises';
export function validateStack(stack){
  const url=new URL(stack.origin);
  if(stack.project!=='stargate-gray'||url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/'||url.search||url.hash||url.username||url.password)
    throw Error('只接受 127.0.0.1 和 stargate-gray 项目');
  return stack;
}
export async function loadStack(file){
  file=resolve(file);const stack=validateStack(JSON.parse(await readFile(file,'utf8')));
  return {...stack,file,admin:{username:'admin',password:(await readFile(resolve(dirname(file),'admin-password'),'utf8')).trim()},
    config:{tier:stack.tier,nodes:stack.machines.length}};
}
async function runCompose(stack,args,input){
  validateStack(stack);
  const result=promisify(execFile)('docker',['compose','-p','stargate-gray','-f',resolve(dirname(stack.file),stack.composeFile||'compose.yml'),...args],{timeout:180000,maxBuffer:4*1024*1024});
  if(input!==undefined)await Promise.all([result,pipeline([input],result.child.stdin)]);
  return result;
}
export function compose(stack,...args){
  return runCompose(stack,args);
}
export async function stackExec(stack,service,...args){
  return stackExecInput(stack,service,undefined,...args);
}
export async function stackExecInput(stack,service,input,...args){
  if(!/^gray-(node-1|bridge|collector|portal|git|registry)$/.test(service))throw Error('服务不属于灰度栈');
  return runCompose(stack,['exec','-T',service,...args],input);
}
