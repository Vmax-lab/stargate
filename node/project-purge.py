"""One shared seven-day trash for projects, datasets and task outputs."""
import contextlib,errno,fcntl,importlib.util,os,shutil,sqlite3,time,uuid
from pathlib import Path


def stuck_detail(error,*,reading=False):
    code=getattr(error,'code',None)
    if code=='project_busy':return '回收站条目正忙，请稍后重试'
    if reading:
        if code=='changed':return '记录过大'
        if code=='unsafe_path':return '记录文件异常'
        if isinstance(error,PermissionError) or getattr(error,'errno',None) in (errno.EACCES,errno.EPERM):return '无权限读取'
        if isinstance(error,OSError):return '无法读取记录文件'
        return '记录损坏或格式无效'
    if isinstance(error,PermissionError) or getattr(error,'errno',None) in (errno.EACCES,errno.EPERM):return '权限不足，可能为容器子 UID 创建的目录'
    if isinstance(error,FileNotFoundError) or getattr(error,'errno',None)==errno.ENOENT:return '原文件或目录不存在'
    if getattr(error,'errno',None) in (errno.ENOSPC,errno.EDQUOT):return '磁盘空间或配额不足'
    if getattr(error,'errno',None)==errno.EROFS:return '文件系统只读'
    if getattr(error,'errno',None)==errno.EBUSY:return '目录正忙'
    if getattr(error,'errno',None)==errno.EXDEV:return '与回收站不在同一块盘'
    if getattr(error,'errno',None) in (errno.ENOTDIR,errno.EISDIR,errno.EEXIST,errno.ENOTEMPTY):return '原路径或目标状态异常'
    if isinstance(error,OSError):return '文件系统错误'
    return '记录中的路径无效'


def stuck_reason(error,*,reading=False):
    prefix='记录无法读取' if reading else '未完成搬入回收站'
    return f'{prefix}：{stuck_detail(error,reading=reading)}。'


def module(name):
    s=importlib.util.spec_from_file_location(name,Path(__file__).with_name(name+'.py'))
    m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m


def finished_outputs(config):
    """Read local job ownership and scheduler state; unknown outputs stay put."""
    s=module('project-store');root=s.data().root(config,'root');rows=[];complete=True
    try:files=list((root/'jobs').iterdir())
    except FileNotFoundError:return [],not (root/'outputs').exists()
    except OSError:return [],False
    for file in files:
        if file.suffix!='.json' or not s.JOB_ID.fullmatch(file.stem):continue
        try:
            job=s.read_json(file)
            owner=job.get('ownerId') or job.get('userId');project=job.get('project')
            if not project:continue
            s.data().name(owner);s.data().name(project)
            path=root/'outputs'/file.stem
            try:path=s.data().module('output-store').resolve(config,path)
            except FileNotFoundError:continue
            rows.append({'jobId':file.stem,'ownerId':owner,'project':project,'path':str(path)})
        except (OSError,ValueError,AttributeError,TypeError,RecursionError):complete=False
    if not rows:return [],complete
    try:
        with contextlib.closing(sqlite3.connect('file:'+config['database']+'?mode=ro',uri=True)) as db:
            states=dict(db.execute('SELECT submit_key,state FROM jobs'))
    except (sqlite3.Error,KeyError):return [],False
    return [row for row in rows if states.get(row['jobId']) in ('SUCCEEDED','FAILED','CANCELED','LOST')],complete


class Trash:
    def __init__(self,config):
        self.config=config;self.d=module('local-data');self.s=module('project-store')
        self.roots=[self.d.root(config,k) for k in ('workspacesRoot','root')]
        self.storage=self.d.module('output-store')
        self.history=None;self.unavailable=False
        try:
            self.roots.append(self.d.root(config,'datasetsRoot'))
            self.history=self.storage.archive(config)
            if self.history is not None:self.roots.append(self.history)
        except (OSError,ValueError):self.unavailable=True
        try:
            info=self.d.inbox_info(config)
            if info['available']:self.roots.append(info['resolved'])
        except (OSError,ValueError):pass

    def base(self,path):
        path=Path(path)
        matches=[r for r in self.roots if path!=r and r in path.parents]
        if not matches:raise ValueError('删除对象必须在数据目录内。')
        return max(matches,key=lambda p:len(p.parts))

    def folders(self,base,create=False):
        folder=base/'.trash'
        if create:
            self.s.private_dir(folder,create=True)
            # Container directories like .trash must not keep PROJINHERIT (e.g. under dataset inbox).
            try:
                q=module('quota-ids');fd=self.d.open_directory(folder)
                try:q.setx(fd,q.projid(fd),False)
                finally:os.close(fd)
            except OSError:pass
        return folder

    def key(self,key):
        if not isinstance(key,str) or str(uuid.UUID(key))!=key:raise ValueError('请使用原删除UUID。')
        return key

    @contextlib.contextmanager
    def locked(self,folder,key):
        fd=os.open(folder/(self.key(key)+'.lock'),os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
        try:self.s.wait_project_lock(fd,fcntl.LOCK_EX,'回收站忙，请沿原编号稍后重试。');yield
        finally:os.close(fd)

    def move(self,folder,row):
        guard=self.storage.io_lock(self.config) if row.get('kind')=='output' else contextlib.nullcontext()
        with guard:
            source=Path(row['originalPath']);base=folder.parent;relative=str(source.relative_to(base))
            payload=folder/(row['key']+'.data')
            if not payload.exists():
                with self.d.parent(base,relative) as (fd,name):
                    trashfd=self.d.open_directory(folder)
                    try:os.rename(name,payload.name,src_dir_fd=fd,dst_dir_fd=trashfd);os.fsync(fd);os.fsync(trashfd)
                    finally:os.close(trashfd)
            link=self.storage.link_for_row(self.config,row) if base==self.history else None
            if link:
                if link[0].is_symlink() and os.readlink(link[0])==str(link[1]):link[0].unlink()
                self.storage.tidy(base,source)
            row['state']='TRASHED';self.s.atomic_json(folder/(row['key']+'.json'),row)
            return row

    def delete(self,source,key,kind,actor,**metadata):
        key=self.key(key);path=Path(source);base=self.base(path);folder=self.folders(base,create=True)
        request={'path':str(path),'kind':kind}
        with self.locked(folder,key):
            record=folder/(key+'.json')
            initial=not record.exists()
            if not initial:
                row=self.s.read_json(record)
                if row['request']!=request:raise ValueError('原删除编号已用于不同对象。')
                if row['state']=='MOVING':row=self.move(folder,row)
            else:
                # Walk parents without following links; the final symlink is never traversed.
                with self.d.parent(base,str(path.relative_to(base))) as (fd,name):
                    info=os.stat(name,dir_fd=fd,follow_symlinks=False)
                    if not (__import__('stat').S_ISDIR(info.st_mode) or __import__('stat').S_ISREG(info.st_mode)) or __import__('stat').S_ISLNK(info.st_mode):raise ValueError('请选择数据目录或普通文件。')
                row={**metadata,'key':key,'retirementId':key,'kind':kind,'request':request,
                     'state':'MOVING','originalPath':str(path),'actor':actor,'deletedAt':time.time(),
                     'retainUntil':metadata.get('retainUntil',time.time()+7*86400)}
                self.s.atomic_json(record,row);row=self.move(folder,row)
            self.trash_outputs(row,initial=initial)
            return row

    def delete_project(self,store,user,project,key,actor):
        path=store.path/self.d.name(user)/self.d.name(project);key=self.key(key);metadata={}
        if not (self.folders(self.base(path))/(key+'.json')).exists():
            store._project(user,project)
            rows,complete=finished_outputs(self.config)
            metadata={'outputJobs':[r['jobId'] for r in rows if (r['ownerId'],r['project'])==(user,project)],'outputsComplete':complete}
        return self.delete(path,key,'project',actor,project=project,userId=user,**metadata)

    def delete_member_oci(self,user,key,actor,*,username=None,name=None):
        owner=self.d.name(user);key=self.key(key)
        base=self.d.root(self.config,'workspacesRoot');path=base/'.oci'/owner
        folder=self.folders(base)
        label=f'.oci/{owner}'
        if isinstance(name,str) and name.strip():label+=f'（{name.strip()[:40]}）'
        elif isinstance(username,str) and username.strip():label+=f'（{username.strip()[:40]}）'
        meta={'userId':owner,'originalPathDisplay':label}
        if isinstance(username,str) and username.strip():meta['username']=username.strip()[:40]
        if isinstance(name,str) and name.strip():meta['name']=name.strip()[:40]
        if (folder/(key+'.json')).exists():
            return self.delete(path,key,'oci',actor,**meta)
        if not os.path.lexists(path):
            return {'key':key,'retirementId':key,'kind':'oci','userId':owner,'state':'ABSENT'}
        return self.delete(path,key,'oci',actor,**meta)

    def output_key(self,key,job):return str(uuid.uuid5(uuid.UUID(key),'output:'+job))

    def retry_output(self,key,job,path=''):
        """The same deletion key stays on its original disk even after restore and migration."""
        try:folder,row=self.find(key)
        except FileNotFoundError:return None
        if row.get('kind')!='output' or row.get('jobId')!=job or row.get('path','')!=path:
            raise ValueError('原删除编号已用于不同对象。')
        if row['state']=='MOVING':
            with self._locked_record(folder,key,'删除') as row:
                if row['state']=='MOVING':row=self.move(folder,row)
        return row

    def trash_outputs(self,row,*,initial=False):
        if row['kind']!='project' or row['state']!='TRASHED':return
        root=self.d.root(self.config,'root')
        def move_output(job,key):
            with self.storage.io_lock(self.config):
                if not initial and self.retry_output(key,job) is not None:return
                path=self.storage.resolve(self.config,root/'outputs'/job)
                self.delete(path,key,'output',row['actor'],jobId=job,project=row['project'],userId=row['userId'],
                            projectTrashKey=row['key'],retainUntil=row['retainUntil'])
        self.each_output(row,move_output)

    def each_output(self,row,action):
        if row['kind']!='project':return
        failure=None
        for job in row.get('outputJobs',[]):
            try:action(job,self.output_key(row['key'],job))
            except FileNotFoundError:pass  # Already removed separately.
            except (OSError,ValueError) as error:
                if failure is None:failure=error
        if failure is not None:raise failure

    def read_record(self,file,key):
        row=self.s.read_json(file)
        if not isinstance(row,dict) or not isinstance(row.get('state'),str) or not row['state']:
            raise ValueError('invalid trash record')
        row['key']=key
        return row

    def find(self,key):
        key=self.key(key)
        for base in self.roots:
            folder=self.folders(base)
            try:
                return folder,self.read_record(folder/(key+'.json'),key)
            except FileNotFoundError:continue
        if self.unavailable:raise ValueError('部分回收站暂时无法读取，请检查数据盘后按原编号重试。')
        raise FileNotFoundError('回收站条目不存在。')

    def _load_target(self,raw_key,action):
        key=self.key(raw_key)
        try:return self.find(key)
        except FileNotFoundError:raise
        except (ValueError,OSError,RecursionError) as error:
            raise ValueError(f'无法{action}：该条回收站记录无法读取（{stuck_detail(error,reading=True)}），请联系管理员在服务器上检查处理。') from None

    @contextlib.contextmanager
    def _locked_record(self,folder,key,action):
        with contextlib.ExitStack() as stack:
            try:stack.enter_context(self.locked(folder,key))
            except ValueError as error:
                if getattr(error,'code',None)=='project_busy':raise
                raise ValueError(f'无法{action}：无法锁定该条回收站记录（{stuck_detail(error)}），请联系管理员在服务器上检查处理。') from None
            except OSError as error:
                raise ValueError(f'无法{action}：无法锁定该条回收站记录（{stuck_detail(error)}），请联系管理员在服务器上检查处理。') from None
            try:row=self.read_record(folder/(key+'.json'),key)
            except FileNotFoundError:raise FileNotFoundError('回收站条目不存在。') from None
            except (ValueError,OSError,RecursionError) as error:
                raise ValueError(f'无法{action}：该条回收站记录无法读取（{stuck_detail(error,reading=True)}），请联系管理员在服务器上检查处理。') from None
            yield row

    def _finish_move(self,folder,row,action):
        if row['state']=='STUCK':
            raw=row.get('error')
            detail=raw.strip().rstrip('。') if isinstance(raw,str) and raw.strip() and '/' not in raw else '未完成搬入回收站'
            raise ValueError(f'无法{action}：该条目已卡住（{detail}），请管理员在服务器上核对后手动处理。')
        if row['state']!='MOVING':return row
        try:return self.move(folder,row)
        except (ValueError,OSError,KeyError,TypeError) as error:
            detail=stuck_detail(error)
            if action=='恢复':
                raise ValueError(f'无法恢复：该条目此前未能搬入回收站（{detail}），原内容可能仍在原位置。请联系管理员在服务器上检查后再处理。') from None
            raise ValueError(f'无法彻底清除：该条目此前未能搬入回收站（{detail}），原内容可能仍在原位置。请管理员在服务器上核对后手动处理原目录与该条记录。') from None

    def listing(self,args=None):
        rows=[]
        for base in self.roots:
            folder=self.folders(base)
            if not folder.exists():continue
            for file in sorted(folder.glob('*.json')):
                try:key=self.key(file.stem)
                except ValueError:continue
                try:row=self.read_record(file,key)
                except FileNotFoundError:continue
                except (ValueError,OSError,RecursionError) as error:
                    rows.append({'key':key,'retirementId':key,'state':'STUCK','error':stuck_reason(error,reading=True)})
                    continue
                if row['state']=='MOVING':
                    try:
                        with self.locked(folder,key):
                            try:row=self.read_record(file,key)
                            except FileNotFoundError:continue
                            except (ValueError,OSError,RecursionError) as error:
                                rows.append({'key':key,'retirementId':key,'state':'STUCK','error':stuck_reason(error,reading=True)})
                                continue
                            if row['state']=='MOVING':row=self.move(folder,row)
                    except (ValueError,OSError,KeyError,TypeError) as error:
                        rows.append({**row,'key':key,'state':'STUCK','error':stuck_reason(error)})
                        continue
                if row['state'] in ('TRASHED','STUCK'):
                    if row['state']=='STUCK':
                        raw=row.get('error')
                        if not isinstance(raw,str) or not raw.strip() or '/' in raw:
                            row={**row,'error':'未完成搬入回收站，请联系管理员检查。'}
                    rows.append(row)
        return {'items':rows,**({'complete':False} if self.unavailable else {})}

    @contextlib.contextmanager
    def restore_link(self,link):
        """Reserve the job name before taking the only payload out of trash."""
        if not link:
            yield
            return
        entry,target=link
        try:entry.symlink_to(target)
        except FileExistsError:
            if not entry.is_symlink() or os.readlink(entry)!=str(target):
                raise ValueError('任务目录已被占用，请先移走再恢复。') from None
            yield
        else:
            try:yield
            except BaseException:
                if entry.is_symlink() and os.readlink(entry)==str(target):entry.unlink()
                raise

    def restore(self,args):
        folder,row=self._load_target(args['key'],'恢复')
        with self._locked_record(folder,row['key'],'恢复') as row:
            if row['state']!='RESTORED':
                row=self._finish_move(folder,row,'恢复')
                retain=row.get('retainUntil')
                if not isinstance(retain,(int,float)) or isinstance(retain,bool):
                    raise ValueError('无法恢复：该条回收站记录缺少有效期信息，请联系管理员检查。')
                if time.time()>retain:raise ValueError('已超过7天恢复期。')
                self.trash_outputs(row)
                try:
                    path=Path(row['originalPath']);self.base(path)
                    relative=str(path.relative_to(folder.parent))
                except (ValueError,KeyError,TypeError) as error:
                    raise ValueError(f'无法恢复：该条回收站记录路径无效（{stuck_detail(error)}），请联系管理员检查。') from None
                guard=self.storage.io_lock(self.config) if row.get('kind')=='output' else contextlib.nullcontext()
                with guard:
                    link=self.storage.link_for_row(self.config,row) if folder.parent==self.history else None
                    base=folder.parent
                    if row['kind']=='output' and row.get('jobId') and row.get('path'):
                        # A partial restore must not recreate a deleted job root or
                        # leave an unreachable subtree on the wrong disk.
                        try:
                            entry=self.d.root(self.config,'root')/'outputs'/self.d.name(row['jobId'])
                            base=self.storage.resolve(self.config,entry)
                            relative=str(path.relative_to(base))
                        except (OSError,ValueError,KeyError):
                            raise ValueError('请先恢复原任务输出目录，再恢复其中的文件。') from None
                    moved=False
                    try:
                        with self.d.parent(base,relative,create=True) as (fd,name):
                            try:os.stat(name,dir_fd=fd,follow_symlinks=False)
                            except FileNotFoundError:pass
                            else:raise ValueError('原位置已有同名内容，请先改名再恢复。')
                            source=self.d.open_directory(folder)
                            try:
                                # Match target project ID on regular files when restoring into an inheriting dir (e.g. inbox).
                                try:
                                    q=module('quota-ids');flags,_,_,dst_id,_=q.getx(fd)
                                    if flags&q.FS_XFLAG_PROJINHERIT:
                                        item_fd=os.open(row['key']+'.data',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=source)
                                        try:
                                            if __import__('stat').S_ISREG(os.fstat(item_fd).st_mode):q.setx(item_fd,dst_id)
                                        finally:os.close(item_fd)
                                except OSError:pass
                                with self.restore_link(link):
                                    os.rename(row['key']+'.data',name,src_dir_fd=source,dst_dir_fd=fd)
                                moved=True
                                os.fsync(fd);os.fsync(source)
                            finally:os.close(source)
                    except FileNotFoundError:
                        raise ValueError('无法恢复：回收站中的数据不存在，请联系管理员检查。') from None
                    except OSError as error:
                        raise ValueError(f'无法恢复：移回原位置失败（{stuck_detail(error)}），请联系管理员在服务器上检查目录属主与权限。') from None
                    finally:
                        if link and not moved:self.storage.tidy(folder.parent,path)
                    row.update(state='RESTORED',restoredBy=args.get('actor'),restoredAt=time.time())
                    self.s.atomic_json(folder/(row['key']+'.json'),row)
            self.each_output(row,lambda job,key:self.restore({**args,'key':key}))
            return row

    def purge(self,args,automatic=False):
        if not automatic and not args.get('actor',{}).get('isAdmin'):raise ValueError('只有管理员可以立即清空回收站。')
        folder,row=self._load_target(args['key'],'彻底清除')
        with self._locked_record(folder,row['key'],'彻底清除') as row:
            if row['state']=='RESTORED':return row
            if automatic:
                retain=row.get('retainUntil')
                if not isinstance(retain,(int,float)) or isinstance(retain,bool) or time.time()<retain:return row
            row=self._finish_move(folder,row,'彻底清除')
            self.trash_outputs(row)
            fd=self.d.open_directory(folder)
            try:
                name=row['key']+'.data'
                try:info=os.stat(name,dir_fd=fd,follow_symlinks=False)
                except FileNotFoundError:info=None
                if info is not None:
                    if row['kind']=='project':
                        try:head=self.s.read_json(folder/name/'oci.json')
                        except FileNotFoundError:head={}
                        if head.get('container'):
                            owner=Path(row['originalPath']).parent.name
                            if (self.d.root(self.config,'workspacesRoot')/'.oci'/owner).is_dir():
                                engine=module('personal-oci').PersonalOCI(self.config,owner)
                                # Remove the actual private container, not only its workspace files.
                                engine.run('rm','--force',head['container'])
                    # Python 3.10: anchor the symlink-safe traversal at the held data-directory FD.
                    if __import__('stat').S_ISDIR(info.st_mode):
                        try:shutil.rmtree('/proc/self/fd/'+str(fd)+'/'+name)
                        except PermissionError:
                            # Container users (sub-UIDs) own some files; remove them in the rootless namespace.
                            engine=module('personal-oci').PersonalOCI(self.config,self.namespace_owner(row))
                            engine.run('unshare','/usr/bin/rm','-rf','--one-file-system','--',str(folder/name),timeout=3600)
                    else:os.unlink(name,dir_fd=fd)
                os.fsync(fd)
            finally:os.close(fd)
            row.update(state='PURGED',purgedBy=args.get('actor'),purgedAt=time.time())
            self.s.atomic_json(folder/(row['key']+'.json'),row)
            self.each_output(row,lambda job,key:self.purge({**args,'key':key},automatic=automatic))
            return row

    def namespace_owner(self,row):
        # Every owner's engine shares the service account's sub-UID map; reuse an existing one.
        owner=Path(row['originalPath']).parent.name if row['kind']=='project' else row.get('userId')
        oci=self.d.root(self.config,'workspacesRoot')/'.oci'
        try:existing=sorted(p.name for p in oci.iterdir() if not p.name.startswith('.') and not p.is_symlink() and p.is_dir())
        except FileNotFoundError:existing=[]
        if not existing:raise FileNotFoundError('没有可用的容器引擎，请管理员清理此回收站条目。')
        return owner if owner in existing else existing[0]

    def collect(self):
        results=[]
        for row in self.listing()['items']:
            if row.get('state')!='TRASHED':
                results.append({'key':row['key'],'kind':row.get('kind'),'state':row.get('state','STUCK'),'error':row.get('error','无法处理该条回收站记录。')})
                continue
            retain=row.get('retainUntil')
            if not isinstance(retain,(int,float)) or isinstance(retain,bool) or time.time()<retain:continue
            # One entry that cannot be removed is skipped; the next ones and the usage sample continue.
            try:results.append(self.purge({'key':row['key']},automatic=True))
            except Exception as error:results.append({'key':row['key'],'kind':row.get('kind'),'state':'UNKNOWN','error':str(error)[:400]})
        return results
