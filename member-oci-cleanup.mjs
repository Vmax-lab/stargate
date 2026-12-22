import {randomUUID} from 'node:crypto';

const SAFE_OWNER=/^(?!\.)[^/\\\x00-\x1f\x7f]{1,255}$/;
const SETTLED=new Set(['TRASHED','ABSENT','PURGED','RESTORED']);

// Durable per-node cleanup queue for deleted members' .oci/<userId>/ folders.
// Offline nodes retain their pending row and retry with the original trash UUID
// once reachable, without ever refusing member deletion.
export function installMemberOciCleanup(service){
  service.db.exec(`CREATE TABLE IF NOT EXISTS deleted_member_oci_cleanup(
    user_id TEXT NOT NULL,
    machine TEXT NOT NULL,
    trash_key TEXT NOT NULL,
    username TEXT,
    name TEXT,
    actor TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    PRIMARY KEY(user_id, machine)
  );`);
  const inFlight=new Set();
  const insert=service.db.prepare(
    'INSERT OR IGNORE INTO deleted_member_oci_cleanup(user_id,machine,trash_key,username,name,actor,requested_at) VALUES(?,?,?,?,?,?,?)'
  );
  const remove=service.db.prepare('DELETE FROM deleted_member_oci_cleanup WHERE user_id=? AND machine=?');

  service.pendingMemberOciCleanups=(machine=null)=>machine
    ?service.db.prepare('SELECT user_id AS userId,machine,trash_key AS key,username,name,actor,requested_at AS requestedAt FROM deleted_member_oci_cleanup WHERE machine=? ORDER BY requested_at,user_id').all(machine)
    :service.db.prepare('SELECT user_id AS userId,machine,trash_key AS key,username,name,actor,requested_at AS requestedAt FROM deleted_member_oci_cleanup ORDER BY requested_at,user_id,machine').all();

  service.queueMemberOciCleanup=(user,principal)=>{
    if(!user||typeof user.id!=='string'||!SAFE_OWNER.test(user.id))return [];
    const now=new Date().toISOString(),actor=String(principal?.username||principal?.userId||'admin');
    const queued=[];
    const outer=service.db.isTransaction;
    if(!outer)service.db.exec('BEGIN IMMEDIATE');
    try{
      for(const machine of service.machines){
        const key=randomUUID();
        insert.run(user.id,machine.id,key,user.username??null,user.name??null,actor,now);
        queued.push({userId:user.id,machine:machine.id,key});
      }
      if(!outer)service.db.exec('COMMIT');
    }catch(error){
      if(!outer)service.db.exec('ROLLBACK');
      throw error;
    }
    if(service.bridge&&!service.closing)setImmediate(()=>service.retryMemberOciCleanup().catch(()=>{}));
    return queued;
  };

  service.retryMemberOciCleanup=async(onlyMachine=null)=>{
    if(!service.bridge||service.closing)return [];
    const known=new Set(service.machines.map(machine=>machine.id));
    const rows=service.pendingMemberOciCleanups(onlyMachine).filter(row=>known.has(row.machine));
    if(!rows.length)return [];
    const byMachine=new Map();
    for(const row of rows){
      let list=byMachine.get(row.machine);
      if(!list){list=[];byMachine.set(row.machine,list);}
      list.push(row);
    }
    const results=[];
    await Promise.all([...byMachine.entries()].map(async([machine,items])=>{
      if(inFlight.has(machine))return;
      inFlight.add(machine);
      try{
        for(const item of items){
          if(service.closing)break;
          try{
            const reply=await service.bridge(machine,'members.oci.retire',{
              userId:item.userId,key:item.key,
              ...(item.username?{username:item.username}:{}),
              ...(item.name?{name:item.name}:{}),
              actor:{userId:item.actor,isAdmin:true},
            });
            if(SETTLED.has(reply?.state)){
              if(!service.closing){
                remove.run(item.userId,machine);
                service.audit(item.actor,'members.oci.retire',machine,JSON.stringify({userId:item.userId,key:item.key,state:reply.state}));
                if(reply.state==='TRASHED')service.scheduleStorageRefresh?.(machine);
              }
              results.push({userId:item.userId,machine,key:item.key,state:reply.state});
            }
          }catch{/* Node unreachable or busy: keep row and retry on next tick or recovery. */}
        }
      }finally{inFlight.delete(machine);}
    }));
    return results;
  };
}
