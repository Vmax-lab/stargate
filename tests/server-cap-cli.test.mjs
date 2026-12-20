import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('CLI uses projected rank at submit, actual at priority, and keeps JSON machine-readable',async t=>{
  const root=await mkdtemp(join(tmpdir(),'cap-cli-')),session=join(root,'session');
  const id='22222222-2222-4222-8222-222222222222',userId='member';
  const cap={limit:4,used:4,limited:true,requestedPriority:3,idle:false};
  const job={id,userId,machine:'test-a',state:'PENDING',schedulerPriority:0,cards:1,serverCap:cap};
  const server=createServer(async(req,res)=>{
    let body='';for await(const data of req)body+=data;
    const {operation,args}=JSON.parse(body);
    const result=operation==='community.announcements.pending'?{posts:[]}:
      {...job,...(['jobs.submit','jobs.priority'].includes(operation)?{serverCap:undefined,interactive:args.interactive,schedulerPriority:3}:{}),
        serverCapPreview:{...cap,waitForOwn:true,alternatives:[{machine:'test-b',used:1,free:3}]}};
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({result,state:{jobs:[job],machines:[],users:[]},principal:{userId,role:'member'}}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.close();await rm(root,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port;
  await writeFile(session,JSON.stringify({url,token:'fixture',principal:{userId,role:'member'}}));
  const run=async(...args)=>(await promisify(execFile)(process.execPath,['cli.mjs','--session-file',session,'--url',url,...args])).stdout;
  const train=await run('run','test-a','-g','1','--','true');
  assert.match(train,/新的正常任务可能要等它结束/);
  assert.match(train,/已正常占用 4 张.*预计.*最低 P0.*被打断后按原编号自动排队，轮到且有空卡时从头重跑，可能覆盖同名输出.*test-b/);
  assert.match(await run('run','test-a','-g','1','--interactive'),/超额，可能随时被关闭/);
  const changed=await run('priority',id,'P3');
  assert.match(changed,/已记下 P3.*最低 P0.*test-b/);assert.match(changed,/优先级 P3/);assert.match(changed,/预计/);
  assert.match(await run('jobs'),/本机超额/);
  assert.equal(JSON.parse(await run('--json','priority',id,'P3')).data.serverCapPreview.limited,true);
});
