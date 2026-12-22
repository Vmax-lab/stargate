"""One logical output per job. Only the container resolves /job-archive links."""
import contextlib
import fcntl
import importlib.util
import os
from pathlib import Path
import threading


def module(name):
    spec=importlib.util.spec_from_file_location(name,Path(__file__).with_name(name+'.py'))
    value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value


s=module('project-store')
d=s.data()
MOUNT=Path('/job-archive')


def separate(root,datasets):
    return root.stat().st_dev!=datasets.stat().st_dev


def archive(config,create=False):
    """Never create a missing mount, or put results in the dataset namespace."""
    if not config.get('datasetsRoot'):
        if create:raise ValueError('未配置归档盘，请检查数据盘设置。')
        return None
    root=d.root(config,'root')
    datasets=d.root(config,'datasetsRoot')
    if not separate(root,datasets):return None
    if datasets in d.data_mount_points(config):
        if create:raise ValueError('归档盘没有可用的同级目录，请检查数据集目录设置。')
        return None
    base=datasets.with_name(datasets.name+'-outputs')
    try:base.lstat()
    except FileNotFoundError:
        if not create:return None
    else:create=False
    parent=d.require_data_path(config,base.parent)
    if parent!=base.parent or parent.stat().st_dev!=datasets.stat().st_dev:
        raise ValueError('归档目录必须在数据集所在的数据盘上。')
    if base in (d.root(config,'workspacesRoot'),d.inbox_configured_path(config)):
        raise ValueError('归档目录必须与项目和数据集入口分开。')
    return s.private_dir(base,create=create,same_disk_as=datasets)


def content(config,create=False):
    base=archive(config,create)
    if base is None:return None
    try:return s.private_dir(base/'projects',create=create,same_disk_as=base)
    except FileNotFoundError:
        if create:raise
        return None


def relative(owner,project,jid):
    if not s.JOB_ID.fullmatch(jid):raise ValueError('任务编号无效。')
    return Path(d.name(owner),d.name(project),jid)


def target(config,owner,project,jid,create=False):
    base=content(config,create)
    if base is None:return None
    key=relative(owner,project,jid)
    existing=False
    with d.parent(base,str(key),create=create) as (fd,name):
        if create:
            try:os.mkdir(name,0o700,dir_fd=fd)
            except FileExistsError:existing=True
            os.fsync(fd)
    path=s.private_dir(base/key,same_disk_as=base)
    if existing:
        # A stop before publishing the link can leave only an empty directory.
        with s.directory(path) as fd,os.scandir(fd) as entries:
            if next(entries,None) is not None:
                raise ValueError('归档目录已有内容，请按原任务编号核对，原文件已保留。')
    return path


def resolve(config,entry):
    """Never follow, parse or use a user-supplied link as a host pathname."""
    root=d.root(config,'root')
    if not entry.is_symlink():return s.private_dir(entry,same_disk_as=root)
    job=s.read_json(root/'jobs'/(entry.name+'.json'))
    owner=job.get('ownerId') or job['userId']
    key=relative(owner,job['project'],entry.name)
    if os.readlink(entry)!=str(MOUNT/key):raise ValueError('任务输出链接无效。')
    path=target(config,owner,job['project'],entry.name)
    if path is None:raise ValueError('归档盘不可用，请检查数据盘挂载。')
    return path


def direct(config,entry,owner,project):
    """Explicit archive placement. A single-device node keeps the usual layout."""
    try:
        if os.path.lexists(entry):
            if archive(config,create=True) is None:return None
            raise ValueError('工作盘已有该任务输出，请按原任务编号核对存放位置。')
        path=target(config,owner,project,entry.name,True)
        if path is None:return None
        s.require_workspace_space(path,needed=1)
        s.quota().assign(config,s.quota().outputs_key(owner,project),path)
        # Never remove the directory on an uncertain publication. A retry may
        # already have published the link, or another writer may have used it.
        entry.symlink_to(MOUNT/relative(owner,project,entry.name))
        with s.directory(entry.parent) as fd:os.fsync(fd)
    except s.ProjectError as error:
        if error.code=='insufficient_space':
            raise ValueError('归档盘需要保留 64 GiB 可用空间，请先清理空间。') from None
        if error.code!='unsafe_path':raise
        raise ValueError('归档目录不可用，请检查数据盘挂载、目录属主和权限。') from None
    except OSError:
        raise ValueError('归档盘暂时无法写入，请检查挂载及权限后按原任务编号重试。') from None
    return path


_IO_HELD=threading.local()


@contextlib.contextmanager
def io_lock(config,*,exclusive=False):
    """Short lock for output setup, file chunks, trash ops and switch/GC."""
    root=d.root(config,'root')
    key=str(root)
    held=getattr(_IO_HELD,'locks',None)
    if held is None:held=_IO_HELD.locks={}
    current=held.get(key)
    if current is not None:
        mode,depth=current
        if exclusive and mode!='ex':raise BlockingIOError('当前线程已持有共享输出锁。')
        held[key]=(mode,depth+1)
        try:yield
        finally:
            if held[key][1]==1:del held[key]
            else:held[key]=(mode,held[key][1]-1)
        return
    fd=os.open(root/'.output-io',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB if exclusive else fcntl.LOCK_SH)
        held[key]=('ex' if exclusive else 'sh',1)
        try:yield
        finally:held.pop(key,None)
    finally:os.close(fd)


@contextlib.contextmanager
def activity(config,*,commit=False):
    """Legacy whole-run lock kept for older runners; archiver no longer waits on it."""
    root=d.root(config,'root')
    fd=os.open(root/'.output-use',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
    try:
        if commit:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        else:
            fcntl.flock(fd,fcntl.LOCK_SH)
            os.utime(fd,None)
        yield os.fstat(fd).st_mtime_ns
    finally:os.close(fd)


def tidy(base,path):
    """Prune only empty grouping folders. Restore recreates both by descriptor."""
    for folder in (path.parent,path.parent.parent):
        with contextlib.suppress(OSError,ValueError):
            with d.parent(base,str(folder.relative_to(base))) as (fd,name):
                os.rmdir(name,dir_fd=fd)


def link_for_row(config,row):
    """A whole archived output is restored with the same container alias."""
    if row['kind']!='output' or row.get('path') or not row.get('jobId'):return None
    path=Path(row['originalPath'])
    if path.name!=row['jobId']:return None
    base=archive(config)
    if base is None or path.parent.parent.parent!=base/'projects':return None
    key=relative(path.parent.parent.name,path.parent.name,path.name)
    entry=d.root(config,'root')/'outputs'/path.name
    return entry,MOUNT/key
