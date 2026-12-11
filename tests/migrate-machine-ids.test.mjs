import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gunzipSync,gzipSync} from 'node:zlib';
import {machineMapping,migrateNode,migratePortal} from '../scripts/migrate-machine-ids.mjs';

const old='gpu-old', renamed='gpu-new';
const mapping=machineMapping({[old]:renamed});

function directory(t){
  const result=mkdtempSync(join(tmpdir(),'machine-id-fixture-'));
  t.after(()=>rmSync(result,{recursive:true,force:true}));
  return result;
}

function fixture(t){
  const database=join(directory(t),'portal.sqlite'), db=new DatabaseSync(database);
  db.exec(`CREATE TABLE portal_jobs(id TEXT UNIQUE,machine TEXT,node_job_id TEXT,request_key TEXT,data TEXT);
    CREATE TABLE portal_state_v2(id INTEGER PRIMARY KEY,data TEXT);
    CREATE TABLE project_group_members_v2(owner_id TEXT,machine TEXT,project TEXT,group_id TEXT,PRIMARY KEY(owner_id,machine,project));
    CREATE TABLE portal_storage(machine TEXT PRIMARY KEY,data BLOB);
    CREATE TABLE directory_transfers(id TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE audit(message TEXT);
    CREATE TABLE cloud_downloads(user_id TEXT,machine TEXT,id TEXT,cipher TEXT,PRIMARY KEY(user_id,machine,id));`);
  db.prepare('INSERT INTO portal_jobs VALUES(?,?,?,?,?)').run('existing-job',old,'native-id','original-key',JSON.stringify({
    machine:old,name:old,project:old,sourceMachine:old,jobId:'existing-job',spec:{argv:['train',old]},
    machineSelection:{candidates:[old,'elsewhere']},selectionSummary:{selectedMachine:old},
  }));
  db.prepare('INSERT INTO portal_jobs VALUES(?,?,?,?,?)').run('expired-job',old,'old-native-id','expired-key',null);
  db.prepare('INSERT INTO portal_state_v2 VALUES(?,?)').run(1,JSON.stringify({users:[{id:'owner',limits:{[old]:3},total:3}]}));
  db.prepare('INSERT INTO project_group_members_v2 VALUES(?,?,?,?)').run('owner',old,old,'group');
  db.prepare('INSERT INTO portal_storage VALUES(?,?)').run(old,gzipSync(JSON.stringify({projects:[{machine:old,slug:old}]})));
  db.prepare('INSERT INTO directory_transfers VALUES(?,?)').run('resume-id',JSON.stringify({machine:'other',from:old,id:'resume-id',bytes:100}));
  db.prepare('INSERT INTO audit VALUES(?)').run(old);
  return {database,db};
}

function cloudValue(key,machine,bytes){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from('gpuq-cloud:'+JSON.stringify(['owner',machine,'same-upload'])));
  const value=Buffer.concat([cipher.update(bytes),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),value]).toString('base64');
}

function cloudBytes(key,machine,value){
  const bytes=Buffer.from(value,'base64');
  const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  decipher.setAAD(Buffer.from('gpuq-cloud:'+JSON.stringify(['owner',machine,'same-upload'])));
  decipher.setAuthTag(bytes.subarray(12,28));
  return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]);
}

test('offline portal migration keeps original task, project, policy and resume keys',t=>{
  const {database,db}=fixture(t);
  t.after(()=>db.close());
  const key=randomBytes(32), payload=Buffer.from('{"url":"https://example.invalid/source"}');
  db.prepare('INSERT INTO cloud_downloads VALUES(?,?,?,?)').run('owner',old,'same-upload',cloudValue(key,old,payload));
  const before=readFileSync(database);
  const preview=migratePortal(database,mapping,{cloudKey:key});
  assert.equal(preview.cloudRebound,1);
  assert.equal(preview.gzipChecked,1);
  assert.deepEqual(readFileSync(database),before);
  const result=migratePortal(database,mapping,{apply:true,cloudKey:key});
  assert.deepEqual(result,preview);
  const byId=db.prepare('SELECT * FROM portal_jobs WHERE id=?').get('existing-job');
  const byKey=db.prepare('SELECT * FROM portal_jobs WHERE request_key=?').get('original-key');
  const byNative=db.prepare('SELECT * FROM portal_jobs WHERE machine=? AND node_job_id=?').get(renamed,'native-id');
  assert.deepEqual(byId,byKey);
  assert.deepEqual(byId,byNative);
  assert.deepEqual(JSON.parse(byId.data),{machine:renamed,name:old,project:old,sourceMachine:renamed,jobId:'existing-job',
    spec:{argv:['train',old]},machineSelection:{candidates:[renamed,'elsewhere']},selectionSummary:{selectedMachine:renamed}});
  assert.equal(db.prepare('SELECT data FROM portal_jobs WHERE id=?').get('expired-job').data,null);
  assert.equal(db.prepare('SELECT group_id FROM project_group_members_v2 WHERE owner_id=? AND machine=? AND project=?').get('owner',renamed,old).group_id,'group');
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM portal_state_v2').get().data).users[0].limits,{[renamed]:3});
  assert.deepEqual(JSON.parse(gunzipSync(db.prepare('SELECT data FROM portal_storage WHERE machine=?').get(renamed).data)),
    {projects:[{machine:renamed,slug:old}]});
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM directory_transfers WHERE id=?').get('resume-id').data),
    {machine:'other',from:renamed,id:'resume-id',bytes:100});
  const cipher=db.prepare('SELECT cipher FROM cloud_downloads WHERE machine=? AND id=?').get(renamed,'same-upload').cipher;
  assert.deepEqual(cloudBytes(key,renamed,cipher),payload);
  assert.throws(()=>cloudBytes(key,old,cipher));
  assert.equal(db.prepare('SELECT message FROM audit').get().message,old);
  assert.equal(migratePortal(database,mapping,{apply:true,cloudKey:key}).replacements,0);
});

test('dry-run finds composite key collisions and apply rolls back on encrypted data errors',t=>{
  const {database,db}=fixture(t);
  t.after(()=>db.close());
  db.prepare('INSERT INTO project_group_members_v2 VALUES(?,?,?,?)').run('owner',renamed,old,'another-group');
  assert.throws(()=>migratePortal(database,mapping),/collides with project_group_members_v2/);
  assert.throws(()=>migratePortal(database,mapping,{apply:true}),/collides with project_group_members_v2/);
  assert.equal(db.prepare('SELECT machine FROM portal_jobs WHERE id=?').get('existing-job').machine,old);
  db.prepare('DELETE FROM project_group_members_v2 WHERE machine=?').run(renamed);
  db.prepare('INSERT INTO cloud_downloads VALUES(?,?,?,?)').run('owner',old,'same-upload','corrupt');
  assert.throws(()=>migratePortal(database,mapping,{apply:true,cloudKey:randomBytes(32)}),/Cloud record migration failed/);
  assert.equal(db.prepare('SELECT machine FROM cloud_downloads').get().machine,old);
  assert.equal(db.prepare('SELECT machine FROM portal_jobs WHERE id=?').get('existing-job').machine,old);
  assert.throws(()=>machineMapping({a:'b',b:'c'}),/disjoint/);
});

test('node plan migrates configured machines, peer lookup and both copies of a resume request',t=>{
  const dir=directory(t), root=join(dir,'state'), releaseRoot=join(dir,'releases');
  const installed=join(releaseRoot,'version','profiles','peer');
  mkdirSync(installed,{recursive:true});
  symlinkSync('version',join(releaseRoot,'current'));
  mkdirSync(join(root,'transfers'),{recursive:true});
  const profile={root,machine:old,workspacesRoot:'/data/projects',transferPeers:{[old]:{address:'peer.example.invalid'}}};
  const config=join(dir,'node-install.json'), live=join(installed,'node-config.json');
  const file=join(root,'transfers','01234567-1234-1234-1234-012345678901.json');
  writeFileSync(config,JSON.stringify({releaseRoot,profiles:{peer:profile}}),{mode:0o600});
  writeFileSync(live,JSON.stringify(profile),{mode:0o640});
  writeFileSync(file,JSON.stringify({sourceMachine:old,bytes:55,request:{sourceMachine:old},description:old}),{mode:0o600});
  const time=new Date('2025-01-01T00:00:00Z');
  utimesSync(file,time,time);
  assert.equal(migrateNode(config,mapping).replacements,6);
  assert.equal(JSON.parse(readFileSync(live,'utf8')).machine,old);
  assert.equal(migrateNode(config,mapping,{apply:true}).replacements,6);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{sourceMachine:renamed,bytes:55,request:{sourceMachine:renamed},description:old});
  assert.equal(statSync(file).mtimeMs,time.getTime());
  assert.equal(statSync(live).mode&0o777,0o640);
  assert.deepEqual(JSON.parse(readFileSync(live,'utf8')).transferPeers,{[renamed]:{address:'peer.example.invalid'}});
  assert.equal(migrateNode(config,mapping,{apply:true}).replacements,0);
});
