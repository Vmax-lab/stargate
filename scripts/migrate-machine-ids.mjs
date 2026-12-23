#!/usr/bin/env node
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {closeSync,fchmodSync,fchownSync,fsyncSync,lstatSync,openSync,readFileSync,readdirSync,realpathSync,renameSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {gunzipSync,gzipSync} from 'node:zlib';

// This is a one-time offline migration. The real mapping and keys are private inputs.
export function machineMapping(value){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Expected a JSON object with old and new machine IDs');
  const mapping=new Map(Object.entries(value)), targets=[...mapping.values()];
  const id=/^[a-z0-9][a-z0-9._-]{0,63}$/;
  if(!mapping.size||[...mapping.keys(),...targets].some(name=>typeof name!=='string'||!id.test(name))||
    new Set(targets).size!==targets.length||targets.some(name=>mapping.has(name)))
    throw Error('Machine IDs must form a one-to-one mapping with disjoint old and new names');
  return mapping;
}

function visitPath(value,path,leaf){
  if(!value||typeof value!=='object'||!Object.hasOwn(value,path[0]))return;
  const [key,...rest]=path;
  if(rest.length===0){
    leaf(value,key);
  }else if(rest[0]==='*'){
    const children=value[key];
    if(!children||typeof children!=='object')return;
    for(const index of Object.keys(children)){
      if(rest.length===1)leaf(children,index);
      else visitPath(children[index],rest.slice(1),leaf);
    }
  }else visitPath(value[key],rest,leaf);
}

const jobPaths=['machine','sourceMachine','spec.machine','spec.sourceMachine','request.machine','request.sourceMachine',
  'machineSelection.candidates.*','request.machineSelection.candidates.*','selectionSummary.selectedMachine',
  'selectionSummary.storageExcluded.*.machine','selectionSummary.rejected.*.machine','projectPreparation.from',
  'projectPreparation.machine','trainingStoragePlan.machine','trainingStorageRequest.projectFootprint.sourceMachine',
  'trainingPreparations.*.preparation.sourceMachine','trainingPreparations.*.preparation.targetMachine',
  'trainingPreparations.*.planRequest.projectFootprint.sourceMachine'];

const routePaths=['machine','from','sourceMachine','targetMachine','storageMachine','destinationMachine',
  'source.machine','target.machine','request.machine','request.sourceMachine','request.targetMachine',
  'request.from','request.source.machine','request.target.machine','args.machine','args.sourceMachine','args.targetMachine'];

const portalPaths={
  portal_jobs:jobPaths,
  portal_state:jobPaths.map(path=>'jobs.*.'+path),
  portal_state_v2:jobPaths.map(path=>'jobs.*.'+path),
  portal_storage:['machine','hosts.*.machine','hosts.*.id','projects.*.machine','datasets.*.machine',
    'datasets.*.sourceMachine','disks.*.machine','inventory.*.machine','inventory.*.id'],
  file_authorizations:['args.machine'],
  personal_file_authorizations:['machine','args.machine','binding.machine','claims.machine'],
  project_copies:routePaths,
  transfers:[...routePaths,'archiveLane.targetMachine','archiveLane.sourceMachine',
    'trainingPreparation.preparation.sourceMachine','trainingPreparation.preparation.targetMachine'],
  directory_transfers:routePaths,
  dataset_copies:[...routePaths,'source','target'],
  dataset_upload_placements:['requestedMachine','candidateMachine','storageMachine'],
  dataset_cache_actions:[...routePaths,'steps.*.machine'],
  dataset_deletions:['machine','sourceMachine','targetMachine','steps.*.machine','events.*.machine',
    ...['plan','result','committed','fence'].flatMap(name=>[
      `steps.*.${name}.machine`,`steps.*.${name}.authority.sourceMachine`,
      `steps.*.${name}.authority.grants.*.targetMachine`,
      ...['sourceMachine','targetMachine'].flatMap(field=>[
        `steps.*.${name}.authorityReferences.*.${field}`,`steps.*.${name}.authorityAliases.*.authorityReference.${field}`])]),
    'steps.*.phaseArguments.commit.sourceResult.machine','steps.*.phaseArguments.isolate.targets.*.machine',
    ...['sourceMachine','targetMachine'].flatMap(field=>[
      `steps.*.phaseArguments.isolate.targets.*.authorityReferences.*.${field}`,
      `steps.*.phaseArguments.isolate.targets.*.authorityAliases.*.authorityReference.${field}`])],
  storage_archives:[...routePaths,'storage.sourceMachine'],
  storage_display_readings:['machine','sourceMachine','targetMachine','hosts.*.id'],
  maintenance_requests:['machine','scope','machines.*','request.machine','request.scope','result.machine',
    'steps.*.machine','events.*.machine'],
  operational_maintenance:['machine','scope'],
  operational_maintenance_v2:['machine','scope'],
  job_notification_outbox:['machine','job.machine','event.machine'],
  job_notification_outbox_v2:['machine','job.machine','event.machine'],
};
const portalKeyPaths={
  portal_state:['users.*.limits','storage','maintenance.machines'],
  portal_state_v2:['users.*.limits','storage','maintenance.machines'],
  operational_maintenance:['machines'],
  operational_maintenance_v2:['machines'],
};

// Map only named record fields. Command arguments, paths, audit prose and project names are user data.
export function rewriteMachineReferences(document,paths,keyPaths,mapping){
  let changed=0;
  for(const path of paths)visitPath(document,path.split('.'),(owner,key)=>{
    if(mapping.has(owner[key])){owner[key]=mapping.get(owner[key]);changed++;}
  });
  for(const path of keyPaths)visitPath(document,path.split('.'),(owner,key)=>{
    const record=owner[key];
    if(!record||typeof record!=='object'||Array.isArray(record))return;
    for(const [oldName,newName] of mapping){
      if(!Object.hasOwn(record,oldName))continue;
      if(Object.hasOwn(record,newName))throw Error(`Machine key collision at ${path}: ${oldName} and ${newName}`);
      Object.defineProperty(record,newName,{value:record[oldName],enumerable:true,writable:true,configurable:true});
      delete record[oldName];
      changed++;
    }
  });
  return changed;
}

const sqlFields={portal_jobs:['machine'],portal_storage:['machine'],cloud_downloads:['machine'],cloud_imports:['machine'],
  project_group_members:['machine'],project_group_members_v2:['machine'],project_groups:['primary_machine'],
  project_groups_v2:['primary_machine'],project_labels:['machine'],project_labels_v2:['machine'],
  project_shared:['machine'],project_shared_v2:['machine'],project_storage_limits:['machine'],project_storage_limits_v2:['machine'],
  dataset_copies:['target'],dataset_deletion_fences:['machine'],dataset_removal_exclusions:['machine'],
  storage_archives:['machine'],storage_display_readings:['machine','scope']};
const jsonColumns={storage_display_readings:'value_json',job_notification_outbox:'payload',job_notification_outbox_v2:'payload'};
const encrypted=new Set(['cloud_downloads','cloud_imports']);
const sqlName=name=>'"'+name.replaceAll('"','""')+'"';
const cloudBinding=(row,machine)=>'gpuq-cloud:'+JSON.stringify([row.user_id,machine,row.id]);

function decryptCloud(row,key,machine,encoded){
  const buffer=Buffer.from(encoded,'base64');
  const cipher=createDecipheriv('aes-256-gcm',key,buffer.subarray(0,12));
  cipher.setAAD(Buffer.from(cloudBinding(row,machine)));
  cipher.setAuthTag(buffer.subarray(12,28));
  return Buffer.concat([cipher.update(buffer.subarray(28)),cipher.final()]);
}

function rebindCloud(row,key,machine,apply){
  if(key?.length!==32)throw Error('A 32-byte cloud encryption key is required for this store');
  const plaintext=decryptCloud(row,key,row.machine,row.cipher);
  try{
    if(!apply)return;
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(cloudBinding(row,machine)));
    const ciphertext=Buffer.concat([cipher.update(plaintext),cipher.final()]);
    const encoded=Buffer.concat([iv,cipher.getAuthTag(),ciphertext]).toString('base64');
    const opened=decryptCloud(row,key,machine,encoded);
    try{if(!plaintext.equals(opened))throw Error('Cloud record could not be re-encrypted');}
    finally{opened.fill(0);}
    return encoded;
  }finally{plaintext.fill(0);}
}

function counts(db,names){
  return Object.fromEntries(names.map(name=>[name,db.prepare(`SELECT count(*) AS n FROM ${sqlName(name)}`).get().n]));
}

function checkKeys(db,table,fields,mapping){
  if(!fields.length)return;
  const indexes=db.prepare(`PRAGMA index_list(${sqlName(table)})`).all().filter(index=>index.unique);
  const possible=indexes.map(index=>({name:index.name,columns:db.prepare(`PRAGMA index_info(${sqlName(index.name)})`).all().map(c=>c.name)}));
  if(table==='portal_jobs')possible.push({name:'node job lookup',columns:['machine','node_job_id'],existing:true});
  for(const {name,columns,existing} of possible){
    if(!columns.some(column=>fields.includes(column)))continue;
    if(columns.includes(null))throw Error(`Review the expression index ${name} in ${table} before migration`);
    const parameters=[];
    const expressions=columns.map(column=>{
      const sql=sqlName(column);
      if(!fields.includes(column))return sql;
      parameters.push(...[...mapping].flat());
      return `CASE ${sql} ${[...mapping].map(()=>'WHEN ? THEN ?').join(' ')} ELSE ${sql} END`;
    });
    const condition=existing?'count(DISTINCT machine)>1':'count(*)>1';
    const present=columns.map(column=>`${sqlName(column)} IS NOT NULL`).join(' AND ');
    if(db.prepare(`SELECT 1 FROM ${sqlName(table)} WHERE ${present} GROUP BY ${expressions.join(',')} HAVING ${condition} LIMIT 1`).get(...parameters))
      throw Error(`Machine migration collides with ${table} ${name}`);
  }
}

export function migratePortal(database,mapping,{apply=false,cloudKey}={}){
  const db=new DatabaseSync(database,{readOnly:!apply});
  try{
    db.exec(apply?'BEGIN IMMEDIATE':'BEGIN');
    const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>row.name);
    const before=counts(db,tables), report={replacements:0,gzipChecked:0,cloudRebound:0,tables:{},rowCounts:before,collisionChecks:0};
    for(const table of tables){
      const fields=sqlFields[table]||[], paths=portalPaths[table], keys=portalKeyPaths[table]||[];
      if(!fields.length&&!paths)continue;
      const json=paths&&(jsonColumns[table]||'data');
      const selected=[...new Set([...fields,...(json?[json]:[]),...(encrypted.has(table)?['user_id','id','cipher']:[])])];
      const name=sqlName(table), available=db.prepare(`PRAGMA table_info(${name})`).all().map(column=>column.name);
      if(selected.some(column=>!available.includes(column)))throw Error(`Unexpected columns in ${table}`);
      checkKeys(db,table,fields,mapping);
      if(fields.length)report.collisionChecks++;
      const updates=new Map();
      for(const row of db.prepare(`SELECT rowid AS migration_row,${selected.map(sqlName).join(',')} FROM ${name} ORDER BY rowid`).iterate()){
        const change={};
        let refs=0;
        for(const field of fields){
          if(mapping.has(row[field])){change[field]=mapping.get(row[field]);refs++;}
        }
        if(json&&row[json]!==null){
          const compressed=typeof row[json]!=='string'&&row[json][0]===0x1f&&row[json][1]===0x8b;
          if(compressed)report.gzipChecked++;
          const decoded=compressed?gunzipSync(row[json]).toString('utf8')
            :typeof row[json]==='string'?row[json]:Buffer.from(row[json]).toString('utf8');
          const value=JSON.parse(decoded), n=rewriteMachineReferences(value,paths,keys,mapping);
          refs+=n;
          if(n){
            const text=JSON.stringify(value);
            change[json]=compressed?gzipSync(text):typeof row[json]==='string'?text:Buffer.from(text);
          }
        }
        if(encrypted.has(table)&&change.machine){
          try{change.cipher=rebindCloud(row,cloudKey,change.machine,apply);}
          catch(error){throw Error(`Cloud record migration failed in ${table} row ${row.migration_row}`,{cause:error});}
          report.cloudRebound++;
        }
        if(!refs)continue;
        report.replacements+=refs;
        const summary=report.tables[table]??={rows:0,references:0};
        summary.rows++;
        summary.references+=refs;
        if(apply){
          const columns=Object.keys(change), shape=columns.join(',');
          if(!updates.has(shape))updates.set(shape,db.prepare(`UPDATE ${name} SET ${columns.map(column=>`${sqlName(column)}=?`).join(',')} WHERE rowid=?`));
          updates.get(shape).run(...Object.values(change),row.migration_row);
        }
      }
    }
    if(JSON.stringify(counts(db,tables))!==JSON.stringify(before))throw Error('Row counts changed');
    const checks=db.prepare('PRAGMA quick_check').all();
    if(checks.length!==1||Object.values(checks[0])[0]!=='ok')throw Error('SQLite quick_check failed');
    db.exec(apply?'COMMIT':'ROLLBACK');
    return report;
  }catch(error){
    if(db.isTransaction)db.exec('ROLLBACK');
    throw error;
  }finally{db.close();}
}

const profilePaths=['machine','datasets.machine','datasets.authority.machine','datasets.sourceMachine','datasets.targetMachine',
  'archive.machine','archive.sourceMachine','warehouse.machine','warehouse.sourceMachine','warehouse.storageMachine'];
const nodeShapes={
  install:[profilePaths.map(path=>'profiles.*.'+path),['profiles.*.transferPeers','profiles.*.datasets.sources']],
  profile:[profilePaths,['transferPeers','datasets.sources']],
  transfer:[routePaths,['transferPeers']],
  config:[['machine','sourceMachine','targetMachine','storageMachine','machines.*','nodes.*.machine'],
    ['transport.hosts','collector.hosts','fileLanEndpoints','transferPeers']],
  teams:[[],[]],
};

function asJsonChange(path,shape,mapping){
  const file=lstatSync(path);
  if(!file.isFile()||file.nlink!==1)throw Error(`Expected an independent regular file: ${path}`);
  const doc=JSON.parse(readFileSync(path,'utf8')), [paths,keys]=nodeShapes[shape];
  const references=shape==='teams'?doc.reduce((total,team)=>total+rewriteMachineReferences(team,['machines.*'],['fileLanEndpoints'],mapping),0)
    :rewriteMachineReferences(doc,paths,keys,mapping);
  return {path,file,doc,references};
}

function saveJson({path,file,doc}){
  const current=lstatSync(path);
  if(current.ino!==file.ino||current.dev!==file.dev||current.mtimeMs!==file.mtimeMs||current.size!==file.size)
    throw Error(`File changed during planning: ${path}`);
  const temporary=join(dirname(path),`.machine-migration-${randomBytes(8).toString('hex')}`);
  const handle=openSync(temporary,'wx',0o600);
  try{
    try{
      writeFileSync(handle,JSON.stringify(doc,null,2)+'\n');
      fchownSync(handle,file.uid,file.gid);
      fchmodSync(handle,file.mode&0o777);
      fsyncSync(handle);
    }finally{closeSync(handle);}
    utimesSync(temporary,file.atime,file.mtime);
    renameSync(temporary,path);
    const directory=openSync(dirname(path),'r');
    try{fsyncSync(directory);}finally{closeSync(directory);}
  }finally{
    try{unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}
  }
}

export function migrateNode(config,mapping,{apply=false,also=[]}={}){
  const planned=[asJsonChange(config,'install',mapping)], install=planned[0].doc;
  const directoryEntries=path=>{
    try{return readdirSync(path,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return [];throw error;}
  };
  const release=join(install.releaseRoot,'current','profiles');
  for(const entry of directoryEntries(release).filter(row=>row.isDirectory()))
    planned.push(asJsonChange(join(realpathSync(release),entry.name,'node-config.json'),'profile',mapping));
  for(const root of new Set(Object.values(install.profiles).map(profile=>profile.root))){
    for(const folder of ['transfers','file-grants']){
      const directory=join(root,folder);
      for(const entry of directoryEntries(directory).filter(row=>row.isFile()&&/^[a-f0-9-]{36}(?:\.source)?\.json$/.test(row.name)))
        planned.push(asJsonChange(join(directory,entry.name),'transfer',mapping));
    }
  }
  for(const path of also)planned.push(asJsonChange(path,'profile',mapping));
  if(apply)for(const change of planned.filter(row=>row.references))saveJson(change);
  return {files:planned.length,changed:planned.filter(row=>row.references).map(({path,references})=>({path,references})),
    replacements:planned.reduce((total,row)=>total+row.references,0)};
}

function main(argv){
  const {values,positionals}=parseArgs({args:argv,allowPositionals:true,options:{mapping:{type:'string'},apply:{type:'boolean'},
    'cloud-key':{type:'string'},'also-profile':{type:'string',multiple:true},help:{type:'boolean'}}});
  if(values.help){
    console.log('node migrate-machine-ids.mjs {portal DB|node INSTALL_JSON|json KIND FILE} --mapping JSON [--apply] [--cloud-key FILE] [--also-profile FILE]');
    return;
  }
  if(!values.mapping)throw Error('Use --mapping with a private JSON mapping. Without --apply the migration is read-only.');
  const mapping=machineMapping(JSON.parse(readFileSync(values.mapping,'utf8')));
  const [command,path,file]=positionals;
  let result;
  if(command==='portal'&&positionals.length===2){
    const key=values['cloud-key']?readFileSync(values['cloud-key']):undefined;
    try{result=migratePortal(path,mapping,{apply:values.apply,cloudKey:key});}
    finally{key?.fill(0);}
  }else if(command==='node'&&positionals.length===2){
    result=migrateNode(path,mapping,{apply:values.apply,also:values['also-profile']});
  }else if(command==='json'&&positionals.length===3&&Object.hasOwn(nodeShapes,path)){
    const change=asJsonChange(file,path,mapping);
    if(values.apply&&change.references)saveJson(change);
    result={file:basename(file),replacements:change.references};
  }else throw Error('Expected portal DB, node INSTALL_JSON, or json KIND FILE; use --help');
  console.log(JSON.stringify({mode:values.apply?'apply':'dry-run',...result}));
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{main(process.argv.slice(2));}
  catch(error){console.error(error.message);process.exitCode=1;}
}
