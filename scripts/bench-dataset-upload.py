"""Run in the repo root with paths to the old and new source trees.

Uses the Node HTTPS client and real local TLS fixture. Control-plane calls are
simulated. The 470 ms wait per request models independent per-flow latency,
not link capacity. Server timers overlap and must not be added to wall time.
For two window-capable trees, --overtake holds back the first admitted body
for 250 ms so the other TLS connection can deliver its entire block first.
"""
import importlib.util, json, os, subprocess, sys, time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('bench',Path('tests/direct-upload-throughput.test.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
js="""
import {uploadLocalFile} from './client-transfers.mjs'
import {createPersonalFileTransport} from './client-personal-file-campus.mjs'
import {readFileSync} from 'node:fs'
import {open} from 'node:fs/promises'
const cfg=JSON.parse(readFileSync(0,'utf8'))
let read=0,post=0,n=0,rejected=0,queries=0
const factory=async(call,opts)=>{
 const t=await createPersonalFileTransport(call,{...opts,platform:'darwin'})
 return {...t,request:async (args,slot)=>{
  const start=performance.now()
  if(cfg.delay)await new Promise(resolve=>setTimeout(resolve,cfg.delay))
  try{
   const result=await t.request(args,slot)
   post+=performance.now()-start;n++;return result
  }catch(error){
   if(error.reasonCode==='UPLOAD_OFFSET_OUT_OF_ORDER')rejected++
   throw error
  }
 }}
}
const call=async(op,args)=>{
 if(op==='files.direct-ticket')return {result:cfg.grant}
 if(op==='data.upload.status'){queries++;const {state,offset}=JSON.parse(readFileSync(cfg.record,'utf8'));return {result:{state,offset}}}
 if(op==='data.upload.begin')return {result:{state:'UPLOADING',offset:0}}
 if(op==='data.upload.finish')return {result:{state:'COMPLETE',offset:cfg.size}}
 throw Error(op)
}
const openFile=async(...args)=>{
 const f=await open(...args),reader=f.read.bind(f)
 f.read=async(...input)=>{
  const t=performance.now()
  const result=await reader(...input)
  read+=performance.now()-t
  return result
 }
 return f
}
const t=performance.now()
await uploadLocalFile(call,{machine:'fixture',context:{area:'dataset',dataset:'shared'},local:cfg.source,path:'sample.bin',key:cfg.grant.grantId,route:{via:'direct'},initialGrant:cfg.grant,transportFactory:factory,openFile})
const ms=performance.now()-t
console.log(JSON.stringify({n,rejected,queries,ms,read,post,Mbps:cfg.size*8/ms/1000}))
"""
def hold_first_body(direct):
    reserve=direct.UploadWindow.reserve
    @contextmanager
    def delayed(window,key,offset,length,uploads):
        with reserve(window,key,offset,length,uploads) as slot:
            if offset==0:time.sleep(.25)
            yield slot
    return patch.object(direct.UploadWindow,'reserve',delayed)


def trial(root,size,delay,overtake=False):
    os.environ['UPLOAD_BENCH_SOURCE']=str(root.resolve())
    t=m.DirectRequests()
    try:
        t.setUp();t.start(size)
        t.lane.c['endpoint']='https://127.0.0.1:'+str(t.server.server_port)
        g=t.lane.issue(dict(action='put',uploadId=t.key,dataset='shared',path='sample.bin',totalSize=size,userId='alice',maxChunkBytes=16*1024**2))
        local=t.base/'source'
        with local.open('wb') as f:f.truncate(size)
        sample=dict(source=str(local),record=str(t.base/'state'/'uploads'/(t.key+'.json')),size=size,grant=g,delay=delay)
        u=t.direct.module('data-uploads').Uploads
        stats={}
        def meter(name,fn):
            def measured(*args,**kwargs):
                start=time.monotonic()
                try:return fn(*args,**kwargs)
                finally:
                    count,total=stats.get(name,(0,0))
                    stats[name]=count+1,total+1000*(time.monotonic()-start)
            return measured
        with (hold_first_body(t.direct) if overtake else nullcontext(),
              patch.object(os,'fsync',meter('fsync',os.fsync)),
              patch.object(os,'pwrite',meter('pwrite',os.pwrite)),
              patch.object(u,'write_request',meter('persist',u.write_request)),
              patch.object(t.lane,'control_check',meter('auth',t.lane.control_check))):
            run=subprocess.run(['node','--input-type=module','-e',js],input=json.dumps(sample),cwd=root,capture_output=True,text=True,timeout=180)
        if run.returncode:raise SystemExit('Loopback CLI failed with status '+str(run.returncode))
        result=json.loads(run.stdout)
        state=u(t.config,'alice',root=t.root).process('finish',{'key':t.key})
        assert state['state']=='COMPLETE' and (t.root/'sample.bin').stat().st_size==size
        print(json.dumps(dict(source=root.name,MiB=size>>20,delayMs=delay,overtake=overtake,**{k:round(v,2) for k,v in result.items()},server={k:[n,round(ms,2)] for k,(n,ms) in stats.items()})),flush=True)
    finally:t.doCleanups()
if __name__=='__main__':
    overtake='--overtake' in sys.argv[1:]
    for root in map(Path,[arg for arg in sys.argv[1:] if arg!='--overtake'] or ["."]):
        for delay in ([470] if overtake else [0,470]):
            for _ in range(3):trial(root.resolve(),256*1024**2,delay,overtake)
