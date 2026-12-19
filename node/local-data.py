"""Trusted data disks and descriptor-relative file access."""
import contextlib
import fcntl
import functools
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import uuid

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
SYS_DEV_BLOCK = Path('/sys/dev/block')
INBOX_NAME = '数据集入口'
LOCAL_IMPORT_CONFIG = Path('/etc/stargate/local-import.json')
CONSOLE_USERNAME_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')

@functools.lru_cache(maxsize=None)
def module(name):
    spec=importlib.util.spec_from_file_location(name,Path(__file__).with_name(name+'.py'))
    result=importlib.util.module_from_spec(spec);spec.loader.exec_module(result);return result

def data_mount_points(config):
    points=config.get('dataMountPoints')
    if not isinstance(points,list) or not points: raise ValueError('节点数据盘尚未配置，请联系安装者。')
    return [Path(p).resolve(strict=True) for p in points]

def require_data_path(config,path):
    target=Path(path).resolve(strict=True)
    points=[]
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        fields=line.split(' - ',1)[0].split()
        point=Path(re.sub(r'\\([0-7]{3})',lambda m:chr(int(m[1],8)),fields[4]))
        if point==target or point in target.parents: points.append(point)
    if not points: raise ValueError('数据盘暂时不可用，请稍后重试。')
    point=max(points,key=lambda p:len(p.parts))
    if point not in data_mount_points(config) or os.stat(target).st_dev==os.stat('/').st_dev:
        raise ValueError('平台只能访问配置的数据盘，不能访问系统盘。')
    return target

@contextlib.contextmanager
def transfer_root(config,stored):
    """A persisted output ticket may span a move. Pin its location for this chunk."""
    path=Path(stored)
    if path.parent.name=='outputs' and path.parent==root(config,'root')/'outputs':
        storage=module('output-store')
        if not storage.s.JOB_ID.fullmatch(path.name):raise ValueError('任务编号无效。')
        with storage.activity(config):
            yield require_data_path(config,storage.resolve(config,path))
    else:
        yield require_data_path(config,path)

def open_directory(path):
    path=Path(path)
    if not path.is_absolute() or '..' in path.parts: raise ValueError('数据路径必须位于配置的数据盘内。')
    fd=os.open('/',DIR_FLAGS)
    try:
        for part in path.parts[1:]:
            child=os.open(part,DIR_FLAGS,dir_fd=fd);os.close(fd);fd=child
        return fd
    except BaseException: os.close(fd);raise

def name(value):
    if not isinstance(value,str) or not value or value in ('.','..') or value.startswith('.') or len(value.encode())>255 or re.search(r'[/\\\x00-\x1f\x7f]',value):
        raise ValueError('名称不能包含路径分隔符或隐藏目录。')
    return value

def relative(value,empty=False):
    if empty and value in ('','.'):return ''
    if not isinstance(value,str) or not value or len(value.encode())>4096 or any(p in ('','.','..') or p.startswith('.trash') or len(p.encode())>255 for p in value.split('/')) or re.search(r'[\\\x00-\x1f\x7f]',value):
        raise ValueError('请使用目录内的相对路径，不能越出数据目录。')
    return value

class DatasetDirectoryLink(ValueError):
    def __init__(self,path,target):
        super().__init__(f'服务器上 {path} 已改为数据集链接 {target}；请升级 gpuctl，或把该本地目录移出同步。')
        self.dataset_link={'path':path,'target':target}

def dataset_link(target,base):
    # STOR-002c writes an absolute container path, never a host path. Keep
    # its dataset-name and relative-subpath rules without resolving the link.
    if not target.startswith('/datasets/'):return False
    dataset,_,subpath=target[len('/datasets/'):].partition('/')
    try:name(dataset)
    except ValueError:return False
    if '/' in target[len('/datasets/'):] and (not subpath or any(p in ('','.','..') or '\\' in p or '\0' in p for p in subpath.split('/'))):return False
    fd=None
    try:
        fd=open_directory(base);device=os.fstat(fd).st_dev
        for part in target[len('/datasets/'):].split('/'):
            child=os.open(part,DIR_FLAGS,dir_fd=fd)
            os.close(fd);fd=child
            if os.fstat(fd).st_dev!=device:return False
        return True
    except OSError:return False
    finally:
        if fd is not None:os.close(fd)

@contextlib.contextmanager
def parent(root,path,create=False,*,datasets_root=None):
    path=relative(path);fd=open_directory(root);device=os.fstat(fd).st_dev
    try:
        for index,part in enumerate(path.split('/')[:-1]):
            if create:
                try:os.mkdir(part,0o700,dir_fd=fd)
                except FileExistsError:pass
            try:child=os.open(part,DIR_FLAGS,dir_fd=fd)
            except OSError:
                if datasets_root is not None:
                    try:target=os.readlink(part,dir_fd=fd)
                    except OSError:pass
                    else:
                        if dataset_link(target,datasets_root):raise DatasetDirectoryLink('/'.join(path.split('/')[:index+1]),target) from None
                raise
            if os.fstat(child).st_dev!=device:os.close(child);raise ValueError('路径不能跨出此数据盘。')
            os.close(fd);fd=child
        yield fd,path.rsplit('/',1)[-1]
    finally:os.close(fd)

def root(config,field):
    return require_data_path(config,config[field])

def local_import_console_config():
    try:data=json.loads(LOCAL_IMPORT_CONFIG.read_text())
    except (OSError,ValueError):return None
    if not isinstance(data,dict):return None
    console_user=data.get('consoleUser');account=data.get('account')
    if (not isinstance(console_user,str) or not CONSOLE_USERNAME_RE.fullmatch(console_user)
            or not isinstance(account,str) or not CONSOLE_USERNAME_RE.fullmatch(account)
            or console_user==account):
        return None
    console_uid=data.get('consoleUid');account_uid=data.get('accountUid')
    if type(console_uid) is int and type(account_uid) is int and console_uid==account_uid:return None
    return data

def inbox_configured_path(config):
    configured=config.get('datasetInboxRoot')
    if configured is not None:
        if not isinstance(configured,str) or not configured:return None
        return Path(configured)
    datasets=config.get('datasetsRoot')
    if not isinstance(datasets,str) or not datasets:return None
    return Path(datasets).parent/INBOX_NAME

def inbox_info(config):
    datasets_root=root(config,'datasetsRoot')
    raw=inbox_configured_path(config)
    if raw is None or not raw.is_absolute() or '..' in raw.parts:
        return {'available':False,'path':None,'resolved':None,'reason':'数据集入口路径配置无效，请管理员在数据盘上配置绝对路径。'}
    try:
        linfo=os.lstat(raw)
    except FileNotFoundError:
        ancestor=raw.parent
        while ancestor!=ancestor.parent and not os.path.lexists(ancestor):
            ancestor=ancestor.parent
        try:
            resolved_ancestor=require_data_path(config,ancestor)
        except ValueError:
            return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口不能位于系统盘或未配置的数据盘，必须与数据集库在同一块数据盘上；本节点暂不提供入口。'}
        if os.stat(resolved_ancestor).st_dev!=os.stat(datasets_root).st_dev:
            return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口与数据集库不在同一块数据盘上，无法同盘直接移动；本节点暂不提供入口。'}
        return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口目录尚未创建，请重新安装节点或联系管理员。'}
    except OSError:
        return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口目录暂时无法访问，请稍后重试或联系管理员。'}
    if stat.S_ISLNK(linfo.st_mode):
        return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口不能是软链接，必须是数据集库所在数据盘上的真实目录。'}
    if not stat.S_ISDIR(linfo.st_mode):
        return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口路径不是目录，请联系管理员检查节点配置。'}
    try:
        resolved=require_data_path(config,raw)
    except ValueError:
        return {'available':False,'path':str(raw),'resolved':None,'reason':'数据集入口不能位于系统盘或未配置的数据盘，必须与数据集库在同一块数据盘上；本节点暂不提供入口。'}
    if os.stat(resolved).st_dev!=os.stat(datasets_root).st_dev:
        return {'available':False,'path':str(resolved),'resolved':None,'reason':'数据集入口与数据集库不在同一块数据盘上，无法同盘直接移动；本节点暂不提供入口。'}
    if resolved==datasets_root or datasets_root in resolved.parents or resolved in datasets_root.parents:
        return {'available':False,'path':str(resolved),'resolved':None,'reason':'数据集入口不能与数据集库重叠，请配置为数据集库同盘的独立目录。'}
    console=local_import_console_config()
    if console is not None and console.get('inboxAvailable') is False:
        configured_inbox=console.get('inboxPath')
        if configured_inbox is None or Path(configured_inbox)==resolved:
            reason=console.get('inboxUnavailableReason') or f'数据集入口暂未对桌面用户 {console["consoleUser"]} 开放访问权限，请重新安装节点或联系管理员。'
            return {'available':False,'path':str(resolved),'resolved':None,'reason':reason}
    return {'available':True,'path':str(resolved),'resolved':resolved,'reason':None}

def inbox_root(config):
    info=inbox_info(config)
    if not info['available']:raise ValueError(info['reason'])
    return info['resolved']

def tag_inbox(config):
    info=inbox_info(config)
    if not info['available']:return None
    q=module('quota-ids')
    return q.assign(config,q.INBOX,info['resolved'])

def dataset_root(config,dataset,create=False):
    base=root(config,'datasetsRoot');dataset=name(dataset)
    fd=open_directory(base)
    try:
        if create:
            try:os.stat(dataset,dir_fd=fd,follow_symlinks=False);exists=True
            except FileNotFoundError:exists=False
            if not exists:
                s=module('project-store');folder=s.private_dir(root(config,'root')/'quota',create=True)
                lock=os.open(folder/'datasets.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
                try:
                    s.wait_project_lock(lock,fcntl.LOCK_EX,'数据集正在创建，请稍后重试')
                    try:os.stat(dataset,dir_fd=fd,follow_symlinks=False);exists=True
                    except FileNotFoundError:exists=False
                    if not exists:
                        temporary='.dataset-'+uuid.uuid4().hex
                        os.mkdir(temporary,0o700,dir_fd=fd)
                        try:
                            q=module('quota-ids');q.assign(config,q.dataset_key(dataset),base/temporary)
                            os.rename(temporary,dataset,src_dir_fd=fd,dst_dir_fd=fd)
                        finally:
                            try:os.rmdir(temporary,dir_fd=fd)
                            except FileNotFoundError:pass
                finally:os.close(lock)
        child=os.open(dataset,DIR_FLAGS,dir_fd=fd)
        try:
            if os.fstat(child).st_dev!=os.fstat(fd).st_dev:raise ValueError('数据集不能跨出配置的数据盘。')
        finally:os.close(child)
    finally:os.close(fd)
    return base/dataset

def size(path,*,partial=False):
    total=0;complete=True;readable=False;fd=None
    try:
        fd=open_directory(path)
        device=os.fstat(fd).st_dev
        with os.scandir(fd) as entries:
            readable=True
            for entry in entries:
                try:
                    info=entry.stat(follow_symlinks=False)
                    if info.st_dev!=device:continue
                    if stat.S_ISREG(info.st_mode):total+=info.st_size
                    elif stat.S_ISDIR(info.st_mode):
                        child=size(Path(path)/entry.name,partial=partial)
                        if partial:total+=child['size'] or 0;complete=complete and child['complete']
                        else:total+=child
                except OSError:
                    if not partial:raise
                    complete=False
    except OSError:
        if not partial:raise
        complete=False
    finally:
        if fd is not None:os.close(fd)
    return {'size':total if readable else None,'complete':complete} if partial else total

def disk_media(path):
    try:
        device=os.stat(path).st_dev
        pending=[SYS_DEV_BLOCK/f'{os.major(device)}:{os.minor(device)}'];seen=set();rotations=set()
        while pending:
            disk=pending.pop().resolve(strict=True)
            if (disk/'partition').exists():disk=disk.parent
            if disk in seen:continue
            seen.add(disk)
            slaves=list((disk/'slaves').iterdir())
            if slaves:pending.extend(slaves)
            else:rotations.add((disk/'queue/rotational').read_text().strip())
        return {'0':'ssd','1':'hdd'}.get(next(iter(rotations))) if len(rotations)==1 else 'mixed' if rotations=={'0','1'} else None
    except (OSError,RuntimeError,ValueError):return None

def disk_usage(path):
    row={'fs':None,'totalBytes':None,'usedBytes':None,'availableBytes':None,'media':disk_media(path)}
    try:
        v=os.statvfs(path)
        row.update(fs=str(v.f_fsid),totalBytes=v.f_blocks*v.f_frsize,usedBytes=(v.f_blocks-v.f_bfree)*v.f_frsize,availableBytes=v.f_bavail*v.f_frsize)
    except OSError:pass
    return row

def disk_samples(config):
    result=[];mounts=data_mount_points(config);roles={mount:[] for mount in mounts}
    for role,field in (('workspace','workspacesRoot'),('datasets','datasetsRoot')):
        if not config.get(field):continue
        root=Path(config[field]).resolve()
        mount=max((point for point in mounts if root==point or point in root.parents),key=lambda point:len(point.parts),default=None)
        if mount is not None:roles[mount].append(role)
    for mount in mounts:
        row={'mountPoint':str(mount),'totalBytes':None,'usedBytes':None,'availableBytes':None,'media':None,'roles':roles[mount]}
        try:
            row.update(disk_usage(require_data_path(config,mount)))
        except (OSError,ValueError):pass
        result.append(row)
    return result
