"""Low-priority, opt-in, one job per storage collection. No content expiry."""
import contextlib
import ctypes
import fcntl
import importlib.util
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import time

spec=importlib.util.spec_from_file_location('output_store',Path(__file__).with_name('output-store.py'))
store=importlib.util.module_from_spec(spec);spec.loader.exec_module(store)
s,d=store.s,store.d
WEEK=7*86400
RATE=32*1024**2
DONE=('SUCCEEDED','CANCELED','FAILED','LOST')


def records(folder):
    # Path.glob silently treats a permission error like an empty directory.
    try:
        with s.directory(folder) as fd:names=os.listdir(fd)
    except FileNotFoundError:return ()
    return (folder/name for name in names if name.endswith('.json') and s.JOB_ID.fullmatch(name[:-5]))


def schedule(config):
    # Old containers also expose every job directory. Wait for the whole node
    # to be quiet, even when the consumer didn't mention a path in its argv.
    root=d.root(config,'root')
    for path in records(root/'terminals'):
        if any(path.with_suffix(ext).exists() for ext in ('.exit.json','.void.json')):continue
        try:session=s.read_json(path.with_suffix('.session.json'))
        except FileNotFoundError:session={}
        if session.get('state') not in ('CLOSED','EXITED','FAILED'):return {}
    with contextlib.closing(sqlite3.connect(Path(config['database']).as_uri()+'?mode=ro',uri=True)) as db:
        rows=db.execute('SELECT submit_key,state,finished_at FROM jobs').fetchall()
    if any(state not in DONE for _,state,_ in rows):return {}
    return {jid:finished for jid,state,finished in rows if state!='LOST' and finished}


def copy_metadata(source,destination):
    if hasattr(os,'chflags'):
        # Darwin's chflags takes paths only. Keep the descriptor pinned.
        info=os.fstat(source)
        os.fchmod(destination,stat.S_IMODE(info.st_mode))
        os.utime(destination,ns=(info.st_atime_ns,info.st_mtime_ns))
    else:shutil.copystat(source,destination)


def walk(fd,dest=None,check=lambda:None):
    """Copy only reproducible files. Never follow user links or special inodes."""
    total=0;device=os.fstat(fd).st_dev
    with os.scandir(fd) as entries:
        for entry in entries:
            check()
            info=entry.stat(follow_symlinks=False)
            if info.st_dev!=device or info.st_uid!=os.geteuid() or info.st_gid!=os.getegid():
                raise ValueError('包含跨盘或其他用户的文件，保留原目录。')
            name=entry.name
            if stat.S_ISDIR(info.st_mode):
                child=os.open(name,d.DIR_FLAGS,dir_fd=fd)
                try:
                    if dest is None:total+=walk(child,check=check)
                    else:
                        os.mkdir(name,0o700,dir_fd=dest)
                        out=os.open(name,d.DIR_FLAGS,dir_fd=dest)
                        try:
                            total+=walk(child,out,check)
                            copy_metadata(child,out);os.fsync(out)
                        finally:os.close(out)
                finally:os.close(child)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink==1:
                total+=info.st_size
                if dest is None:continue
                src=os.open(name,s.FILE_FLAGS,dir_fd=fd)
                with os.fdopen(src,'rb') as original:
                    out=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=dest)
                    with os.fdopen(out,'wb') as result:
                        while True:
                            check()
                            block=original.read(1024**2)
                            if not block:break
                            result.write(block)
                            time.sleep(len(block)/RATE)
                        result.flush()
                        if result.tell()!=info.st_size:raise ValueError('复制大小变化，保留原目录。')
                        copy_metadata(src,out);os.fsync(out)
            else:raise ValueError('包含链接或特殊文件，保留原目录。')
    return total


def exchange(entry,alias):
    # The old tree moves into private staging in the SAME operation that
    # publishes its replacement. An interruption leaves a readable job.
    libc=ctypes.CDLL(None,use_errno=True)
    if hasattr(libc,'renameat2'):
        result=libc.renameat2(-100,os.fsencode(entry),-100,os.fsencode(alias),2)
    else:result=libc.renamex_np(os.fsencode(entry),os.fsencode(alias),2)
    if result:raise OSError(ctypes.get_errno(),'无法切换输出位置，原文件保留。')


def sync(path):
    with s.directory(path) as fd:os.fsync(fd)


def check_remaining(saved,current,*,partial=False):
    """A crash may have stopped either a staged copy or removal of the old tree."""
    source_device=os.fstat(saved).st_dev
    target_device=os.fstat(current).st_dev
    with os.scandir(saved) as entries:
        for entry in entries:
            info=entry.stat(follow_symlinks=False)
            if info.st_dev!=source_device:raise ValueError('暂存内容跨盘，请检查挂载后再清理。')
            if stat.S_ISDIR(info.st_mode):
                src=os.open(entry.name,d.DIR_FLAGS,dir_fd=saved)
                try:
                    dst=os.open(entry.name,d.DIR_FLAGS,dir_fd=current)
                    try:
                        if os.fstat(dst).st_dev!=target_device:raise ValueError('输出目录跨盘，请检查挂载。')
                        check_remaining(src,dst,partial=partial)
                    finally:os.close(dst)
                finally:os.close(src)
            else:
                fd=os.open(entry.name,s.FILE_FLAGS,dir_fd=current)
                try:other=os.fstat(fd)
                finally:os.close(fd)
                if (other.st_dev!=target_device or not stat.S_ISREG(info.st_mode) or not stat.S_ISREG(other.st_mode)
                        or (info.st_size>other.st_size if partial else info.st_size!=other.st_size)):
                    raise ValueError('输出文件缺失或大小变化，请核对两份文件。')


def migrate(config,base,entry,key,size,stamp):
    root=entry.parent.parent
    staging=s.private_dir(base/'.incoming',create=True,same_disk_as=base)
    switches=s.private_dir(root/'.output-switch',create=True,same_disk_as=root)
    history=store.content(config,True)
    pending=staging/entry.name
    alias=switches/entry.name
    if os.path.lexists(alias):raise ValueError('上次切换尚未整理。')
    def check():
        if (root/'.output-use').stat().st_mtime_ns!=stamp:raise BlockingIOError('有新的输出访问。')
    # Reclaim an interrupted copy before reserving space for its replacement.
    if pending.exists():
        s.private_dir(pending,same_disk_as=staging)
        with s.directory(pending) as saved,s.directory(entry) as current:
            check_remaining(saved,current,partial=True)
        check()
        shutil.rmtree(pending)
    s.require_workspace_space(base,needed=max(1,size))
    pending.mkdir(mode=0o700)
    s.private_dir(pending,same_disk_as=staging)
    try:
        owner,project,jid=key.parts
        q=s.quota()
        if q.assign(config,q.outputs_key(owner,project),pending) is None:
            raise ValueError('归档盘无法标记项目用量，保留原目录。')
        with s.directory(entry) as src,s.directory(pending) as dst:
            if walk(src,dst,check)!=size:raise ValueError('输出大小变化，保留原目录。')
            os.fsync(dst)
        check()
        if not schedule(config).get(jid):raise BlockingIOError('任务状态变化。')
        with store.activity(config,commit=True) as current:
            if current!=stamp:raise BlockingIOError('有新的输出访问。')
            s.require_workspace_space(base,needed=1)
            with d.parent(history,str(key),create=True) as (parent,name):
                try:os.stat(name,dir_fd=parent,follow_symlinks=False)
                except FileNotFoundError:pass
                else:raise ValueError('目标已存在，保留两边内容。')
                alias.symlink_to(store.MOUNT/key)
                try:
                    os.rename(pending,name,dst_dir_fd=parent)
                    try:
                        os.fsync(parent)
                        exchange(entry,alias)
                    except BaseException:
                        if alias.is_symlink():os.rename(name,pending,src_dir_fd=parent)
                        raise
                    sync(entry.parent);sync(switches)
                finally:
                    if alias.is_symlink() and pending.exists():alias.unlink()
        # This private duplicate cannot be opened by any job after the switch.
        shutil.rmtree(alias)
    finally:
        if pending.exists():shutil.rmtree(pending)


def recover(config,root,base,stamp):
    """Reconcile interrupted switches from the private staging names alone.

    The only directory that can appear inside .output-switch is the old
    source of a completed exchange. Never guess which of two public copies
    is newer. Report those for inspection instead of overwriting either.
    """
    notices=[]
    switches=root/'.output-switch'
    if switches.exists():
        for alias in s.private_dir(switches,same_disk_as=root).iterdir():
            if not s.JOB_ID.fullmatch(alias.name):continue
            entry=root/'outputs'/alias.name
            try:
                if alias.is_symlink():
                    job=s.read_json(root/'jobs'/(entry.name+'.json'))
                    key=store.relative(job.get('ownerId') or job['userId'],job['project'],entry.name)
                    if os.readlink(alias)!=str(store.MOUNT/key):raise ValueError('任务输出链接有变更。')
                    s.private_dir(entry,same_disk_as=root)
                    try:
                        history=s.private_dir(base/'projects',same_disk_as=base)
                        with d.parent(history,str(key)) as (parent,name):
                            os.stat(name,dir_fd=parent,follow_symlinks=False)
                    except FileNotFoundError:alias.unlink()
                    else:raise ValueError('发现未完成切换的输出，请核对两份文件。')
                else:
                    if not entry.is_symlink():raise ValueError('原输出位置有变更。')
                    s.private_dir(alias,same_disk_as=switches)
                    path=store.resolve(config,entry)
                    with s.directory(alias) as saved,s.directory(path) as current:
                        check_remaining(saved,current)
                    with store.activity(config,commit=True) as latest:
                        if latest!=stamp:raise BlockingIOError('有新的输出访问。')
                        sync(entry.parent);sync(switches)
                    shutil.rmtree(alias)
            except (OSError,ValueError,KeyError,TypeError,AttributeError,RecursionError) as error:
                notices.append({'kind':'outputArchive','jobId':alias.name,'state':'CHECK','error':str(error)[:200]})
    return notices


def collect(config):
    if config.get('archiveOutputs') is not True:return []
    root=d.root(config,'root')
    if not (root/'outputs').exists() and not (root/'.output-switch').exists():return []
    base=store.archive(config,True)
    if base is None:return []
    with s.directory(base) as lock:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            with store.activity(config,commit=True) as stamp:pass
            try:rows=recover(config,root,base,stamp)
            except (OSError,ValueError) as error:
                rows=[{'kind':'outputArchive','state':'CHECK','error':str(error)[:200]}]
            else:rows.extend(sweep(config,root,base,stamp,{row['jobId'] for row in rows}))
            s.atomic_json(base/'last-run.json',{'checkedAt':time.time(),'items':rows})
            return rows
        except BlockingIOError:return [{'kind':'outputArchive','state':'BUSY'}]


def sweep(config,root,base,stamp,blocked):
    try:
        jobs=schedule(config)
        trash=records(root/'.trash')
    except (OSError,ValueError,AttributeError,RecursionError,sqlite3.Error):
        return [{'kind':'outputArchive','state':'CHECK','error':'无法读取任务、终端或回收站状态，请检查后再迁移。'}]
    if not jobs:return []
    # A deleted subtree must still restore to the correct disk.
    results=[]
    for record in trash:
        try:
            row=s.read_json(record)
            if row.get('state') in ('RESTORED','PURGED'):continue
            if row['kind']=='output':
                if not s.JOB_ID.fullmatch(row['jobId']):raise ValueError
                blocked.add(row['jobId'])
        except (OSError,ValueError,KeyError,TypeError,AttributeError,RecursionError):
            # A deletion key alone cannot identify which job still needs the working disk.
            results.append({'kind':'outputArchive','state':'CHECK','error':f'回收站记录 {record.stem} 无法识别，请核对后再迁移。'})
    if results:return results
    disk=shutil.disk_usage(root)
    pressure=disk.used>=.8*disk.total
    now=time.time()
    candidates=[]
    for jid,finished in sorted(jobs.items(),key=lambda item:item[1]):
        if not s.JOB_ID.fullmatch(jid) or jid in blocked or finished>now:continue
        if not pressure and now-finished<WEEK:continue
        entry=root/'outputs'/jid
        try:
            if entry.is_symlink() or not entry.exists():continue
            job=s.read_json(root/'jobs'/(jid+'.json'))
            key=store.relative(job.get('ownerId') or job.get('userId'),job.get('project'),jid)
            if (root/'.output-use').stat().st_mtime_ns!=stamp:raise BlockingIOError('出现新的输出访问。')
            # Only measure all trees when under pressure. Otherwise the first
            # successful copy finishes this pass without touching newer trees.
            size=None
            if pressure:
                with s.directory(s.private_dir(entry,same_disk_as=root)) as fd:size=walk(fd)
            candidates.append((-size if pressure else finished,jid,key,size))
        except BlockingIOError:raise
        except (OSError,ValueError,AttributeError,RecursionError):
            results.append({'jobId':jid,'kind':'outputArchive','state':'SKIPPED'})
    for _,jid,key,size in sorted(candidates):
        row={'jobId':jid,'kind':'outputArchive','ownerId':key.parts[0],'project':key.parts[1]}
        try:
            entry=root/'outputs'/jid
            if size is None:
                try:
                    with s.directory(s.private_dir(entry,same_disk_as=root)) as fd:size=walk(fd)
                except (OSError,ValueError):
                    results.append({**row,'state':'SKIPPED'});continue
            if not size:continue
            row['bytes']=size
            migrate(config,base,entry,key,size,stamp)
        except BlockingIOError:raise
        except (OSError,ValueError) as error:
            # An error syncing or removing the old tree can follow a successful exchange.
            try:switched=entry.is_symlink()
            except OSError:switched=True
            results.append({**row,'state':'CHECK' if switched else 'DEFERRED','error':str(error)[:200]})
            if switched:break
        else:
            results.append({**row,'state':'ARCHIVED'})
            break
    return results
