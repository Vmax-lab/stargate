import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// Every team has its own portal: accounts, members, quotas, chat and task
// records live in that team's databases. The home portal and the team portals
// run in one process and may share GPU nodes, so only node facts cross here.
export async function loadTeams(path){
  try{return JSON.parse(await readFile(path,'utf8'));}
  catch(error){if(error.code==='ENOENT')return [];throw error;}
}
// The platform operator signs in with this first account, then creates the
// team's own administrators. Its random ID keeps node folders distinct.
export async function teamBootstrap(directory){
  await mkdir(directory,{recursive:true,mode:0o700});
  const path=join(directory,'bootstrap.json');
  try{await writeFile(path,JSON.stringify({id:randomUUID(),username:'admin',password:randomBytes(18).toString('base64url')}),{mode:0o600,flag:'wx'});}
  catch(error){if(error.code!=='EEXIST')throw error;}
  return path;
}
const member=(service,id)=>service.store.users.some(user=>user.id===id);
// Our administrators see which member of which team runs a task.
export function teamOwnerName(service,owner){
  const id=/^portal:(.+)$/.exec(owner)?.[1],user=id&&(service.portals||[]).flatMap(portal=>portal.store.users).find(user=>user.id===id);
  return user?user.name||user.username:null;
}
// Teams share the scheduler of a server, nothing else. A team sees only its own
// members' tasks; home members see everything except other teams' tasks.
export function otherTeamJob(service,user,job){
  const id=/^portal:(.+)$/.exec(job?.owner)?.[1];
  if(!id||member(service,id))return false;
  return service.team||user?.role!=='admin'&&(service.portals||[]).some(portal=>portal!==service&&member(portal,id));
}
