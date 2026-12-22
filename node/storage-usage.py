"""Disk usage from the root quota sample and the ID registry; requests never scan.

stargate-quota-sample.timer (root) writes samples/quota.json every minute.
The hourly collector only measures .trash and counts output folders.
"""
import importlib.util,os
from datetime import datetime,timezone
from pathlib import Path
ORDER=('project','images','dataset','inbox','platform','external','unassignedOutputs')


def module(name):
    spec=importlib.util.spec_from_file_location(name,Path(__file__).with_name(name+'.py'))
    result=importlib.util.module_from_spec(spec);spec.loader.exec_module(result);return result


def saved(path):
    try:return module('project-store').read_json(path)
    except (OSError,ValueError,TypeError,AttributeError,RecursionError):return None


def archive_root(config):
    """An inaccessible archive must not look like a single-disk node."""
    try:return module('output-store').archive(config),True
    except (OSError,ValueError):return None,False


class Sample:
    """One reading of samples/quota.json mapped through the registry."""
    def __init__(self,config):
        self.config=config;self.d=module('local-data');root=self.d.root(config,'root')
        self.quota=saved(root/'samples'/'quota.json')
        self.limits=saved(root/'samples'/'quota-limits.json') or {}
        self.desired=saved(root/'quota'/'limits.json') or {}
        self.migrated=saved(root/'quota'/'migrated.json') is not None
        try:self.names={value:key for key,value in module('quota-ids').read(root/'quota')['ids'].items()}
        except (OSError,ValueError,TypeError,AttributeError):self.names={}
        self.disks=[];seen={}
        for mount in config.get('dataMountPoints') or []:
            try:
                mount=str(Path(mount).resolve(strict=True));device=os.stat(mount).st_dev
            except OSError:device=('missing',mount)
            if device in seen:continue
            seen[device]=mount;self.disks.append((str(mount),device))
        filesystems=(self.quota or {}).get('filesystems') if isinstance(self.quota,dict) else None
        self.filesystems={}
        for mount,_ in self.disks:
            row=next((fs for fs in filesystems or [] if isinstance(fs,dict) and mount in (fs.get('mountPoints') or [])),None)
            if row is not None and row.get('quota') is True and isinstance(row.get('ids'),dict):self.filesystems[mount]=row
        self.hot_mount=self.mount(root)
        self.hot_deductions,self.incomplete_outputs=self._archive_adjustments(root)

    def _archive_adjustments(self,root):
        """Subtract held old copies on the hot disk and flag samples crossing a switch."""
        deductions={};incomplete=set()
        v3=root/'.output-switch'/'v3'
        try:entries=list(v3.iterdir())
        except OSError:return deductions,incomplete
        sample_ts=None
        if isinstance(self.checked,str) and self.checked:
            try:sample_ts=datetime.fromisoformat(self.checked.replace('Z','+00:00')).timestamp()
            except ValueError:sample_ts=None
        q=module('quota-ids')
        for folder in entries:
            tx=saved(folder/'tx.json')
            if not isinstance(tx,dict) or tx.get('version')!=3:continue
            owner,project=tx.get('ownerId'),tx.get('project')
            if not owner or not project:continue
            key=q.outputs_key(owner,project)
            state=tx.get('state')
            if state=='COPYING':
                if tx.get('tagStartedAt') is not None:incomplete.add(key)
                continue
            tag_started=tx.get('tagStartedAt')
            switched_at=tx.get('switchedAt')
            gc_started=tx.get('gcStartedAt')
            swap_exists=(folder/'swap').is_dir() and not (folder/'swap').is_symlink()
            if state in ('PREPARED','GC'):
                incomplete.add(key);continue
            if state in ('HOLD','CHECK'):
                if not swap_exists:continue
                if sample_ts is None or switched_at is None:
                    incomplete.add(key);continue
                if tag_started is not None and sample_ts<tag_started:
                    continue
                if sample_ts<=switched_at or (gc_started is not None and sample_ts>=gc_started):
                    incomplete.add(key);continue
                hot_bytes=tx.get('hotBytes')
                if type(hot_bytes) is int and hot_bytes>0:
                    deductions[key]=deductions.get(key,0)+hot_bytes
        return deductions,incomplete

    @property
    def checked(self):return self.quota.get('checkedAt') if isinstance(self.quota,dict) else None

    def mount(self,path):
        try:device=os.stat(path).st_dev
        except OSError:return None
        return next((mount for mount,value in self.disks if value==device),None)

    def bytes(self,mount):
        totals={}
        for raw,row in self.filesystems[mount]['ids'].items():
            if not str(raw).isdigit() or not isinstance(row,dict):continue
            key=self.names.get(int(raw)) if int(raw) else None
            totals[key]=totals.get(key,0)+int(row.get('bytes') or 0)
        if mount==self.hot_mount and self.hot_deductions:
            for key,deduct in self.hot_deductions.items():
                if key in totals:totals[key]=max(0,totals[key]-deduct)
        return totals

    def size(self,key,path,*,may_vanish=False):
        """{'size','complete'} for one key on the disk holding `path`; None when it is unknown.

        An unregistered key has no bytes. A registered key absent from the sample
        is zero only for outputs and environments (may_vanish), whose last inode
        can go away; a dataset or project-files ID keeps its directory inode, so
        absence means it is not tagged yet and stays unknown.
        """
        mount=self.mount(path)
        if mount not in self.filesystems:return None
        totals=self.bytes(mount)
        complete=key not in self.incomplete_outputs
        if key in totals:return {'size':totals[key],'complete':complete}
        value=next((value for value,name in self.names.items() if name==key),None)
        if value is None or (may_vanish and type((self.quota or {}).get('next')) is int and value<self.quota['next']):
            return {'size':0,'complete':complete}
        return None

    def limit(self,key,path):
        mount=self.mount(path);fs=self.filesystems.get(mount,{})
        if not self.limits and not self.desired.get('limits') and not any('enforced' in row for row in (self.quota or {}).get('filesystems',[])):return {}
        number=next((str(number) for number,name in self.names.items() if name==key),None)
        quota=(fs.get('ids') or {}).get(number,{})
        status=(self.limits.get('projects') or {}).get(key,{})
        desired=next((row['bytes'] for row in self.desired.get('limits',[]) if isinstance(row,dict) and type(row.get('bytes')) is int and 0<row['bytes']<=2**53-1 and module('quota-ids').files_key(row.get('ownerId'),row.get('project'))==key),None)
        requested=desired if desired is not None else self.limits.get('defaultLimitBytes',100_000_000_000)
        # A newer request stays pending until the root applier processes it. Its
        # clamped target is authoritative only for that same requested value.
        current=status if status.get('requestedLimitBytes')==requested else {}
        return {'limitBytes':quota.get('limitBytes'), 'enforced':fs.get('enforced'),
                'requestedLimitBytes':requested,'desiredLimitBytes':current.get('desiredLimitBytes',requested),
                'effectiveLimitBytes':current.get('effectiveLimitBytes'),'graceUntil':current.get('graceUntil'),
                'limitBlockBytes':fs.get('blockBytes') or current.get('limitBlockBytes')}

    def items(self,mount,used):
        q=module('quota-ids');projects={};rows=[];untracked=0
        totals=self.bytes(mount)
        for key,value in totals.items():
            kind=q.describe(key) if key else None
            if kind is None:untracked+=value;continue
            if kind[0]=='project':
                row=projects.setdefault(kind[1:3],{'kind':'project','ownerId':kind[1],'project':kind[2],'files':0,'outputs':0,'environment':0})
                row[{'files':'files','outputs':'outputs','env':'environment'}[kind[3]]]+=value
                if kind[3]=='files':row.update(self.limit(key,mount))
            elif kind[0]=='images':rows.append({'kind':'images','ownerId':kind[1],'bytes':value})
            elif kind[0]=='dataset':rows.append({'kind':'dataset','name':kind[1],'bytes':value})
            elif kind[0]=='external':rows.append({'kind':'external','path':kind[1],'bytes':value})
            else:rows.append({'kind':kind[0],'bytes':value})
        rows+=[row for row in projects.values() if row['files'] or row['outputs'] or row['environment']]
        rows=[row for row in rows if row['kind']=='project' or row['bytes']]
        size=lambda row:row['files']+row['outputs']+row['environment'] if row['kind']=='project' else row['bytes']
        rows.sort(key=lambda row:(ORDER.index(row['kind']),-size(row)))
        return rows+[{'kind':'untracked','bytes':untracked},{'kind':'filesystem','bytes':used-sum(totals.values())}]


def roles(config,sample):
    result={}
    for role,field in (('workspace','workspacesRoot'),('datasets','datasetsRoot')):
        if config.get(field):
            mount=sample.mount(config[field])
            if mount is not None:result.setdefault(mount,[]).append(role)
    return result


def disks(config,sample,collected):
    d=module('local-data');result=[];assigned=roles(config,sample);trash=(collected or {}).get('trash') or {}
    for mount,_ in sample.disks:
        measured=trash.get(mount) or {}
        row={'mountPoint':mount,'totalBytes':None,'usedBytes':None,'availableBytes':None,'media':None,
             'roles':assigned.get(mount,[]),'accounting':'unavailable','items':[],
             'trashBytes':measured.get('size') if measured.get('complete') else None}
        fs=sample.filesystems.get(mount)
        if fs is not None and all(type(fs.get(k)) is int for k in ('totalBytes','usedBytes','availableBytes')):
            row.update({k:fs[k] for k in ('totalBytes','usedBytes','availableBytes')},media=d.disk_media(mount),accounting='quota')
            row['items']=sample.items(mount,fs['usedBytes'])
        else:
            try:row.update({k:v for k,v in d.disk_usage(d.require_data_path(config,mount)).items() if k!='fs'})
            except (OSError,ValueError):pass
        result.append(row)
    return result


def cached(ops,result):
    """projects.list {includeUsage:true}: read the samples, O(IDs), no file walk."""
    q=module('quota-ids');sample=Sample(ops.config);collected=saved(ops.store.root/'samples'/'storage-usage.json')
    counts=(collected or {}).get('outputs') if isinstance(collected,dict) else None
    unassigned=isinstance(collected,dict) and collected.get('unassignedOutputs')
    history,available=archive_root(ops.config)
    registered=set(sample.names.values())
    for row in result['projects']:
        owner=row.get('ownerId') or row.get('userId');project=row['project']
        # Unregistered files mean the project was never tagged: unknown, not zero.
        files=sample.size(q.files_key(owner,project),ops.store.path) if q.files_key(owner,project) in registered else None
        outputs=sample.size(q.outputs_key(owner,project),ops.store.root,may_vanish=True) if sample.migrated and available else None
        if history and outputs:
            cold=sample.size(q.outputs_key(owner,project),history,may_vanish=True)
            outputs=({'size':outputs['size']+cold['size'],'complete':outputs['complete'] and cold['complete'],'archiveBytes':cold['size']} if cold else None)
        environment=sample.size(q.env_key(owner,project),ops.store.path,may_vanish=True) if sample.migrated else None
        row.update(files or {'size':None,'complete':False})
        row.update(sample.limit(q.files_key(owner,project),ops.store.path))
        count=counts.get(owner+'/'+project,None if unassigned else 0) if isinstance(counts,dict) else None
        if outputs and collected is not None and (count is None or unassigned):
            # Keep known counts and measured bytes as lower bounds. An
            # unassigned job may belong to any project, even one with no bytes.
            outputs['complete']=False
            if not outputs['size']:outputs['size']=None
            if outputs.get('archiveBytes')==0:outputs['archiveBytes']=None
        row['outputs']={**(outputs or {'size':None,'complete':False}),'count':count}
        row['environment']=environment or {'size':None,'complete':False}
    return {**result,'disks':disks(ops.config,sample,collected),'checkedAt':sample.checked}


def output_counts(ops,*,snapshot=None):
    """Finished-or-not output folders per project, from job records; never sizes."""
    s=module('project-store');d=s.data();root=ops.store.root;counts={};catalog=[]
    archive,_=archive_root(ops.config)
    incomplete=set();unassigned=False
    try:
        with s.directory(root/'outputs') as fd,os.scandir(fd) as entries:
            for entry in entries:
                if not s.JOB_ID.fullmatch(entry.name):continue
                linked=entry.is_symlink()
                if not linked and not entry.is_dir(follow_symlinks=False):continue
                try:
                    job=s.read_json(root/'jobs'/(entry.name+'.json'))
                    owner=d.name(job.get('ownerId') or job.get('userId'))
                    project=d.name(job['project'])
                except (OSError,ValueError,TypeError,KeyError,AttributeError,RecursionError) as error:
                    if not linked and isinstance(error,FileNotFoundError):
                        # A CPU terminal has an output folder but no scheduler job.
                        terminal=saved(root/'terminals'/(entry.name+'.json'))
                        if isinstance(terminal,dict) and not terminal.get('interactive'):continue
                    # An alias can only make a count unknown. Never open its
                    # target or use it to credit a project without a job record.
                    if linked:
                        try:
                            parts=os.readlink(entry.name,dir_fd=fd).split('/')
                            if len(parts)==5 and parts[:2]==['','job-archive'] and parts[4]==entry.name:
                                incomplete.add(d.name(parts[2])+'/'+d.name(parts[3]))
                                continue
                        except (OSError,ValueError):pass
                    unassigned=True
                    continue
                group=owner+'/'+project
                if linked:
                    try:
                        if archive is None:raise ValueError('无可用归档盘。')
                        key=group+'/'+entry.name
                        if os.readlink(entry.name,dir_fd=fd)!='/job-archive/'+key:raise ValueError('无效归档位置。')
                        s.private_dir(archive/'projects'/key)
                    except (OSError,ValueError):
                        incomplete.add(group);continue
                    catalog.append({'ownerId':owner,'project':project,'jobId':entry.name,'name':job.get('name',''),
                                    'path':'projects/'+key,'containerPath':'/job-outputs/'+entry.name})
                counts[group]=counts.get(group,0)+1
    except FileNotFoundError:pass
    if snapshot is not None and unassigned:snapshot['unassignedOutputs']=True
    if archive is not None:
        catalog.sort(key=lambda row:row['path'])
        s.atomic_json(archive/'catalog.json',{'checkedAt':datetime.now(timezone.utc).isoformat(),
                                             'complete':not incomplete and not unassigned,'jobs':catalog})
    counts.update(dict.fromkeys(incomplete))
    return counts


def refresh(ops):
    """Hourly: .trash sizes per disk and output counts, written atomically."""
    s=module('project-store');data=s.data();sample=Sample(ops.config);trash={}
    roots=[ops.store.root,ops.store.path]
    history,available=archive_root(ops.config)
    if history:roots.append(history)
    try:
        datasets=data.root(ops.config,'datasetsRoot')
        roots.append(datasets)
        if not available and (mount:=sample.mount(datasets)) is not None:
            trash[mount]={'size':None,'complete':False}
    except (OSError,ValueError):pass
    try:
        inbox=data.inbox_root(ops.config)
        data.tag_inbox(ops.config)
        roots.append(inbox)
    except (OSError,ValueError):pass
    for base in dict.fromkeys(roots):
        mount=sample.mount(base)
        if mount is None:continue
        try:(base/'.trash').lstat();value=data.size(base/'.trash',partial=True)
        except FileNotFoundError:value={'size':0,'complete':True}
        except OSError:value={'size':None,'complete':False}
        old=trash.get(mount,{'size':0,'complete':True})
        trash[mount]={'size':None if old['size'] is None or value['size'] is None else old['size']+value['size'],
                      'complete':old['complete'] and value['complete']}
    value={'checkedAt':datetime.now(timezone.utc).isoformat(),'trash':trash}
    try:value['outputs']=output_counts(ops,snapshot=value)
    except OSError:value['outputs']=None
    folder=s.private_dir(ops.store.root/'samples',create=True)
    s.atomic_json(folder/'storage-usage.json',value)
    (folder/'storage-areas.json').unlink(missing_ok=True)
    return value
