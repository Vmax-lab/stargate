import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {closeSync,fchmodSync,fsyncSync,lstatSync,openSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// Same wire format as Mission: nonce, ciphertext, tag. Bind it to the directory ID.
const context=id=>Buffer.from('dingtalk-contact-v1:'+id);
export function seal(key,id,mobile,nonce=randomBytes(12)){
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(context(id));
  return Buffer.concat([nonce,cipher.update(mobile),cipher.final(),cipher.getAuthTag()]);
}
export function unseal(key,id,bytes){
  const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  cipher.setAAD(context(id));cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString();
}

// The setgid accounts directory supplies the shared group. Only the creator
// chmods a file. SQLite's rollback journal takes its mode from the database.
function sharedFile(path,create){
  const directory=dirname(path),parent=statSync(directory);
  if(directory==='/accounts'&&(parent.gid!==20001||!(parent.mode&0o2000)))throw Error('联系方式目录暂不可用。');
  let info=lstatSync(path,{throwIfNoEntry:false});
  if(!info&&create){
    try{
      const fd=openSync(path,'wx',0o660);
      try{
        fchmodSync(fd,0o660);
        if(create!==true){writeFileSync(fd,create);fsyncSync(fd);}
      }finally{closeSync(fd);}
    }catch(error){if(error.code!=='EEXIST')throw error;}
    info=lstatSync(path);
  }
  if(!info?.isFile()||(info.mode&0o777)!==0o660||((parent.mode&0o2000)&&info.gid!==parent.gid))
    throw Error('联系方式文件暂不可用。');
}

export function contactStore(accounts){
  const path=accounts.db.location();
  const base=accounts.central?join(dirname(path),'dingtalk-contacts'):path+'.dingtalk-contacts';
  const file=base+'.sqlite',keyPath=base+'.key';
  function transaction(fn,write=true){
    sharedFile(file,true);
    const db=new DatabaseSync(file);
    try{
      db.exec(write?'PRAGMA busy_timeout=5000':'PRAGMA busy_timeout=250');
      db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
      db.exec('CREATE TABLE IF NOT EXISTS contacts(identity_id TEXT PRIMARY KEY,mobile BLOB)');
      const result=fn(db);
      db.exec('COMMIT');
      return result;
    }finally{db.close();}
  }
  function key(db,create=false){
    // Both writers hold BEGIN IMMEDIATE. Even after the last deletion a lost
    // key must not silently be replaced.
    if(create&&!db.prepare('PRAGMA user_version').get().user_version&&
      !db.prepare('SELECT 1 FROM contacts WHERE mobile IS NOT NULL LIMIT 1').get()){
      sharedFile(keyPath,randomBytes(32));
      db.exec('PRAGMA user_version=1');
    }else sharedFile(keyPath);
    const bytes=readFileSync(keyPath);
    if(bytes.length!==32)throw Error('联系方式暂不可用。');
    return bytes;
  }
  function save(id,mobile,migrating=false){
    transaction(db=>{
      if(migrating){
        const row=db.prepare('SELECT mobile FROM contacts WHERE identity_id=?').get(id);
        if(row){
          if(row.mobile!==null)unseal(key(db),id,row.mobile);
          return;
        }
      }
      // NULL records an explicit deletion, including during a staggered rollout.
      const data=mobile===null?null:seal(key(db,true),id,mobile);
      db.prepare('INSERT OR REPLACE INTO contacts VALUES(?,?)').run(id,data);
    });
  }
  return {
    read:id=>transaction(db=>{
      const data=db.prepare('SELECT mobile FROM contacts WHERE identity_id=?').get(id)?.mobile;
      return data==null?null:unseal(key(db),id,data);
    },false),
    write:save,remove:id=>save(id,null),
    prune(){
      if(!lstatSync(file,{throwIfNoEntry:false}))return;
      transaction(db=>{
        if(accounts.central)accounts.sessions.assertIdentityFresh();
        const users=accounts.list();
        if(!users.length)return;
        const active=new Set(users.filter(u=>u.enabled).map(u=>u.id));
        const remove=db.prepare('UPDATE contacts SET mobile=NULL WHERE identity_id=?');
        for(const {identity_id} of db.prepare('SELECT identity_id FROM contacts WHERE mobile IS NOT NULL').all())
          if(!active.has(identity_id))remove.run(identity_id);
      });
    },
  };
}

// Only the one-time import needs the old portal format (nonce, tag, ciphertext).
export function migrateContacts({db,inviteKey,dingContacts}){
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dingtalk_contacts'").get())return;
  const remove=db.prepare('DELETE FROM dingtalk_contacts WHERE user_id=?');
  for(const {user_id:id,mobile:data} of db.prepare('SELECT * FROM dingtalk_contacts').all()){
    try{
      const cipher=createDecipheriv('aes-256-gcm',inviteKey,data.subarray(0,12));
      cipher.setAAD(Buffer.from('dingtalk-mobile-v1:'+id));cipher.setAuthTag(data.subarray(12,28));
      const number=Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString();
      dingContacts.write(id,number,true);
      remove.run(id); // The shared commit has already succeeded. Safe to replay after a crash.
    }catch{console.warn('钉钉联系方式暂时无法迁移，已保留原记录。');}
  }
}
