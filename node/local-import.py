"""Local dataset imports from the same-disk inbox folder and read-only USB drives."""
import contextlib
import errno
import fcntl
import functools
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import time
import uuid

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
RECENT_COPY_SECONDS = 120
COPY_BLOCK = 1024 * 1024
CHECKPOINT_BYTES = 16 * 1024 * 1024
SCAN_TIME_BUDGET = 10.0
HELPER = ('/usr/bin/sudo', '-n', '/usr/local/sbin/stargate-local-import')
ADOPT_TIMEOUT_SECONDS = 300
USB_ACCESS_TIMEOUT_SECONDS = 15


@functools.lru_cache(maxsize=None)
def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def run_local_import_helper(arguments, *, timeout):
    return subprocess.run([*HELPER, *arguments], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=timeout)


def parse_helper_json(stdout):
    lines = [line.strip() for line in (stdout or '').splitlines() if line.strip()]
    if not lines:
        return None
    try:
        value = json.loads(lines[-1])
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def adopt_inbox_folder(folder_name):
    console = module('local-data').local_import_console_config()
    if console is None:
        return None
    try:
        result = run_local_import_helper(['adopt', folder_name], timeout=ADOPT_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        raise ValueError('整理入口文件属主超时，请稍后重试或联系管理员。') from None
    except OSError:
        raise ValueError('找不到本机导入小助手，请管理员重新安装节点。') from None
    payload = parse_helper_json(result.stdout)
    if result.returncode:
        if payload and (payload.get('hardlinkedCount') or payload.get('otherOwnerCount')):
            reasons = []
            if payload.get('hardlinkedCount'):
                hpaths = [str(p) for p in (payload.get('hardlinkedPaths') or [])][:5]
                hcount = payload.get('hardlinkedCount')
                hsample = '、'.join(hpaths)
                hextra = f' 等共 {hcount} 项' if isinstance(hcount, int) and hcount > len(hpaths) else ''
                hdetail = f'（例如：{hsample}{hextra}）' if hsample else ''
                reasons.append(f'入口里有硬链接文件，已拒绝修改{hdetail}')
            if payload.get('otherOwnerCount'):
                paths = [str(p) for p in (payload.get('otherOwnerPaths') or [])][:5]
                count = payload.get('otherOwnerCount')
                sample = '、'.join(paths)
                extra = f' 等共 {count} 项' if isinstance(count, int) and count > len(paths) else ''
                detail = f'（例如：{sample}{extra}）' if sample else ''
                reasons.append(f'入口文件夹 {folder_name} 中包含不属于桌面用户 {console["consoleUser"]} 的文件，未导入{detail}')
            raise ValueError('；'.join(reasons) + '；请处理后再试。')
        if payload and payload.get('error'):
            raise ValueError(str(payload['error']))
        raise ValueError('本机导入小助手没有权限或没有装好，请管理员重新安装节点。')
    return payload


def ensure_console_usb_access():
    console = module('local-data').local_import_console_config()
    if console is None:
        return
    with contextlib.suppress(Exception):
        run_local_import_helper(['usb-access'], timeout=USB_ACCESS_TIMEOUT_SECONDS)


def usb_mount_roots():
    user = pwd.getpwuid(os.getuid()).pw_name
    roots = [('media', Path('/media') / user), ('run', Path('/run/media') / user)]
    console = module('local-data').local_import_console_config()
    if console is not None:
        cuser = console['consoleUser']
        if cuser != user:
            roots.extend([(f'media@{cuser}', Path('/media') / cuser),
                          (f'run@{cuser}', Path('/run/media') / cuser)])
    return roots


def mountinfo_points():
    points = set()
    try:
        text = Path('/proc/self/mountinfo').read_text()
    except OSError:
        return points
    for line in text.splitlines():
        fields = line.split(' - ', 1)[0].split()
        if len(fields) < 5:
            continue
        raw = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), fields[4])
        points.add(Path(raw))
    return points


def is_valid_usb_mount(path, root_dev, mounts):
    try:
        info = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        return False
    if info.st_dev == root_dev:
        return False
    try:
        resolved = Path(path).resolve(strict=True)
    except OSError:
        return False
    return resolved in mounts


def list_usb_mounts():
    ensure_console_usb_access()
    root_dev = os.stat('/').st_dev
    mounts = mountinfo_points()
    drives = []
    for prefix, parent in usb_mount_roots():
        try:
            pinfo = os.lstat(parent)
        except OSError:
            continue
        if stat.S_ISLNK(pinfo.st_mode) or not stat.S_ISDIR(pinfo.st_mode):
            continue
        try:
            children = sorted(parent.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in children:
            if entry.name.startswith('.'):
                continue
            if not is_valid_usb_mount(entry, root_dev, mounts):
                continue
            row = {'mountId': f'{prefix}:{entry.name}', 'name': entry.name,
                   'totalBytes': None, 'usedBytes': None, 'availableBytes': None, 'modifiedAt': None}
            try:
                row['modifiedAt'] = os.lstat(entry).st_mtime
                v = os.statvfs(entry)
                row.update(totalBytes=v.f_blocks * v.f_frsize,
                           usedBytes=(v.f_blocks - v.f_bfree) * v.f_frsize,
                           availableBytes=v.f_bavail * v.f_frsize)
            except OSError:
                pass
            drives.append(row)
    return drives


def resolve_usb_mount(mount_id):
    d = module('local-data')
    if not isinstance(mount_id, str) or ':' not in mount_id:
        raise ValueError('U 盘标识无效，请刷新来源列表后重试。')
    prefix, _, name = mount_id.partition(':')
    roots = dict(usb_mount_roots())
    if prefix not in roots:
        raise ValueError('U 盘标识无效，请刷新来源列表后重试。')
    d.name(name)
    parent = roots[prefix]
    try:
        pinfo = os.lstat(parent)
    except OSError:
        pinfo = None
    if pinfo is None or stat.S_ISLNK(pinfo.st_mode) or not stat.S_ISDIR(pinfo.st_mode):
        if '@' in prefix:
            ensure_console_usb_access()
            try:
                pinfo = os.lstat(parent)
            except OSError:
                pinfo = None
        if pinfo is None or stat.S_ISLNK(pinfo.st_mode) or not stat.S_ISDIR(pinfo.st_mode):
            raise ValueError('找不到该 U 盘或已拔出，请刷新来源列表后重试。')
    candidate = parent / name
    if not is_valid_usb_mount(candidate, os.stat('/').st_dev, mountinfo_points()):
        if '@' in prefix:
            ensure_console_usb_access()
        if not is_valid_usb_mount(candidate, os.stat('/').st_dev, mountinfo_points()):
            raise ValueError('找不到该 U 盘或已拔出，请刷新来源列表后重试。')
    return candidate, name


def open_subpath_readonly(root_path, rel_path=''):
    """Open root_path/rel_path without following symlinks or crossing devices."""
    d = module('local-data')
    rel = d.relative(rel_path or '', empty=True)
    fd = d.open_directory(root_path)
    device = os.fstat(fd).st_dev
    try:
        for part in rel.split('/') if rel else []:
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            if os.fstat(child).st_dev != device:
                os.close(child)
                raise ValueError('路径不能跨出当前设备。')
            os.close(fd)
            fd = child
        return fd, device, rel
    except BaseException:
        os.close(fd)
        raise


def browse_usb(mount_id, rel_path=''):
    mount_path, mount_name = resolve_usb_mount(mount_id)
    fd, device, rel = open_subpath_readonly(mount_path, rel_path)
    try:
        entries = []
        for entry in os.scandir(fd):
            if entry.name.startswith('.'):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if info.st_dev != device or stat.S_ISLNK(info.st_mode):
                continue
            if stat.S_ISDIR(info.st_mode):
                kind, size = 'directory', None
            elif stat.S_ISREG(info.st_mode):
                kind, size = 'file', info.st_size
            else:
                continue
            entries.append({'name': entry.name, 'path': (rel + '/' if rel else '') + entry.name,
                            'type': kind, 'size': size, 'modifiedAt': info.st_mtime})
        entries.sort(key=lambda row: (0 if row['type'] == 'directory' else 1, row['name']))
        return {'mountId': mount_id, 'name': mount_name, 'path': rel, 'entries': entries}
    finally:
        os.close(fd)


def scan_folder(root_path, *, now=None, deadline=None):
    """Measure logical size and latest mtime of a directory without following links."""
    d = module('local-data')
    now = time.time() if now is None else now
    total = 0
    complete = True
    latest = None

    def walk(fd, device):
        nonlocal total, complete, latest
        info = os.fstat(fd)
        if latest is None or info.st_mtime > latest:
            latest = info.st_mtime
        if deadline is not None and time.monotonic() > deadline:
            complete = False
            return
        try:
            with os.scandir(fd) as entries:
                for entry in entries:
                    if deadline is not None and time.monotonic() > deadline:
                        complete = False
                        return
                    try:
                        child_info = entry.stat(follow_symlinks=False)
                    except OSError:
                        complete = False
                        continue
                    if child_info.st_dev != device or stat.S_ISLNK(child_info.st_mode):
                        continue
                    if child_info.st_mtime > latest:
                        latest = child_info.st_mtime
                    if stat.S_ISREG(child_info.st_mode):
                        total += child_info.st_size
                    elif stat.S_ISDIR(child_info.st_mode):
                        try:
                            child_fd = os.open(entry.name, DIR_FLAGS, dir_fd=fd)
                        except OSError:
                            complete = False
                            continue
                        try:
                            if os.fstat(child_fd).st_dev == device:
                                walk(child_fd, device)
                        finally:
                            os.close(child_fd)
        except OSError:
            complete = False

    fd = d.open_directory(root_path)
    try:
        walk(fd, os.fstat(fd).st_dev)
    finally:
        os.close(fd)
    return {'size': total, 'complete': complete, 'modifiedAt': latest,
            'possiblyCopying': latest is not None and (now - latest) < RECENT_COPY_SECONDS}


def list_sources(config, *, now=None):
    d = module('local-data')
    now = time.time() if now is None else now
    info = d.inbox_info(config)
    inbox_view = {'available': info['available'], 'path': info['path'], 'reason': info['reason'],
                  'items': [], 'complete': True}
    if info['available']:
        # Ensure the inbox root carries its project quota ID so new files inherit it.
        try:
            q = module('quota-ids')
            existing_ids = q.read(q.folder(config))['ids']
            fd = d.open_directory(info['resolved'])
            try:
                current_id = q.projid(fd)
            except OSError:
                current_id = None
            finally:
                os.close(fd)
            if q.INBOX not in existing_ids or (current_id is not None and current_id != existing_ids[q.INBOX]):
                d.tag_inbox(config)
        except Exception:
            pass
        deadline = time.monotonic() + SCAN_TIME_BUDGET
        root_dev = os.stat(info['resolved']).st_dev
        try:
            folders = sorted(info['resolved'].iterdir(), key=lambda p: p.name)
        except OSError:
            inbox_view['complete'] = False
            folders = []
        for folder in folders:
            if folder.name.startswith('.'):
                continue
            try:
                finfo = os.lstat(folder)
            except OSError:
                inbox_view['complete'] = False
                continue
            if stat.S_ISLNK(finfo.st_mode) or not stat.S_ISDIR(finfo.st_mode) or finfo.st_dev != root_dev:
                continue
            try:
                scanned = scan_folder(folder, now=now, deadline=deadline)
            except OSError:
                inbox_view['complete'] = False
                continue
            inbox_view['items'].append({'name': folder.name, **scanned})
    return {'inbox': inbox_view, 'usb': list_usb_mounts()}


def conflict_candidate(name, index):
    """Build a conflict filename within the 255-byte component limit."""
    suffix = f'.conflict-{index}'
    if '.' in name and not name.startswith('.'):
        stem, ext = name.rsplit('.', 1)
        with_extension = f'{suffix}.{ext}'
        # Keep the extension only when at least one whole stem character fits.
        if len(with_extension.encode()) + len(stem[0].encode()) <= 255:
            name, suffix = stem, with_extension
    limit = 255 - len(suffix.encode())
    return name.encode()[:limit].decode('utf-8', 'ignore') + suffix


def resolve_merge_destination(dest_root, rel_path, source_size):
    """Choose merge action without overwriting any existing file or directory.

    Returns (outcome, parent_fd_or_None, leaf_name_or_None, final_rel, existing_size).
    outcome is 'place', 'duplicate', or 'conflict'. Caller closes parent_fd when not None.
    """
    d = module('local-data')
    rel = d.relative(rel_path)
    parts = rel.split('/')
    fd = d.open_directory(dest_root)
    device = os.fstat(fd).st_dev
    actual = []
    dir_conflict = False
    try:
        for part in parts[:-1]:
            chosen = part
            try:
                info = os.stat(chosen, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                os.mkdir(chosen, 0o700, dir_fd=fd)
            else:
                if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode):
                    dir_conflict = True
                    index = 1
                    while True:
                        cand = conflict_candidate(part, index)
                        try:
                            cinfo = os.stat(cand, dir_fd=fd, follow_symlinks=False)
                        except FileNotFoundError:
                            os.mkdir(cand, 0o700, dir_fd=fd)
                            chosen = cand
                            break
                        if stat.S_ISDIR(cinfo.st_mode) and not stat.S_ISLNK(cinfo.st_mode):
                            chosen = cand
                            break
                        index += 1
            child = os.open(chosen, DIR_FLAGS, dir_fd=fd)
            if os.fstat(child).st_dev != device:
                os.close(child)
                raise ValueError('目标路径不能跨出数据集所在数据盘。')
            os.close(fd)
            fd = child
            actual.append(chosen)

        leaf = parts[-1]
        if not dir_conflict:
            try:
                info = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                return 'place', fd, leaf, '/'.join([*actual, leaf]), None
            if stat.S_ISREG(info.st_mode) and not stat.S_ISLNK(info.st_mode) and info.st_size == source_size:
                os.close(fd)
                return 'duplicate', None, None, rel, info.st_size
            existing_size = info.st_size if stat.S_ISREG(info.st_mode) and not stat.S_ISLNK(info.st_mode) else None
            index = 1
            while True:
                cand = conflict_candidate(leaf, index)
                try:
                    os.stat(cand, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    return 'conflict', fd, cand, '/'.join([*actual, cand]), existing_size
                index += 1
        else:
            chosen = leaf
            index = 1
            while True:
                try:
                    os.stat(chosen, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    return 'conflict', fd, chosen, '/'.join([*actual, chosen]), None
                chosen = conflict_candidate(leaf, index)
                index += 1
    except BaseException:
        os.close(fd)
        raise


def match_projid(src_fd, dst_dir_fd):
    """Align a regular file's project ID to an inheriting destination directory before rename."""
    try:
        q = module('quota-ids')
        xflags, _, _, dst_id, _ = q.getx(dst_dir_fd)
        if xflags & q.FS_XFLAG_PROJINHERIT:
            q.setx(src_fd, dst_id)
    except OSError:
        pass


def collect_regular_tree(root_path, rel_path=''):
    """Collect regular files and empty subdirectories without following symlinks or crossing devices."""
    files = []
    empty_dirs = []
    fd, device, _ = open_subpath_readonly(root_path, rel_path)
    try:
        def walk(dir_fd, prefix):
            has_child = False
            names = sorted(os.listdir(dir_fd))
            for name in names:
                if name.startswith('.trash'):
                    continue
                # A disconnected drive can fail partway through enumeration.
                # Never publish a partial inventory as a successful copy.
                info = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
                if info.st_dev != device or stat.S_ISLNK(info.st_mode):
                    continue
                rel = f'{prefix}/{name}' if prefix else name
                if stat.S_ISREG(info.st_mode):
                    has_child = True
                    files.append({'rel': rel, 'size': info.st_size, 'executable': bool(info.st_mode & 0o111)})
                elif stat.S_ISDIR(info.st_mode):
                    has_child = True
                    child_fd = os.open(name, DIR_FLAGS, dir_fd=dir_fd)
                    try:
                        if os.fstat(child_fd).st_dev == device:
                            walk(child_fd, rel)
                    finally:
                        os.close(child_fd)
            if prefix and not has_child:
                empty_dirs.append(prefix)

        walk(fd, '')
    finally:
        os.close(fd)
    return files, empty_dirs


def remove_empty_dirs(parent_fd, name, device):
    """Bottom-up rmdir of empty subdirectories on the same device without following links."""
    try:
        child_fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    except OSError:
        return
    try:
        if os.fstat(child_fd).st_dev != device:
            return
        for entry in list(os.listdir(child_fd)):
            try:
                info = os.stat(entry, dir_fd=child_fd, follow_symlinks=False)
            except OSError:
                continue
            if info.st_dev == device and stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode):
                remove_empty_dirs(child_fd, entry, device)
    finally:
        os.close(child_fd)
    with contextlib.suppress(OSError):
        os.rmdir(name, dir_fd=parent_fd)


def record_uploader(config, dataset, user_id):
    d = module('local-data')
    s = module('project-store')
    folder = s.private_dir(d.root(config, 'root') / 'dataset-uploaders', create=True)
    s.atomic_json(folder / (dataset + '.json'), {'userId': user_id, 'modifiedAt': time.time()})


def require_dataset_space(datasets_base, needed):
    s = module('project-store')
    try:
        s.require_workspace_space(datasets_base, needed=max(1, needed))
    except s.ProjectError as error:
        if error.code == 'insufficient_space':
            raise ValueError('数据盘可用空间不足：导入后须至少保留 64 GiB 余量，请清理空间后再试。') from None
        raise


def finish_inbox_new_tagging(imports, key, row):
    config = imports.e.CONFIG
    d = module('local-data')
    q = module('quota-ids')
    dest = d.root(config, 'datasetsRoot') / row['dataset']
    record_uploader(config, row['dataset'], row['userId'])
    q.assign(config, q.dataset_key(row['dataset']), dest, tree=True)
    current = imports.s.read_json(imports.path(key))
    current.update(state='SUCCEEDED', error=None, finishedAt=time.time())
    imports.s.atomic_json(imports.path(key), current)
    return imports.view(current)


def execute_inbox_new(imports, key, row):
    config = imports.e.CONFIG
    d = module('local-data')
    s = imports.s
    datasets_base = d.root(config, 'datasetsRoot')
    inbox = d.inbox_root(config)
    dataset = row['dataset']
    source_name = row['sourceName']

    inbox_fd = d.open_directory(inbox)
    try:
        inbox_dev = os.fstat(inbox_fd).st_dev
        if os.stat(datasets_base).st_dev != inbox_dev:
            raise ValueError('数据集入口与数据集库不在同一块数据盘上，无法同盘直接移动；本节点暂不提供入口。')
        try:
            src_info = os.stat(source_name, dir_fd=inbox_fd, follow_symlinks=False)
        except FileNotFoundError:
            raise ValueError(f'数据集入口里找不到文件夹 {source_name}，请刷新来源列表后重试。') from None
        if stat.S_ISLNK(src_info.st_mode) or not stat.S_ISDIR(src_info.st_mode) or src_info.st_dev != inbox_dev:
            raise ValueError('请选择数据集入口内的真实文件夹。')
    finally:
        os.close(inbox_fd)
    adopt_inbox_folder(source_name)

    folder = s.private_dir(d.root(config, 'root') / 'quota', create=True)
    lock_fd = os.open(folder / 'datasets.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        s.wait_project_lock(lock_fd, fcntl.LOCK_EX, '数据集正在创建，请稍后重试')
        ds_fd = d.open_directory(datasets_base)
        inbox_fd = d.open_directory(inbox)
        try:
            if os.fstat(inbox_fd).st_dev != os.fstat(ds_fd).st_dev:
                raise ValueError('数据集入口与数据集库不在同一块数据盘上，无法同盘直接移动；本节点暂不提供入口。')
            try:
                os.stat(dataset, dir_fd=ds_fd, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise ValueError(f'数据集 {dataset} 已存在；请换一个新名称，或选择「并入已有数据集」。')
            try:
                src_info = os.stat(source_name, dir_fd=inbox_fd, follow_symlinks=False)
            except FileNotFoundError:
                raise ValueError(f'数据集入口里找不到文件夹 {source_name}，请刷新来源列表后重试。') from None
            if stat.S_ISLNK(src_info.st_mode) or not stat.S_ISDIR(src_info.st_mode) or src_info.st_dev != os.fstat(inbox_fd).st_dev:
                raise ValueError('请选择数据集入口内的真实文件夹。')
            row['state'] = 'RUNNING'
            s.atomic_json(imports.path(key), row)
            try:
                os.rename(source_name, dataset, src_dir_fd=inbox_fd, dst_dir_fd=ds_fd)
            except BaseException:
                with contextlib.suppress(FileNotFoundError):
                    imports.path(key).unlink()
                raise
            os.fsync(inbox_fd)
            os.fsync(ds_fd)
            row['state'] = 'TAGGING'
            s.atomic_json(imports.path(key), row)
        finally:
            os.close(inbox_fd)
            os.close(ds_fd)
    finally:
        os.close(lock_fd)
    return finish_inbox_new_tagging(imports, key, row)


def execute_inbox_merge(imports, key, row):
    config = imports.e.CONFIG
    d = module('local-data')
    s = imports.s
    inbox = d.inbox_root(config)
    dest_root = d.dataset_root(config, row['dataset'], create=False)
    source_name = row['sourceName']
    src_root = inbox / source_name

    inbox_fd = d.open_directory(inbox)
    try:
        inbox_dev = os.fstat(inbox_fd).st_dev
        try:
            src_info = os.stat(source_name, dir_fd=inbox_fd, follow_symlinks=False)
        except FileNotFoundError:
            raise ValueError(f'数据集入口里找不到文件夹 {source_name}，请刷新来源列表后重试。') from None
        if stat.S_ISLNK(src_info.st_mode) or not stat.S_ISDIR(src_info.st_mode) or src_info.st_dev != inbox_dev:
            raise ValueError('请选择数据集入口内的真实文件夹。')
    finally:
        os.close(inbox_fd)

    if os.stat(dest_root).st_dev != inbox_dev:
        raise ValueError('数据集入口与数据集库不在同一块数据盘上，无法同盘直接移动；本节点暂不提供入口。')

    try:
        adopt_inbox_folder(source_name)
    except Exception as error:
        if imports.path(key).exists():
            row.update(state='PAUSED', error=str(error)[:400])
            s.atomic_json(imports.path(key), row)
        raise

    files, _ = collect_regular_tree(src_root)
    total_bytes = sum(item['size'] for item in files)
    moved_bytes = row.get('bytes') or 0
    moved_files = row.get('movedFiles') or 0
    skipped_duplicates = row.get('skippedDuplicates') or 0
    trashed_duplicates = list(row.get('trashedDuplicates') or [])
    conflicts = list(row.get('conflicts') or [])
    row.update(state='RUNNING', totalBytes=total_bytes, filesTotal=len(files), error=None)
    s.atomic_json(imports.path(key), row)

    trash = module('project-purge').Trash(config)
    actor = row.get('actor') or {'userId': row['userId']}

    for index, item in enumerate(files):
        rel = item['rel']
        size = item['size']
        try:
            with d.parent(src_root, rel) as (src_parent_fd, src_leaf):
                try:
                    info = os.stat(src_leaf, dir_fd=src_parent_fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                    continue
                actual_size = info.st_size
                outcome, dst_dir_fd, dst_leaf, target_rel, existing_size = resolve_merge_destination(dest_root, rel, actual_size)
                if outcome == 'duplicate':
                    dup_key = str(uuid.uuid5(uuid.UUID(key), 'dup:' + rel))
                    trash.delete(src_root / rel, dup_key, 'dataset', actor,
                                 inboxSource=True, dataset=row['dataset'],
                                 originalPathDisplay=f'数据集入口/{source_name}/{rel}',
                                 mergeOperationId=key)
                    skipped_duplicates += 1
                    trashed_duplicates.append({'path': rel, 'trashKey': dup_key, 'size': actual_size})
                else:
                    try:
                        src_fd = os.open(src_leaf, FILE_FLAGS, dir_fd=src_parent_fd)
                        try:
                            match_projid(src_fd, dst_dir_fd)
                        finally:
                            os.close(src_fd)
                        os.rename(src_leaf, dst_leaf, src_dir_fd=src_parent_fd, dst_dir_fd=dst_dir_fd)
                    finally:
                        os.close(dst_dir_fd)
                    moved_files += 1
                    moved_bytes += actual_size
                    if outcome == 'conflict':
                        conflicts.append({'sourcePath': rel, 'savedAs': target_rel,
                                          'sourceSize': actual_size, 'existingSize': existing_size})
        except Exception as error:
            row.update(state='PAUSED', error=str(error)[:400], bytes=moved_bytes, filesDone=index,
                       movedFiles=moved_files, skippedDuplicates=skipped_duplicates,
                       trashedDuplicates=trashed_duplicates, conflicts=conflicts)
            s.atomic_json(imports.path(key), row)
            raise

    # Remove remaining empty directories inside the imported inbox folder and flush both roots.
    inbox_fd = d.open_directory(inbox)
    try:
        remove_empty_dirs(inbox_fd, source_name, os.fstat(inbox_fd).st_dev)
        os.fsync(inbox_fd)
    finally:
        os.close(inbox_fd)
    dest_fd = d.open_directory(dest_root)
    try:
        os.fsync(dest_fd)
    finally:
        os.close(dest_fd)

    row.update(state='SUCCEEDED', error=None, bytes=moved_bytes, totalBytes=moved_bytes,
               filesDone=len(files), filesTotal=len(files), movedFiles=moved_files,
               skippedDuplicates=skipped_duplicates, trashedDuplicates=trashed_duplicates,
               conflicts=conflicts, mergedBy=row['userId'], finishedAt=time.time())
    s.atomic_json(imports.path(key), row)
    return imports.view(row)


def start_local(imports, key, args):
    config = imports.e.CONFIG
    d = module('local-data')
    s = imports.s
    source_kind = args['sourceKind']
    mode = args.get('mode') or 'new'
    if mode not in ('new', 'merge'):
        raise ValueError('请选择新建数据集或并入已有数据集。')
    dataset = d.name(args['dataset'])
    if source_kind == 'inbox':
        d.inbox_root(config)
        source_name = d.name(args.get('sourceName'))
        request = {'sourceKind': 'inbox', 'mode': mode, 'dataset': dataset, 'sourceName': source_name}
        display_path = source_name
    elif source_kind == 'usb':
        usb_mount = args.get('usbMount')
        mount_path, mount_name = resolve_usb_mount(usb_mount)
        source_rel = d.relative(args.get('sourcePath') or '', empty=True)
        # Validate the USB source folder exists on the mounted USB device.
        fd, _, _ = open_subpath_readonly(mount_path, source_rel)
        os.close(fd)
        request = {'sourceKind': 'usb', 'mode': mode, 'dataset': dataset,
                   'usbMount': usb_mount, 'sourcePath': source_rel}
        display_path = f'{mount_name}/{source_rel}' if source_rel else mount_name
    else:
        raise ValueError('不支持的本机导入来源。')

    file = imports.path(key)
    if file.exists():
        row = s.read_json(file)
        if row.get('project') is not None or not row.get('dataset'):
            raise ValueError('批量数据只能导入为数据集；请用数据集名称重新导入，不能保存到项目工作区。')
        if row.get('request') != request:
            raise ValueError('原导入编号已用于不同请求。')
        if source_kind == 'inbox' and row.get('state') == 'TAGGING':
            return finish_inbox_new_tagging(imports, key, row)
        return imports.view(row)

    datasets_base = d.root(config, 'datasetsRoot')
    if mode == 'new':
        try:
            os.lstat(datasets_base / dataset)
        except FileNotFoundError:
            pass
        else:
            raise ValueError(f'数据集 {dataset} 已存在；请换一个新名称，或选择「并入已有数据集」。')
    else:
        try:
            d.dataset_root(config, dataset, create=False)
        except FileNotFoundError:
            raise ValueError(f'数据集 {dataset} 不存在；请先选择已有数据集，或改用「新建数据集」。') from None

    actor = args.get('actor') or {'userId': args['userId']}
    row = {
        **request,
        'request': request,
        'path': display_path,
        'userId': args['userId'],
        'actor': actor,
        'operationId': key,
        'state': 'PENDING',
        'bytes': 0,
        'totalBytes': None,
        'filesDone': 0,
        'filesTotal': None,
        'skippedDuplicates': 0,
        'conflicts': [],
        'createdAt': time.time(),
    }

    if source_kind == 'inbox':
        if mode == 'new':
            return execute_inbox_new(imports, key, row)
        return execute_inbox_merge(imports, key, row)

    # USB copy: check the 64 GiB data disk floor immediately before launching background copy.
    require_dataset_space(datasets_base, needed=1)
    s.atomic_json(file, row)
    try:
        imports.launch(key)
    except Exception:
        # start_local holds the operation lock, so a worker cannot advance
        # the record while we make a failed launch resumable.
        row.update(state='PAUSED', error='后台复制未能启动，请在导入记录中点「继续」。')
        s.atomic_json(file, row)
    return imports.view(row)


def plan_path(imports, key):
    return imports.path(key).with_suffix('.plan')


def worker_usb(imports, key):
    config = imports.e.CONFIG
    d = module('local-data')
    s = imports.s
    file = imports.path(key)
    pfile = plan_path(imports, key)
    row = s.read_json(file)
    if row['state'] in ('CANCELED', 'SUCCEEDED'):
        return 0
    try:
        if row.get('project') is not None or not row.get('dataset'):
            raise ValueError('批量数据只能导入为数据集；请用数据集名称重新导入，不能保存到项目工作区。')
        mount_path, _ = resolve_usb_mount(row['usbMount'])
        source_rel = d.relative(row.get('sourcePath') or '', empty=True)
        # Verify the source directory is still reachable on the same USB mount.
        check_fd, source_device, _ = open_subpath_readonly(mount_path, source_rel)
        os.close(check_fd)

        datasets_base = d.root(config, 'datasetsRoot')
        dataset = d.name(row['dataset'])
        mode = row.get('mode') or 'new'

        if pfile.exists():
            plan = s.read_json(pfile)
            dest_root = d.dataset_root(config, dataset, create=(mode == 'new'))
            remaining = sum(item['size'] - item.get('offset', 0) for item in plan['files']
                            if item['state'] not in ('DONE', 'SKIPPED'))
            require_dataset_space(datasets_base, needed=max(1, remaining))
        else:
            files, empty_dirs = collect_regular_tree(mount_path, source_rel)
            total_bytes = sum(item['size'] for item in files)
            require_dataset_space(datasets_base, needed=max(1, total_bytes))
            if mode == 'new':
                if not row.get('datasetCreated'):
                    try:
                        os.lstat(datasets_base / dataset)
                    except FileNotFoundError:
                        pass
                    else:
                        raise ValueError(f'数据集 {dataset} 已存在；请换一个新名称，或选择「并入已有数据集」。')
                dest_root = d.dataset_root(config, dataset, create=True)
                row = imports.update(key, datasetCreated=True)
            else:
                dest_root = d.dataset_root(config, dataset, create=False)
            plan = {
                'files': [{**item, 'state': 'PENDING', 'offset': 0, 'target': None, 'action': None, 'existingSize': None}
                          for item in files],
                'emptyDirs': empty_dirs,
                'totalBytes': total_bytes,
            }
            s.atomic_json(pfile, plan)

        completed_bytes = sum(item['size'] for item in plan['files'] if item['state'] == 'DONE')
        files_done = sum(1 for item in plan['files'] if item['state'] in ('DONE', 'SKIPPED'))
        skipped = sum(1 for item in plan['files'] if item['state'] == 'SKIPPED')
        conflicts = [{'sourcePath': item['rel'], 'savedAs': item['target'],
                      'sourceSize': item['size'], 'existingSize': item.get('existingSize')}
                     for item in plan['files'] if item['state'] == 'DONE' and item.get('action') == 'conflict']

        row = imports.update(key, state='RUNNING', error=None, totalBytes=plan['totalBytes'],
                             bytes=completed_bytes, filesDone=files_done, filesTotal=len(plan['files']),
                             skippedDuplicates=skipped, conflicts=conflicts)
        if row['state'] == 'CANCELED':
            return 0

        temp_name = '.import-' + key + '.part'

        for item in plan['files']:
            if item['state'] in ('DONE', 'SKIPPED'):
                continue
            if s.read_json(file)['state'] == 'CANCELED':
                return 0
            rel = item['rel']
            expected_size = item['size']

            # Open source file safely on the USB device without following symlinks.
            src_parent_rel = rel.rsplit('/', 1)[0] if '/' in rel else ''
            src_leaf = rel.rsplit('/', 1)[-1]
            parent = '/'.join(part for part in (source_rel, src_parent_rel) if part)
            src_dir_fd, usb_dev, _ = open_subpath_readonly(mount_path, parent)
            try:
                if usb_dev != source_device:
                    raise ValueError('移动硬盘已断开，请接回原盘后继续。')
                src_fd = os.open(src_leaf, FILE_FLAGS, dir_fd=src_dir_fd)
            finally:
                os.close(src_dir_fd)
            try:
                src_info = os.fstat(src_fd)
                if src_info.st_dev != usb_dev or not stat.S_ISREG(src_info.st_mode):
                    raise ValueError(f'U 盘上的 {rel} 不是普通文件，已跳过或暂停。')
                if src_info.st_size != expected_size:
                    raise ValueError(f'U 盘上的源文件 {rel} 大小已变化，已暂停导入。')

                # Decide destination path once and persist it in the plan so resume never duplicates conflicts.
                if item.get('target') is None:
                    if mode == 'merge':
                        outcome, dst_dir_fd, _, target_rel, existing_size = resolve_merge_destination(dest_root, rel, expected_size)
                        if dst_dir_fd is not None:
                            os.close(dst_dir_fd)
                        if outcome == 'duplicate':
                            item['state'] = 'SKIPPED'
                            item['action'] = 'duplicate'
                            item['existingSize'] = existing_size
                            plan['totalBytes'] = max(0, plan['totalBytes'] - expected_size)
                            skipped += 1
                            files_done += 1
                            s.atomic_json(pfile, plan)
                            imports.update(key, filesDone=files_done, totalBytes=plan['totalBytes'],
                                           skippedDuplicates=skipped)
                            continue
                        item['target'] = target_rel
                        item['action'] = 'conflict' if outcome == 'conflict' else 'copied'
                        item['existingSize'] = existing_size
                    else:
                        item['target'] = rel
                        item['action'] = 'copied'
                    s.atomic_json(pfile, plan)

                target_rel = item['target']
                with d.parent(dest_root, target_rel, create=True) as (dst_dir_fd, dst_leaf):
                    tmp_fd = os.open(temp_name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dst_dir_fd)
                    try:
                        current_size = os.fstat(tmp_fd).st_size
                        saved_offset = item.get('offset', 0)
                        if current_size > saved_offset:
                            os.ftruncate(tmp_fd, saved_offset)
                            current_size = saved_offset
                        offset = current_size
                        item['offset'] = offset
                        imports.update(key, activeTemp=target_rel, currentFile=rel, bytes=completed_bytes + offset)

                        since_checkpoint = 0
                        last_checkpoint = time.monotonic()
                        while offset < expected_size:
                            if s.read_json(file)['state'] == 'CANCELED':
                                os.fsync(tmp_fd)
                                item['offset'] = offset
                                s.atomic_json(pfile, plan)
                                return 0
                            chunk = os.pread(src_fd, min(COPY_BLOCK, expected_size - offset), offset)
                            if not chunk:
                                raise ValueError(f'读取 U 盘文件 {rel} 中断（已读 {offset} / 预期 {expected_size} 字节），请检查 U 盘连接后继续。')
                            written = 0
                            while written < len(chunk):
                                written += os.pwrite(tmp_fd, chunk[written:], offset + written)
                            offset += len(chunk)
                            since_checkpoint += len(chunk)
                            now_mono = time.monotonic()
                            if since_checkpoint >= CHECKPOINT_BYTES or offset >= expected_size or (now_mono - last_checkpoint) >= 1.0:
                                os.fsync(tmp_fd)
                                item['offset'] = offset
                                s.atomic_json(pfile, plan)
                                imports.update(key, bytes=completed_bytes + offset, currentFile=rel)
                                since_checkpoint = 0
                                last_checkpoint = now_mono

                        os.fsync(tmp_fd)
                        copied_size = os.fstat(tmp_fd).st_size
                        final_src_size = os.fstat(src_fd).st_size
                        if copied_size != expected_size or final_src_size != expected_size:
                            raise ValueError(f'文件 {rel} 复制后大小核对不一致（已复制 {copied_size} 字节，源文件 {final_src_size} 字节），已暂停。')
                        os.fchmod(tmp_fd, 0o700 if item.get('executable') else 0o600)
                    finally:
                        os.close(tmp_fd)

                    if s.read_json(file)['state'] == 'CANCELED':
                        return 0

                    # Guard against concurrent creation: never overwrite an existing file.
                    commit_leaf = dst_leaf
                    try:
                        os.stat(commit_leaf, dir_fd=dst_dir_fd, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        index = 1
                        while True:
                            cand = conflict_candidate(dst_leaf, index)
                            try:
                                os.stat(cand, dir_fd=dst_dir_fd, follow_symlinks=False)
                            except FileNotFoundError:
                                commit_leaf = cand
                                prefix = target_rel.rsplit('/', 1)[0] if '/' in target_rel else ''
                                target_rel = f'{prefix}/{cand}' if prefix else cand
                                item['target'] = target_rel
                                item['action'] = 'conflict'
                                break
                            index += 1

                    os.replace(temp_name, commit_leaf, src_dir_fd=dst_dir_fd, dst_dir_fd=dst_dir_fd)
                    os.fsync(dst_dir_fd)

                item['state'] = 'DONE'
                item['offset'] = expected_size
                completed_bytes += expected_size
                files_done += 1
                if item.get('action') == 'conflict':
                    conflicts.append({'sourcePath': rel, 'savedAs': item['target'],
                                      'sourceSize': expected_size, 'existingSize': item.get('existingSize')})
                s.atomic_json(pfile, plan)
                imports.update(key, bytes=completed_bytes, filesDone=files_done,
                               conflicts=conflicts, activeTemp=None)
            finally:
                os.close(src_fd)

        # Preserve empty subdirectories from source (never overwriting existing files).
        for rel_dir in plan.get('emptyDirs', []):
            try:
                parts = d.relative(rel_dir).split('/')
                cur = d.open_directory(dest_root)
                dev = os.fstat(cur).st_dev
                try:
                    for part in parts:
                        try:
                            os.mkdir(part, 0o700, dir_fd=cur)
                        except FileExistsError:
                            pass
                        nxt = os.open(part, DIR_FLAGS, dir_fd=cur)
                        if os.fstat(nxt).st_dev != dev:
                            os.close(nxt)
                            break
                        os.close(cur)
                        cur = nxt
                finally:
                    os.close(cur)
            except (OSError, ValueError):
                pass

        with imports.locked(key):
            current = s.read_json(file)
            if current['state'] == 'CANCELED':
                return 0
            if mode == 'new':
                record_uploader(config, dataset, current['userId'])
            current.update(state='SUCCEEDED', error=None, bytes=completed_bytes, totalBytes=plan['totalBytes'],
                           filesDone=files_done, filesTotal=len(plan['files']), skippedDuplicates=skipped,
                           conflicts=conflicts, currentFile=None, activeTemp=None,
                           finishedAt=time.time(), **({'mergedBy': current['userId']} if mode == 'merge' else {}))
            s.atomic_json(file, current)
        return 0
    except Exception as error:
        imports.update(key, state='PAUSED', error=str(error)[:400])
        return 1


def discard_local(imports, key, row):
    config = imports.e.CONFIG
    d = module('local-data')
    if row.get('state') in ('PENDING', 'RUNNING', 'TAGGING'):
        raise ValueError('导入正在进行，请先取消后再清理记录。')
    temp_rel = row.get('activeTemp')
    if temp_rel and row.get('dataset'):
        with contextlib.suppress(OSError, ValueError):
            dest_root = d.dataset_root(config, row['dataset'], create=False)
            with d.parent(dest_root, temp_rel) as (dst_dir_fd, _):
                with contextlib.suppress(FileNotFoundError):
                    os.unlink('.import-' + key + '.part', dir_fd=dst_dir_fd)
                os.fsync(dst_dir_fd)
    with contextlib.suppress(FileNotFoundError):
        plan_path(imports, key).unlink()
    with contextlib.suppress(FileNotFoundError):
        imports.path(key).unlink()
    return {'operationId': key, 'discarded': True, 'state': row.get('state')}
