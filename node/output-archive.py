"""Online, low-priority, opt-in output archival while other tasks keep running."""
import argparse, contextlib, ctypes, fcntl, importlib.util, json, math, os, re, shutil, socket, sqlite3, stat, sys, tempfile, time, uuid
from pathlib import Path


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


store = _load('output_store', 'output-store.py')
probe = _load('output_probe', 'output-probe.py')
s, d = store.s, store.d

NORMAL_AGE, PRESSURE_AGE, PRESSURE_RATIO = 24 * 3600, 3600, 0.60
HOLD_SECONDS, EXTENDED_HOLD_SECONDS, SETTLE_SECONDS, ROUND_BUDGET = 3600, 7 * 86400, 2.0, 50 * 60
# The final check reads every file's metadata under the lock: about 9 s for 280,000 files.
EX_BUDGET, GC_EX_BUDGET, LOCK_WAIT_SECONDS = 20.0, 0.5, 60.0
BATCH_BYTES, BATCH_SECONDS, CHUNK_BYTES, GC_BATCH_SIZE = 256 * 1024**2, 5.0, 1024**2, 256
V3 = 'v3'
DONE_ELIGIBLE = ('SUCCEEDED', 'FAILED', 'CANCELED')
DONE_ALL = ('SUCCEEDED', 'FAILED', 'CANCELED', 'LOST')
JOB_ID_FIELD_RE = re.compile(r'"jobId"\s*:\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"')


class SourceChangedError(ValueError):
    """Source tree changed during copy or verification."""


class SwitchDeferredError(BlockingIOError):
    """Temporary condition prevented publication or GC; keep staged progress."""


class ExBudgetExceededError(TimeoutError):
    """Exclusive-lock verification exceeded the allowed budget."""


class SkipEntryError(ValueError):
    """Output tree contains unsupported entries (escaping link, FIFO, device, hardlink, foreign owner/dev)."""


def rename_at(src_fd, src_name, dst_fd, dst_name, *, exchange=False):
    libc = ctypes.CDLL(None, use_errno=True)
    fn, noreplace, swap = (libc.renameat2, 1, 2) if hasattr(libc, 'renameat2') else (libc.renameatx_np, 4, 2)
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    if fn(src_fd, os.fsencode(src_name), dst_fd, os.fsencode(dst_name), swap if exchange else noreplace) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def sync(path):
    with s.directory(path) as fd:
        os.fsync(fd)


def copy_metadata(src_fd, dst_fd):
    info = os.fstat(src_fd)
    os.fchmod(dst_fd, stat.S_IMODE(info.st_mode))
    os.utime(dst_fd, ns=(info.st_atime_ns, info.st_mtime_ns))


def _env(env=None):
    defaults = {
        'clock': time.time, 'monotonic': time.monotonic, 'sleep': time.sleep,
        'lease_fn': probe.read_lease, 'proc_root': None, 'systemd_fn': None,
        'psi_fn': probe.read_io_psi, 'slow_training_fn': None,
        'tag_fn': None, 'hook': None, 'start_rate': probe.MIN_RATE, 'max_rate': probe.MAX_RATE,
        'round_budget': ROUND_BUDGET, 'ex_budget': EX_BUDGET, 'gc_ex_budget': GC_EX_BUDGET,
        'lock_wait_seconds': LOCK_WAIT_SECONDS, 'hold_seconds': HOLD_SECONDS,
        'extended_hold_seconds': EXTENDED_HOLD_SECONDS, 'settle_seconds': SETTLE_SECONDS,
        'batch_bytes': BATCH_BYTES, 'batch_seconds': BATCH_SECONDS, 'batch_files': None,
        'check_interval': probe.PRESSURE_INTERVAL, 'ramp_seconds': probe.RAMP_SECONDS,
        'yield_seconds': probe.YIELD_SECONDS, 'outputs_mount_id': None, 'archive_mount_id': None,
        'rate_controller': None,
    }
    if env:
        defaults.update(env)
    return defaults


def _emit(ctx, stage, jid, detail=None):
    if ctx['hook'] is not None:
        ctx['hook'](stage, jid, detail or {})


def records(folder):
    try:
        with s.directory(folder) as fd:
            names = os.listdir(fd)
    except FileNotFoundError:
        return ()
    return tuple(folder / n for n in sorted(names) if n.endswith('.json') and s.JOB_ID.fullmatch(n[:-5]))


def _open_readonly(name, parent_fd):
    flags = s.FILE_FLAGS | os.O_CLOEXEC
    noatime = getattr(os, 'O_NOATIME', 0)
    if noatime:
        try:
            return os.open(name, flags | noatime, dir_fd=parent_fd)
        except PermissionError:
            pass
    return os.open(name, flags, dir_fd=parent_fd)


def _safe_projid(fd):
    try:
        return s.quota().projid(fd)
    except OSError:
        return None


def _safe_symlink_target(prefix, target):
    """Allow absolute targets and relative targets that stay within the output root."""
    if not target:
        return False
    if target.startswith('/'):
        return True
    depth = len([p for p in prefix.split('/') if p]) if prefix else 0
    for part in target.split('/'):
        if part == '..':
            depth -= 1
            if depth < 0:
                return False
        elif part and part != '.':
            depth += 1
    return True


def _create_socket(parent_fd, name, mode):
    """Recreate a Unix socket node without content; uses os.mknod(S_IFSOCK) on Linux."""
    try:
        os.mknod(name, stat.S_IFSOCK | mode, 0, dir_fd=parent_fd)
        with contextlib.suppress(OSError, NotImplementedError):
            os.chmod(name, mode, dir_fd=parent_fd)
    except PermissionError:
        if sys.platform != 'darwin':
            raise
        tmp = os.path.join(tempfile.gettempdir(), f'.stgsock-{uuid.uuid4().hex[:12]}')
        sk = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sk.bind(tmp)
        finally:
            sk.close()
        try:
            os.chmod(tmp, mode)
            os.replace(tmp, name, dst_dir_fd=parent_fd)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp)


def _dir_meta(i, pid=None):
    return {'dev': i.st_dev, 'ino': i.st_ino, 'mode': stat.S_IMODE(i.st_mode), 'mtime_ns': i.st_mtime_ns,
            'ctime_ns': i.st_ctime_ns, 'blocks': getattr(i, 'st_blocks', 0), 'projid': pid}


def _file_meta(i, pid=None):
    return {'dev': i.st_dev, 'ino': i.st_ino, 'nlink': i.st_nlink, 'size': i.st_size, 'mode': stat.S_IMODE(i.st_mode),
            'atime_ns': i.st_atime_ns, 'mtime_ns': i.st_mtime_ns, 'ctime_ns': i.st_ctime_ns,
            'blocks': getattr(i, 'st_blocks', 0), 'projid': pid}


def _link_meta(i, target):
    return {'dev': i.st_dev, 'ino': i.st_ino, 'nlink': i.st_nlink, 'target': target, 'atime_ns': i.st_atime_ns,
            'mtime_ns': i.st_mtime_ns, 'ctime_ns': i.st_ctime_ns, 'blocks': getattr(i, 'st_blocks', 0)}


def _sock_meta(i):
    return {'dev': i.st_dev, 'ino': i.st_ino, 'nlink': i.st_nlink, 'mode': stat.S_IMODE(i.st_mode),
            'mtime_ns': i.st_mtime_ns, 'ctime_ns': i.st_ctime_ns, 'blocks': getattr(i, 'st_blocks', 0)}


def _same_file(a, b): return all(a.get(k) == b.get(k) for k in ('dev', 'ino', 'nlink', 'size', 'mtime_ns', 'ctime_ns'))
def _same_staged_file(a, b): return all(a.get(k) == b.get(k) for k in ('dev', 'ino', 'nlink', 'size', 'mtime_ns'))
def _same_link(a, b): return all(a.get(k) == b.get(k) for k in ('dev', 'ino', 'ctime_ns', 'target'))
def _same_staged_link(a, b): return all(a.get(k) == b.get(k) for k in ('dev', 'ino', 'target'))
def _same_sock(a, b): return all(a.get(k) == b.get(k) for k in ('dev', 'ino', 'ctime_ns'))
def _same_staged_sock(a, b): return all(a.get(k) == b.get(k) for k in ('dev', 'ino'))
def _alloc_bytes(m): return int(m.get('blocks') or 0) * 512
def _entry_count(m): return len(m['files']) + len(m.get('links', ())) + len(m.get('sockets', ()))
def _valid_finished(v, now): return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v <= now
def _save_tx(tx_dir, tx): s.atomic_json(tx_dir / 'tx.json', tx)
def _verify_public_link(entry, key): return entry.is_symlink() and os.readlink(entry) == str(store.MOUNT / key)


def _same_dir(a, b, *, allow_time_change=False, allowed_ctime_ns=None, allow_ctime_any=False):
    if a.get('dev') != b.get('dev') or a.get('ino') != b.get('ino'):
        return False
    if allow_time_change:
        return True
    return a.get('mtime_ns') == b.get('mtime_ns') and (
        allow_ctime_any or a.get('ctime_ns') == b.get('ctime_ns') or (allowed_ctime_ns is not None and a.get('ctime_ns') == allowed_ctime_ns)
    )


def _walk_tree(root_fd, *, expected_projid=None, expected=None, allowed_root_ctime_ns=None,
               allow_root_ctime_any=False, partial_ok=False, lease_fn=None, deadline=None, monotonic=time.monotonic):
    """Single-pass tree scanner & verifier for dirs, regular files, safe symlinks and sockets."""
    verifying = expected is not None
    err_cls = SourceChangedError if verifying else SkipEntryError
    root_info = os.fstat(root_fd)
    uid, gid = os.geteuid(), os.getegid()
    if not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid != uid or root_info.st_gid != gid:
        raise err_cls('输出入口类型或属主无效，保留原目录。')
    device = root_info.st_dev
    root_pid = None if verifying else _safe_projid(root_fd)
    root_meta = _dir_meta(root_info, root_pid)
    if verifying and not _same_dir(root_meta, expected['root'], allow_time_change=partial_ok,
                                   allowed_ctime_ns=allowed_root_ctime_ns, allow_ctime_any=allow_root_ctime_any):
        raise SourceChangedError('根目录身份或时间发生变化。')

    exp_dirs = expected.get('dirs', {}) if verifying else None
    exp_files = expected.get('files', {}) if verifying else None
    exp_links = expected.get('links', {}) if verifying else None
    exp_socks = expected.get('sockets', {}) if verifying else None
    dirs, files, links, sockets = {}, {}, {}, {}
    logical_bytes, alloc_bytes = 0, _alloc_bytes(root_meta)
    tagged_alloc = alloc_bytes if (expected_projid is None or root_pid in (None, expected_projid)) else 0
    max_ctime, checked, lease_busy = root_info.st_ctime_ns, 0, False

    def add_alloc(meta, pid):
        nonlocal alloc_bytes, tagged_alloc
        ab = _alloc_bytes(meta)
        alloc_bytes += ab
        if expected_projid is None or pid in (None, expected_projid):
            tagged_alloc += ab

    def walk(fd, prefix):
        nonlocal logical_bytes, max_ctime, checked, lease_busy
        with os.scandir(fd) as entries:
            items = sorted(entries, key=lambda e: e.name)
        for entry in items:
            if deadline is not None and (checked & 0xFF) == 0 and monotonic() > deadline:
                raise ExBudgetExceededError('切换前锁内复核超出时间预算。')
            checked += 1
            info = entry.stat(follow_symlinks=False)
            if info.st_dev != device or info.st_uid != uid or info.st_gid != gid:
                raise err_cls('包含跨盘或其他用户的文件，保留原目录。')
            rel = f'{prefix}/{entry.name}' if prefix else entry.name
            mode = info.st_mode
            if stat.S_ISDIR(mode):
                if verifying and rel not in exp_dirs:
                    raise SourceChangedError(f'出现清单外目录：{rel}')
                child = os.open(entry.name, d.DIR_FLAGS, dir_fd=fd)
                try:
                    ci = os.fstat(child)
                    if ci.st_uid != uid or ci.st_gid != gid:
                        raise err_cls('包含其他用户的目录，保留原目录。')
                    if ci.st_dev != device or ci.st_ino != info.st_ino:
                        raise SourceChangedError('扫描期间目录发生变化，保留原目录。')
                    pid = None if verifying else _safe_projid(child)
                    meta = _dir_meta(ci, pid)
                    if verifying and not _same_dir(meta, exp_dirs[rel], allow_time_change=partial_ok):
                        raise SourceChangedError(f'子目录变化：{rel}')
                    dirs[rel] = meta
                    if not verifying:
                        add_alloc(meta, pid)
                        max_ctime = max(max_ctime, ci.st_ctime_ns)
                    walk(child, rel)
                finally:
                    os.close(child)
            elif stat.S_ISREG(mode) and info.st_nlink == 1:
                if verifying and rel not in exp_files:
                    raise SourceChangedError(f'出现清单外文件：{rel}')
                child = _open_readonly(entry.name, fd)
                try:
                    ci = os.fstat(child)
                    if ci.st_uid != uid or ci.st_gid != gid:
                        raise err_cls('包含其他用户的文件，保留原目录。')
                    if not stat.S_ISREG(ci.st_mode) or ci.st_nlink != 1 or ci.st_dev != device or ci.st_ino != info.st_ino:
                        raise SourceChangedError('扫描期间文件发生变化，保留原目录。')
                    pid = None if verifying else _safe_projid(child)
                    meta = _file_meta(ci, pid)
                    if verifying and not _same_file(meta, exp_files[rel]):
                        raise SourceChangedError(f'文件内容或元数据变化：{rel}')
                    if lease_fn is not None and not lease_busy and not probe.check_no_writer(child, lease_fn=lease_fn):
                        lease_busy = True
                    files[rel] = meta
                    if not verifying:
                        logical_bytes += ci.st_size
                        add_alloc(meta, pid)
                        max_ctime = max(max_ctime, ci.st_ctime_ns)
                finally:
                    os.close(child)
            elif stat.S_ISLNK(mode) and info.st_nlink == 1:
                if verifying and rel not in exp_links:
                    raise SourceChangedError(f'出现清单外符号链接：{rel}')
                target = os.readlink(entry.name, dir_fd=fd)
                if not verifying and not _safe_symlink_target(prefix, target):
                    raise SkipEntryError('包含跳出输出目录的相对符号链接，保留原目录。')
                meta = _link_meta(info, target)
                if verifying and not _same_link(meta, exp_links[rel]):
                    raise SourceChangedError(f'符号链接变化：{rel}')
                links[rel] = meta
                if not verifying:
                    add_alloc(meta, root_pid)
                    max_ctime = max(max_ctime, info.st_ctime_ns)
            elif stat.S_ISSOCK(mode) and info.st_nlink == 1:
                if verifying and rel not in exp_socks:
                    raise SourceChangedError(f'出现清单外套接字：{rel}')
                meta = _sock_meta(info)
                if verifying and not _same_sock(meta, exp_socks[rel]):
                    raise SourceChangedError(f'套接字变化：{rel}')
                sockets[rel] = meta
                if not verifying:
                    add_alloc(meta, root_pid)
                    max_ctime = max(max_ctime, info.st_ctime_ns)
            else:
                raise err_cls('包含管道、设备文件或多硬链，保留原目录。')

    try:
        walk(root_fd, '')
    except (OSError, ValueError) as err:
        if verifying and not isinstance(err, (SourceChangedError, ExBudgetExceededError, probe.LeaseUnavailableError)):
            raise SourceChangedError(str(err)) from None
        raise

    if verifying and not partial_ok:
        if (len(dirs) != len(exp_dirs) or len(files) != len(exp_files)
                or len(links) != len(exp_links) or len(sockets) != len(exp_socks)):
            raise SourceChangedError('目录或文件清单缺失条目。')
    if lease_fn is not None and lease_busy:
        return None
    return {'root': root_meta, 'dirs': dirs, 'files': files, 'links': links, 'sockets': sockets,
            'logicalBytes': logical_bytes, 'allocBytes': alloc_bytes,
            'taggedAllocBytes': tagged_alloc, 'maxCtimeNs': max_ctime}


def scan_tree(root_fd, *, expected_projid=None):
    return _walk_tree(root_fd, expected_projid=expected_projid)


def verify_tree(root_fd, manifest, *, allowed_root_ctime_ns=None, allow_root_ctime_any=False,
                partial_ok=False, lease_fn=None, deadline=None, monotonic=time.monotonic):
    return _walk_tree(root_fd, expected=manifest, allowed_root_ctime_ns=allowed_root_ctime_ns,
                      allow_root_ctime_any=allow_root_ctime_any, partial_ok=partial_ok,
                      lease_fn=lease_fn, deadline=deadline, monotonic=monotonic)


def tree_inodes(manifest):
    inodes = {(manifest['root']['dev'], manifest['root']['ino'])}
    for sec in ('dirs', 'files', 'links', 'sockets'):
        inodes.update((m['dev'], m['ino']) for m in manifest.get(sec, {}).values())
    return inodes


@contextlib.contextmanager
def _open_rel_parent(root_fd, rel, *, create=False):
    parts = rel.split('/')
    fd = os.dup(root_fd)
    device = os.fstat(fd).st_dev
    try:
        for part in parts[:-1]:
            if create:
                with contextlib.suppress(FileExistsError):
                    os.mkdir(part, 0o700, dir_fd=fd)
            child = os.open(part, d.DIR_FLAGS, dir_fd=fd)
            if os.fstat(child).st_dev != device:
                os.close(child); raise ValueError('目录跨盘。')
            os.close(fd); fd = child
        yield fd, parts[-1]
    finally:
        os.close(fd)


def _expected_projid(config, owner, project):
    try:
        q = s.quota()
        return q.read(s.data().root(config, 'root') / 'quota')['ids'].get(q.outputs_key(owner, project))
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _archive_has_quota(config, base):
    with contextlib.suppress(OSError, ValueError, TypeError):
        quota = s.read_json(d.root(config, 'root') / 'samples' / 'quota.json')
        dev = os.stat(base).st_dev
        for fs in (quota or {}).get('filesystems') or ():
            if isinstance(fs, dict) and fs.get('quota') is True:
                for mp in fs.get('mountPoints') or ():
                    with contextlib.suppress(OSError):
                        if os.stat(mp).st_dev == dev:
                            return True
    return False


def _untag_tree(path):
    with contextlib.suppress(OSError, ValueError):
        s.quota().tag_tree(path, 0, inherit=False)


def _tag_archive_tree(config, owner, project, pending, base, ctx):
    q, key = s.quota(), s.quota().outputs_key(owner, project)
    if ctx['tag_fn'] is not None:
        val = ctx['tag_fn'](config, key, pending)
        if val is None:
            raise ValueError('归档盘无法标记项目用量，保留原目录。')
        return val
    try:
        val = q.allocate(q.folder(config), [key])[key]
        counts = q.tag_tree(pending, val)
    except OSError as err:
        if err.errno in q.UNSUPPORTED and not _archive_has_quota(config, base):
            return val
        raise ValueError(f'归档盘无法标记项目用量，保留原目录：{err}') from None
    except Exception as err:
        raise ValueError(f'归档盘无法标记项目用量，保留原目录：{err}') from None
    if counts.get('errors'):
        raise ValueError('归档盘标记项目用量出现错误，保留原目录。')
    return val


def _remove_staging_tree(pending, cold_dev):
    if not os.path.lexists(pending):
        return
    s.private_dir(pending, same_disk_as=pending.parent)
    with s.directory(pending) as root_fd:
        if os.fstat(root_fd).st_dev != cold_dev:
            raise ValueError('暂存目录跨盘，保留现场。')
        def clear(fd):
            with os.scandir(fd) as entries:
                items = list(entries)
            for item in items:
                info = item.stat(follow_symlinks=False)
                if info.st_dev != cold_dev:
                    raise ValueError('暂存目录包含跨盘对象，保留现场。')
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(item.name, d.DIR_FLAGS, dir_fd=fd)
                    try:
                        if os.fstat(child).st_dev != cold_dev:
                            raise ValueError('暂存子目录跨盘，保留现场。')
                        clear(child)
                    finally:
                        os.close(child)
                    os.rmdir(item.name, dir_fd=fd)
                else:
                    os.unlink(item.name, dir_fd=fd)
        clear(root_fd)
    os.rmdir(pending)


def _load_db(config):
    jobs, unit_to_job, job_to_units = {}, {}, {}
    with contextlib.closing(sqlite3.connect(Path(config['database']).as_uri() + '?mode=ro', uri=True)) as db:
        cols = {row[1] for row in db.execute('PRAGMA table_info(jobs)')}
        id_col, fin_col = ('id' if 'id' in cols else 'NULL'), ('finished_at' if 'finished_at' in cols else 'NULL')
        for nid, jid, state, fin in db.execute(f'SELECT {id_col}, submit_key, state, {fin_col} FROM jobs'):
            jobs[jid] = {'id': nid, 'state': state, 'finished_at': fin}
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'attempts' in tables and 'id' in cols:
            for unit, jid in db.execute('SELECT a.unit_name, j.submit_key FROM attempts a JOIN jobs j ON j.id=a.job_id'):
                if unit:
                    norm = probe.normalize_unit(unit)
                    unit_to_job[norm] = jid
                    job_to_units.setdefault(jid, set()).add(norm)
    return jobs, unit_to_job, job_to_units


def _fast_ex_check(config, root, jid, key, now, pressure):
    """Fast DB and active-job argv check inside EX lock, avoiding /proc and full-node scans."""
    with contextlib.closing(sqlite3.connect(Path(config['database']).as_uri() + '?mode=ro', uri=True)) as db:
        cols = {row[1] for row in db.execute('PRAGMA table_info(jobs)')}
        fin_col = 'finished_at' if 'finished_at' in cols else 'NULL'
        row = db.execute(f'SELECT state, {fin_col} FROM jobs WHERE submit_key = ?', (jid,)).fetchone()
        if row is None:
            return '调度器中无该任务记录'
        state, fin = row
        if state == 'LOST':
            return '任务状态为 LOST，保留原目录'
        if state not in DONE_ELIGIBLE:
            return f'任务尚未结束（{state}）'
        if not _valid_finished(fin, now):
            return '任务结束时间缺失或无效'
        if now - fin < (PRESSURE_AGE if pressure else NORMAL_AGE):
            return '未满保留时间阈值'
        placeholders = ','.join('?' for _ in DONE_ALL)
        active = [r[0] for r in db.execute(f'SELECT submit_key FROM jobs WHERE state NOT IN ({placeholders})', DONE_ALL)]
    for other in active:
        if other != jid and s.JOB_ID.fullmatch(other):
            with contextlib.suppress(OSError, ValueError, TypeError):
                spec = s.read_json(root / 'jobs' / f'{other}.json')
                if isinstance(spec, dict) and probe.argv_references(spec.get('argv'), jid, key):
                    return f'等待或启动中的任务 {other[:8]} 参数明确引用了该输出'
    return None


def _scan_proc(root, archive_projects, unit_to_job, job_specs, terminal_specs, ctx):
    return probe.scan_processes(
        root / 'outputs' if (root / 'outputs').exists() else None, archive_projects,
        proc_root=ctx['proc_root'], unit_to_job=unit_to_job, job_specs=job_specs, terminal_specs=terminal_specs,
        outputs_mount_id=ctx['outputs_mount_id'], archive_mount_id=ctx['archive_mount_id'],
    )


@contextlib.contextmanager
def _acquire_ex_lock(config, ctx, *, deadline=None):
    """Retry outside the lock up to lock_wait_seconds when io_lock is contended."""
    wait_end = ctx['monotonic']() + ctx['lock_wait_seconds']
    if deadline is not None:
        wait_end = min(wait_end, deadline)
    step = 0.05
    with contextlib.ExitStack() as stack:
        while True:
            try:
                stack.enter_context(store.io_lock(config, exclusive=True))
                break
            except BlockingIOError:
                rem = wait_end - ctx['monotonic']()
                if rem <= 0:
                    raise
                ctx['sleep'](min(step, rem))
                step = min(0.2, step * 1.5)
        yield


def _inspect_node(config, root, archive_projects, ctx, *, cache=None):
    """Refresh DB, /proc, trash and systemd, reusing immutable job/terminal specs cached for the round."""
    jobs_db, unit_to_job, job_to_units = _load_db(config)
    trashed_jobs, trash_errors = set(), []
    for record in records(root / '.trash'):
        try:
            row = s.read_json(record)
            if not isinstance(row, dict):
                raise ValueError('回收站记录格式无效')
            if row.get('state') not in ('RESTORED', 'PURGED') and row.get('kind') == 'output':
                if not s.JOB_ID.fullmatch(str(row.get('jobId') or '')):
                    raise ValueError('无效的任务编号')
                trashed_jobs.add(row['jobId'])
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            matched_jid = None
            with contextlib.suppress(OSError):
                m = JOB_ID_FIELD_RE.search(record.read_text(encoding='utf-8', errors='replace'))
                if m:
                    matched_jid = m.group(1)
            if matched_jid:
                trashed_jobs.add(matched_jid)
            trash_errors.append({
                'kind': 'outputArchive', 'state': 'CHECK',
                **({'jobId': matched_jid} if matched_jid else {}),
                'error': f'回收站记录 {record.stem} 无法识别，已跳过对应任务并保留现场。' if matched_jid else f'回收站记录 {record.stem} 无法识别且无法定位任务编号，请核对。',
            })

    if cache is None:
        cache = {'job_specs': {}, 'seen_jobs': set(), 'terminal_specs': {}, 'terminal_exited': set()}
    job_specs, seen_jobs = cache['job_specs'], cache['seen_jobs']
    for path in records(root / 'jobs'):
        if path.stem in seen_jobs:
            continue
        seen_jobs.add(path.stem)
        with contextlib.suppress(OSError, ValueError, TypeError, AttributeError, RecursionError):
            spec = s.read_json(path)
            if isinstance(spec, dict):
                job_specs[path.stem] = spec

    term_cache, term_exited = cache['terminal_specs'], cache['terminal_exited']
    terminal_specs, terminal_sessions = {}, {}
    for path in records(root / 'terminals'):
        tid = path.stem
        if tid in term_exited or any(path.with_suffix(ext).exists() for ext in ('.exit.json', '.void.json')):
            term_exited.add(tid)
            continue
        if tid not in term_cache:
            try:
                spec = s.read_json(path)
                term_cache[tid] = spec if isinstance(spec, dict) else {}
            except (OSError, ValueError, TypeError, AttributeError, RecursionError):
                term_cache[tid] = {}
        terminal_specs[tid] = term_cache[tid]
        try:
            terminal_sessions[tid] = s.read_json(path.with_suffix('.session.json'))
        except FileNotFoundError:
            terminal_sessions[tid] = {}
        except (OSError, ValueError, TypeError, AttributeError, RecursionError):
            terminal_sessions[tid] = {'state': 'UNKNOWN'}

    systemd_units = probe.query_systemd_units(run_fn=ctx['systemd_fn'])
    proc_snap = _scan_proc(root, archive_projects, unit_to_job, job_specs, terminal_specs, ctx)
    pending_specs = {
        jid: job_specs[jid] for jid, info in jobs_db.items()
        if jid in job_specs and info['state'] not in DONE_ALL
        and (info['state'] != 'RUNNING' or not any(u in proc_snap.live_units for u in job_to_units.get(jid, ())))
    }
    for jid, spec in job_specs.items():
        if jid not in jobs_db and not (root / 'jobs' / (jid + '.rejected.json')).exists() and not (root / 'jobs' / (jid + '.canceled.json')).exists():
            pending_specs[jid] = spec

    return {'jobs_db': jobs_db, 'unit_to_job': unit_to_job, 'job_to_units': job_to_units,
            'job_specs': job_specs, 'pending_specs': pending_specs, 'terminal_specs': terminal_specs,
            'terminal_sessions': terminal_sessions, 'trashed_jobs': trashed_jobs, 'trash_errors': trash_errors,
            'systemd_units': systemd_units, 'proc': proc_snap}


def _producer_residual(jid, snap):
    units = set(snap['job_to_units'].get(jid, ())) | ({f'amax-term-{jid}.service'} if jid in snap['terminal_specs'] else set())
    if any(u in snap['proc'].live_units or (snap['systemd_units'] is not None and snap['systemd_units'].get(u) is True) for u in units):
        return True
    if jid in snap['terminal_specs'] and not snap['terminal_specs'][jid].get('interactive'):
        if snap['systemd_units'] is None:
            return snap['terminal_sessions'].get(jid, {}).get('state') not in ('CLOSED', 'EXITED', 'FAILED')
        return snap['systemd_units'].get(f'amax-term-{jid}.service', False) is not False
    return False


def _disk_pressure(root):
    disk = shutil.disk_usage(root)
    return disk, (disk.used / disk.total) if disk.total else 0.0, (disk.total > 0 and disk.used >= PRESSURE_RATIO * disk.total)


def _eligible_reason(jid, owner, key, snap, now, pressure):
    info = snap['jobs_db'].get(jid)
    if info is None:
        return '调度器中无该任务记录'
    if info['state'] == 'LOST':
        return '任务状态为 LOST，保留原目录'
    if info['state'] not in DONE_ELIGIBLE:
        return f'任务尚未结束（{info["state"]}）'
    fin = info.get('finished_at')
    if not _valid_finished(fin, now):
        return '任务结束时间缺失或无效'
    if now - fin < (PRESSURE_AGE if pressure else NORMAL_AGE):
        return '未满保留时间阈值'
    if jid in snap['trashed_jobs']:
        return '存在待恢复的回收站记录'
    if _producer_residual(jid, snap):
        return '任务生产者仍有残留进程或活跃单元'
    for other, spec in snap['pending_specs'].items():
        if other != jid and probe.argv_references(spec.get('argv'), jid, key):
            return f'等待或启动中的任务 {other[:8]} 参数明确引用了该输出'
    return snap['proc'].missing_archive_reason(owner, jid, key)


def _load_progress(tx_dir):
    completed, path = {}, tx_dir / 'progress.jsonl'
    if not path.exists():
        return completed
    with open(path, 'r', encoding='utf-8', errors='replace') as fh:
        for line in fh:
            if line.endswith('\n'):
                with contextlib.suppress(ValueError):
                    rec = json.loads(line)
                    if isinstance(rec, dict) and isinstance(rec.get('r'), str) and rec.get('k') in ('f', 'l', 's'):
                        completed[(rec['k'], rec['r'])] = {'s': rec['s'], 'd': rec['d']}
    return completed


def _write_progress(tx_dir, entries):
    path, tmp = tx_dir / 'progress.jsonl', tx_dir / f'.progress-{uuid.uuid4().hex}.tmp'
    with open(tmp, 'w', encoding='utf-8') as fh:
        for (kind, rel), rec in sorted(entries.items()):
            fh.write(json.dumps({'k': kind, 'r': rel, 's': rec['s'], 'd': rec['d']}, separators=(',', ':')) + '\n')
        fh.flush(); os.fsync(fh.fileno())
    os.replace(tmp, path); sync(tx_dir)


def _append_progress(tx_dir, batch_records):
    if not batch_records:
        return
    payload = ''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in batch_records).encode('utf-8')
    fd = os.open(tx_dir / 'progress.jsonl', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        view = memoryview(payload)
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)


def _cleanup_tx_dir(tx_dir):
    for name in ('tx.json', 'source.json', 'target.json', 'progress.jsonl'):
        (tx_dir / name).unlink(missing_ok=True)
    with contextlib.suppress(OSError):
        os.rmdir(tx_dir)
    sync(tx_dir.parent)


def _mark_check(tx_dir, tx, message):
    tx['state'], tx['error'] = 'CHECK', str(message)[:200]
    _save_tx(tx_dir, tx)
    return {'kind': 'outputArchive', 'jobId': tx['jobId'], 'ownerId': tx.get('ownerId'),
            'project': tx.get('project'), 'state': 'CHECK', 'error': tx['error'],
            'allocBytes': tx.get('allocBytes', tx.get('hotBytes', 0))}


def _archive_trash_status(base, jid, cold):
    """Recognize archive output that the user trashed, purged, or restored during HOLD."""
    best, cold_str = None, str(cold)
    for rec in records(base / '.trash'):
        with contextlib.suppress(OSError, ValueError):
            row = s.read_json(rec)
            if (isinstance(row, dict) and row.get('kind') == 'output' and row.get('jobId') == jid
                    and not row.get('path') and row.get('originalPath') == cold_str
                    and row.get('state') in ('TRASHED', 'PURGED', 'RESTORED')):
                ts = row.get('deletedAt') or 0
                if best is None or ts >= best[0]:
                    best = (ts, row['state'], rec.stem)
    return (best[1], base / '.trash' / (best[2] + '.data')) if best else (None, None)


def _enter_hold(tx_dir, tx, source_m, target_m, entry, swap, cold, base, key, now, ctx):
    if not _verify_public_link(entry, key):
        raise ValueError('工作盘链接指向不符，保留两份。')
    s.private_dir(swap, same_disk_as=tx_dir)
    s.private_dir(cold, same_disk_as=base)
    si, ci = os.stat(swap, follow_symlinks=False), os.stat(cold, follow_symlinks=False)
    if (si.st_dev, si.st_ino) != (source_m['root']['dev'], source_m['root']['ino']) or \
       (ci.st_dev, ci.st_ino) != (target_m['root']['dev'], target_m['root']['ino']):
        raise ValueError('换链后目录身份与清单不符。')
    tx.update(state='HOLD', switchedAt=now, holdUntil=now + ctx['hold_seconds'],
              rootCtimeHot=si.st_ctime_ns, rootMtimeHot=si.st_mtime_ns, rootCtimeCold=ci.st_ctime_ns)
    _save_tx(tx_dir, tx)


def _held_source(source_m, tx):
    # XFS also updates a directory's mtime when an exchange moves it to another parent; ext4 only updates ctime.
    root = source_m['root']
    return {**source_m, 'root': {**root, 'mtime_ns': tx.get('rootMtimeHot', root['mtime_ns'])}}


def _revert_prepared(tx_dir, tx, swap, pending, *, clear_if_missing=False):
    if swap.is_symlink():
        swap.unlink(missing_ok=True); sync(tx_dir)
    if pending.exists() and tx.get('tagStartedAt') is not None:
        _untag_tree(pending)
    tx['state'] = 'COPYING'
    tx.pop('tagStartedAt', None)
    (tx_dir / 'target.json').unlink(missing_ok=True)
    if clear_if_missing and not pending.exists():
        (tx_dir / 'progress.jsonl').unlink(missing_ok=True)
        tx.pop('partial', None)
    _save_tx(tx_dir, tx)


def _probe_entry(entry, root, snap, now, ctx, *, expected_pid=None, check_leases=True):
    with s.directory(s.private_dir(entry, same_disk_as=root)) as h_fd:
        m = scan_tree(h_fd, expected_projid=expected_pid)
        if _entry_count(m) == 0:
            return m, 'SKIPPED', '空输出目录'
        if m['maxCtimeNs'] > int((now - ctx['settle_seconds']) * 1e9):
            return m, 'SKIPPED', '目录最近刚发生变动，延后处理'
        if snap['proc'].blocks_tree(tree_inodes(m)):
            return m, 'SKIPPED', '进程正在访问该输出目录或文件'
        if check_leases:
            try:
                if verify_tree(h_fd, m, lease_fn=ctx['lease_fn']) is None:
                    return m, 'SKIPPED', '输出文件存在活跃写者或可写共享映射'
            except probe.LeaseUnavailableError as err:
                return m, 'DEFERRED', str(err)[:200]
        return m, None, None


def _run_gc(config, root, base, tx_dir, tx, snap, deadline, ctx, *, resuming=False):
    """Lease-guarded verification and continuous batched unlink of the held source copy."""
    jid, owner, project = tx['jobId'], tx['ownerId'], tx['project']
    key = store.relative(owner, project, jid)
    entry, swap, cold = root / 'outputs' / jid, tx_dir / 'swap', base / 'projects' / key
    row_base = {'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project}
    if resuming and not os.path.lexists(swap):
        _cleanup_tx_dir(tx_dir)
        return {**row_base, 'state': 'RELEASED', 'releasedBytes': tx.get('hotBytes', 0)}
    try:
        source_m, target_m = s.read_json(tx_dir / 'source.json'), s.read_json(tx_dir / 'target.json')
    except (OSError, ValueError):
        return _mark_check(tx_dir, tx, '缺少有效迁移清单，保留两份。')

    trash_state, trash_payload = _archive_trash_status(base, jid, cold)
    verify_dir, allow_cold_ctime_any, require_link = None, False, True
    if _verify_public_link(entry, key) and cold.exists() and not cold.is_symlink():
        verify_dir, allow_cold_ctime_any = cold, (trash_state == 'RESTORED')
    elif not os.path.lexists(entry) and not os.path.lexists(cold):
        if trash_state == 'TRASHED' and trash_payload.exists() and not trash_payload.is_symlink():
            verify_dir, allow_cold_ctime_any, require_link = trash_payload, True, False
        elif trash_state == 'PURGED' and not os.path.lexists(trash_payload):
            verify_dir, require_link = None, False
        else:
            return _mark_check(tx_dir, tx, '工作盘链接与归档副本缺失且无有效回收站记录，保留旧副本。')
    else:
        return _mark_check(tx_dir, tx, '工作盘链接或归档副本状态异常，保留两份。')

    now = ctx['clock']()
    verify_cold_files = (verify_dir is not None)
    try:
        s.private_dir(swap, same_disk_as=tx_dir)
        if verify_dir is not None:
            s.private_dir(verify_dir, same_disk_as=base)
        with s.directory(swap) as o_fd:
            o_live = verify_tree(o_fd, _held_source(source_m, tx), allowed_root_ctime_ns=tx.get('rootCtimeHot'), partial_ok=resuming, lease_fn=ctx['lease_fn'])
            if o_live is None:
                return _mark_check(tx_dir, tx, '旧副本存在活跃写者，保留两份。')
            o_inodes = tree_inodes(o_live)
            fresh_proc = _scan_proc(root, base / 'projects', snap['unit_to_job'], snap['job_specs'], snap['terminal_specs'], ctx)
            if fresh_proc.has_write_map(o_inodes):
                return _mark_check(tx_dir, tx, '旧副本存在可写共享映射，保留两份。')
            if fresh_proc.blocks_tree(o_inodes):
                return {**row_base, 'state': 'HOLD', 'reason': '仍有进程打开旧目录或只读引用，延后清理。', 'allocBytes': tx.get('allocBytes', tx.get('hotBytes', 0))}
        if verify_dir is not None:
            with s.directory(verify_dir) as f_fd:
                f_root = os.fstat(f_fd)
                if (f_root.st_dev, f_root.st_ino) != (target_m['root']['dev'], target_m['root']['ino']):
                    return _mark_check(tx_dir, tx, '归档目录身份与清单不符，保留两份。')
                try:
                    verify_tree(f_fd, target_m, allowed_root_ctime_ns=tx.get('rootCtimeCold'),
                                allow_root_ctime_any=allow_cold_ctime_any, partial_ok=False)
                except SourceChangedError:
                    if trash_state == 'TRASHED':
                        return _mark_check(tx_dir, tx, '回收站归档副本与清单不符，保留旧副本。')
                    # User modified the live archive while the old copy stayed intact; extend HOLD to 7 days instead of marking CHECK.
                    extended_until = (tx.get('switchedAt') or now) + ctx['extended_hold_seconds']
                    if now < extended_until:
                        tx['holdUntil'] = extended_until
                        tx['coldChanged'] = True
                        if not resuming:
                            tx['state'] = 'HOLD'
                        _save_tx(tx_dir, tx)
                        return {**row_base, 'state': 'HOLD', 'reason': '归档目录已有用户改动，旧副本延长保留至换链后 7 天。',
                                'allocBytes': tx.get('allocBytes', tx.get('hotBytes', 0))}
                    verify_cold_files = False
    except (OSError, ValueError, probe.LeaseUnavailableError) as err:
        return _mark_check(tx_dir, tx, err)

    if tx.get('state') != 'GC':
        tx['state'], tx['gcStartedAt'] = 'GC', ctx['clock']()
        _save_tx(tx_dir, tx)

    work = ([('f', r) for r in sorted(o_live['files'])]
            + [('l', r) for r in sorted(o_live['links'])]
            + [('s', r) for r in sorted(o_live['sockets'])])
    idx = 0
    while idx < len(work):
        if deadline is not None and ctx['monotonic']() >= deadline:
            return {**row_base, 'state': 'GC', 'reason': '达到本轮时间预算，下轮继续清理。'}
        yielded = False
        try:
            with _acquire_ex_lock(config, ctx, deadline=deadline):
                ex_deadline = ctx['monotonic']() + ctx['gc_ex_budget']
                if require_link and not _verify_public_link(entry, key):
                    return _mark_check(tx_dir, tx, '清理期间输出链接变化，保留剩余旧副本。')
                with s.directory(swap) as o_fd, (s.directory(verify_dir) if verify_dir is not None else contextlib.nullcontext(None)) as f_fd:
                    if os.fstat(o_fd).st_ino != source_m['root']['ino'] or (f_fd is not None and os.fstat(f_fd).st_ino != target_m['root']['ino']):
                        return _mark_check(tx_dir, tx, '清理期间目录身份变化，保留剩余旧副本。')
                    end_idx = min(len(work), idx + GC_BATCH_SIZE)
                    while idx < end_idx:
                        if ctx['monotonic']() > ex_deadline:
                            yielded = True; break
                        kind, rel = work[idx]
                        try:
                            with _open_rel_parent(o_fd, rel) as (op, on), \
                                    (_open_rel_parent(f_fd, rel) if (f_fd is not None and verify_cold_files) else contextlib.nullcontext((None, None))) as (fp, fn):
                                if kind == 'f':
                                    s_fd = _open_readonly(on, op)
                                    try:
                                        with ctx['lease_fn'](s_fd) as lease:
                                            si = os.fstat(s_fd)
                                            if not stat.S_ISREG(si.st_mode) or not _same_file(_file_meta(si), source_m['files'][rel]):
                                                return _mark_check(tx_dir, tx, f'旧文件已变化，停止清理：{rel}')
                                            if verify_cold_files and f_fd is not None:
                                                d_fd = _open_readonly(fn, fp)
                                                try:
                                                    di = os.fstat(d_fd)
                                                    if not stat.S_ISREG(di.st_mode) or not _same_file(_file_meta(di), target_m['files'][rel]):
                                                        return _mark_check(tx_dir, tx, f'归档文件不一致，停止清理：{rel}')
                                                finally:
                                                    os.close(d_fd)
                                            if not lease.intact():
                                                return _mark_check(tx_dir, tx, f'删除前租约被打断，保留两份：{rel}')
                                            _emit(ctx, 'before_gc_unlink', jid, {'rel': rel})
                                            os.unlink(on, dir_fd=op)
                                            _emit(ctx, 'after_gc_unlink', jid, {'rel': rel})
                                    finally:
                                        os.close(s_fd)
                                else:
                                    si = os.stat(on, dir_fd=op, follow_symlinks=False)
                                    is_link = (kind == 'l')
                                    ok_src = (stat.S_ISLNK(si.st_mode) and _same_link(_link_meta(si, os.readlink(on, dir_fd=op)), source_m['links'][rel])) if is_link \
                                        else (stat.S_ISSOCK(si.st_mode) and _same_sock(_sock_meta(si), source_m['sockets'][rel]))
                                    if not ok_src:
                                        return _mark_check(tx_dir, tx, f'旧条目已变化，停止清理：{rel}')
                                    if verify_cold_files and f_fd is not None:
                                        di = os.stat(fn, dir_fd=fp, follow_symlinks=False)
                                        ok_dst = (stat.S_ISLNK(di.st_mode) and _same_link(_link_meta(di, os.readlink(fn, dir_fd=fp)), target_m['links'][rel])) if is_link \
                                            else (stat.S_ISSOCK(di.st_mode) and _same_sock(_sock_meta(di), target_m['sockets'][rel]))
                                        if not ok_dst:
                                            return _mark_check(tx_dir, tx, f'归档条目不一致，停止清理：{rel}')
                                    os.unlink(on, dir_fd=op)
                        except (OSError, ValueError, probe.LeaseBusyError, probe.LeaseUnavailableError) as err:
                            return _mark_check(tx_dir, tx, err)
                        idx += 1
        except BlockingIOError:
            return {**row_base, 'state': 'GC', 'reason': '输出锁持续忙，延后继续清理。'}
        if idx < len(work):
            # Release EX lock briefly so waiting requests proceed, then continue remaining batches in this round.
            ctx['sleep'](0.05 if yielded else 0.01)

    try:
        with _acquire_ex_lock(config, ctx, deadline=deadline):
            if require_link and not _verify_public_link(entry, key):
                return _mark_check(tx_dir, tx, '清理目录前链接变化，保留两份。')
            with s.directory(swap) as o_fd:
                for rel in sorted(o_live['dirs'], key=lambda p: (-p.count('/'), p)):
                    with _open_rel_parent(o_fd, rel) as (parent_fd, name):
                        child = os.open(name, d.DIR_FLAGS, dir_fd=parent_fd)
                        try:
                            if not _same_dir(_dir_meta(os.fstat(child)), source_m['dirs'][rel], allow_time_change=True) or os.listdir(child):
                                return _mark_check(tx_dir, tx, f'旧子目录异常或有清单外文件：{rel}')
                        finally:
                            os.close(child)
                        os.rmdir(name, dir_fd=parent_fd)
                if os.listdir(o_fd):
                    return _mark_check(tx_dir, tx, '旧目录根出现清单外文件，保留现场。')
            with s.directory(tx_dir) as t_fd:
                os.rmdir('swap', dir_fd=t_fd); os.fsync(t_fd)
            _cleanup_tx_dir(tx_dir)
    except BlockingIOError:
        return {**row_base, 'state': 'GC', 'reason': '输出锁持续忙，延后完成目录清理。'}
    except (OSError, ValueError) as err:
        return _mark_check(tx_dir, tx, err)
    return {**row_base, 'state': 'RELEASED', 'releasedBytes': tx.get('hotBytes', 0)}


def recover(config, root, base, snap, deadline, ctx):
    notices, blocked = [], set()
    switches = root / '.output-switch'
    if not switches.exists():
        return notices, blocked
    s.private_dir(switches, same_disk_as=root)
    for item in sorted(switches.iterdir(), key=lambda p: p.name):
        if item.name != V3 and s.JOB_ID.fullmatch(item.name):
            blocked.add(item.name)
            notices.append({'kind': 'outputArchive', 'jobId': item.name, 'state': 'CHECK', 'error': '发现旧版未整理切换目录，请人工核对后再清理。'})
    v3_dir = switches / V3
    if not v3_dir.exists():
        return notices, blocked
    s.private_dir(v3_dir, same_disk_as=switches)
    now = ctx['clock']()

    for tx_dir in sorted(v3_dir.iterdir(), key=lambda p: p.name):
        jid = tx_dir.name
        if not s.JOB_ID.fullmatch(jid):
            continue
        try:
            s.private_dir(tx_dir, same_disk_as=v3_dir)
            tx = s.read_json(tx_dir / 'tx.json')
            if not isinstance(tx, dict) or tx.get('version') != 3 or tx.get('jobId') != jid:
                raise ValueError('迁移记录格式无效。')
            owner, project = tx.get('ownerId'), tx.get('project')
            key = store.relative(owner, project, jid)
        except (OSError, ValueError, TypeError) as err:
            blocked.add(jid)
            notices.append({'kind': 'outputArchive', 'jobId': jid, 'state': 'CHECK', 'error': str(err)[:200]})
            continue

        state, entry = tx.get('state'), root / 'outputs' / jid
        cold, swap, pending = base / 'projects' / key, tx_dir / 'swap', base / '.incoming' / V3 / jid

        if state == 'CHECK':
            blocked.add(jid)
            notices.append({'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project,
                            'state': 'CHECK', 'error': tx.get('error', '请人工核对两份输出。'),
                            'allocBytes': tx.get('allocBytes', tx.get('hotBytes', 0))})
        elif state == 'COPYING':
            if os.path.lexists(cold) or entry.is_symlink():
                blocked.add(jid); notices.append(_mark_check(tx_dir, tx, '迁移状态与磁盘入口不符，保留现场请核对。'))
        elif state == 'PREPARED':
            if entry.is_symlink():
                blocked.add(jid)
                try:
                    source_m, target_m = s.read_json(tx_dir / 'source.json'), s.read_json(tx_dir / 'target.json')
                    sync(entry.parent); sync(tx_dir)
                    _enter_hold(tx_dir, tx, source_m, target_m, entry, swap, cold, base, key, now, ctx)
                    notices.append({'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project,
                                    'state': 'HOLD', 'allocBytes': tx.get('allocBytes', tx.get('hotBytes', 0))})
                except (OSError, ValueError, KeyError) as err:
                    notices.append(_mark_check(tx_dir, tx, err))
            elif os.path.lexists(cold):
                blocked.add(jid); notices.append(_mark_check(tx_dir, tx, '归档目录已公开但工作盘未切换，保留两份请核对。'))
            else:
                _revert_prepared(tx_dir, tx, swap, pending, clear_if_missing=True)
        elif state == 'HOLD':
            blocked.add(jid)
            if now < tx.get('holdUntil', float('inf')):
                if not swap.is_dir() or swap.is_symlink():
                    notices.append(_mark_check(tx_dir, tx, '保留期内旧副本异常，保留现场。'))
                elif not (_verify_public_link(entry, key) and cold.is_dir() and not cold.is_symlink()):
                    t_state, t_payload = _archive_trash_status(base, jid, cold)
                    valid_del = (not os.path.lexists(entry) and not os.path.lexists(cold) and (
                        (t_state == 'TRASHED' and t_payload.is_dir() and not t_payload.is_symlink())
                        or (t_state == 'PURGED' and not os.path.lexists(t_payload))))
                    if not valid_del:
                        notices.append(_mark_check(tx_dir, tx, '保留期内目录状态异常，保留两份。'))
            else:
                res = _run_gc(config, root, base, tx_dir, tx, snap, deadline, ctx, resuming=False)
                if res is not None:
                    notices.append(res)
        elif state == 'GC':
            blocked.add(jid)
            if now >= tx.get('holdUntil', 0):
                res = _run_gc(config, root, base, tx_dir, tx, snap, deadline, ctx, resuming=True)
                if res is not None:
                    notices.append(res)
        else:
            blocked.add(jid); notices.append(_mark_check(tx_dir, tx, f'未知迁移状态：{state}'))
    return notices, blocked


def _reconcile_staging(tx_dir, pending, cold_dev, source_m, tx, now):
    if os.path.lexists(pending):
        s.private_dir(pending, same_disk_as=pending.parent)
    if (not isinstance(tx, dict) or tx.get('version') != 3 or not isinstance(tx.get('leaseCheckedAt'), (int, float))
            or tx['leaseCheckedAt'] > now or tx.get('hotDev') != source_m['root']['dev'] or tx.get('coldDev') != cold_dev):
        _remove_staging_tree(pending, cold_dev)
        return {}, None
    if not pending.exists():
        return {}, None

    raw_progress, valid, valid_partial = _load_progress(tx_dir), {}, None
    sec_map = {'f': ('files', _same_file), 'l': ('links', _same_link), 's': ('sockets', _same_sock)}
    with s.directory(pending) as p_fd:
        def staged_ok(kind, rel, expected_dst):
            # Private staging is archiver-only and project quota tagging updates ctime, so match without ctime.
            with contextlib.suppress(OSError, ValueError):
                with _open_rel_parent(p_fd, rel) as (parent_fd, name):
                    info = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
                    if info.st_dev != cold_dev or info.st_nlink != 1:
                        return False
                    if kind == 'f':
                        return stat.S_ISREG(info.st_mode) and _same_staged_file(_file_meta(info), expected_dst)
                    if kind == 'l':
                        return stat.S_ISLNK(info.st_mode) and _same_staged_link(_link_meta(info, os.readlink(name, dir_fd=parent_fd)), expected_dst)
                    return stat.S_ISSOCK(info.st_mode) and _same_staged_sock(_sock_meta(info), expected_dst)
            return False

        for (kind, rel), rec in raw_progress.items():
            sec, cmp_fn = sec_map[kind]
            src_cur = source_m.get(sec, {}).get(rel)
            if src_cur is not None and cmp_fn(rec.get('s', {}), src_cur) and staged_ok(kind, rel, rec.get('d', {})):
                valid[(kind, rel)] = rec

        partial = tx.get('partial')
        if isinstance(partial, dict) and partial.get('rel') in source_m['files'] and ('f', partial['rel']) not in valid:
            rel, off = partial['rel'], partial.get('offset')
            if type(off) is int and 0 < off < source_m['files'][rel]['size'] and _same_file(partial.get('src', {}), source_m['files'][rel]) and staged_ok('f', rel, partial.get('dst', {})):
                valid_partial = partial

        keep_rels = {rel for _, rel in valid} | ({valid_partial['rel']} if valid_partial else set())
        def prune(fd, prefix):
            with os.scandir(fd) as entries:
                items = list(entries)
            for item in items:
                rel = f'{prefix}/{item.name}' if prefix else item.name
                if stat.S_ISDIR(item.stat(follow_symlinks=False).st_mode):
                    child = os.open(item.name, d.DIR_FLAGS, dir_fd=fd)
                    try:
                        prune(child, rel)
                    finally:
                        os.close(child)
                    if rel not in source_m['dirs']:
                        with contextlib.suppress(OSError):
                            os.rmdir(item.name, dir_fd=fd)
                elif rel not in keep_rels:
                    os.unlink(item.name, dir_fd=fd)
        prune(p_fd, '')
    return valid, valid_partial


def _copy_files(config, entry, pending, tx_dir, tx, source_m, completed, rate_ctrl, deadline, ctx):
    """Copy files, symlinks, and sockets with batched fsync and append-only progress.jsonl."""
    jid, partial = tx['jobId'], tx.get('partial')
    batch_records, batch_files_to_sync, batch_dirs = [], [], set()
    batch_bytes, batch_start = 0, ctx['monotonic']()

    def each_batch_file(p_fd, action):
        cur_p, cur_fd = None, None
        try:
            for rel in batch_files_to_sync:
                parent_rel, name = rel.rsplit('/', 1) if '/' in rel else ('', rel)
                if parent_rel != cur_p:
                    if cur_fd is not None:
                        os.close(cur_fd)
                    cur_p = parent_rel
                    if parent_rel == '':
                        cur_fd = os.dup(p_fd)
                    else:
                        with _open_rel_parent(p_fd, rel) as (dp, _):
                            cur_fd = os.dup(dp)
                fd = _open_readonly(name, cur_fd)
                try:
                    action(fd)
                finally:
                    os.close(fd)
        finally:
            if cur_fd is not None:
                os.close(cur_fd)

    def flush_batch(p_fd):
        nonlocal batch_bytes, batch_start
        if not batch_records:
            return
        # Start writing the whole batch first: fsync alone, file by file, costs one journal commit each on a hard disk.
        if hasattr(os, 'posix_fadvise'):
            each_batch_file(p_fd, lambda fd: os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED))
        each_batch_file(p_fd, os.fsync)
        for drel in sorted(batch_dirs):
            if drel == '':
                os.fsync(p_fd)
            else:
                with _open_rel_parent(p_fd, drel) as (dp, dn):
                    dfd = os.open(dn, d.DIR_FLAGS, dir_fd=dp)
                    try:
                        os.fsync(dfd)
                    finally:
                        os.close(dfd)
        _emit(ctx, 'after_file_fsync_before_tx_commit', jid, {
            'rel': batch_records[-1]['r'], 'rels': [r['r'] for r in batch_records], 'count': len(batch_records),
        })
        _append_progress(tx_dir, batch_records)
        for rec in batch_records:
            completed[(rec['k'], rec['r'])] = {'s': rec['s'], 'd': rec['d']}
        batch_records.clear(); batch_files_to_sync.clear(); batch_dirs.clear()
        batch_bytes, batch_start = 0, ctx['monotonic']()

    def maybe_flush(p_fd):
        bf = ctx['batch_files']
        if batch_bytes >= ctx['batch_bytes'] or (ctx['monotonic']() - batch_start) >= ctx['batch_seconds'] or (bf is not None and len(batch_records) >= bf):
            flush_batch(p_fd)

    with s.directory(entry) as h_fd, s.directory(pending) as p_fd:
        for rel in sorted(source_m['dirs']):
            with _open_rel_parent(p_fd, rel, create=True) as (pf, name):
                with contextlib.suppress(FileExistsError):
                    os.mkdir(name, 0o700, dir_fd=pf)

        cached_p, cached_sp, cached_dp = None, None, None
        try:
            for rel in sorted(source_m['files']):
                if ('f', rel) in completed:
                    continue
                expected = source_m['files'][rel]
                resume_off = partial['offset'] if isinstance(partial, dict) and partial.get('rel') == rel else 0
                parent_rel, fname = rel.rsplit('/', 1) if '/' in rel else ('', rel)
                if parent_rel != cached_p:
                    for fd in (cached_sp, cached_dp):
                        if fd is not None:
                            os.close(fd)
                    cached_p = parent_rel
                    if parent_rel == '':
                        cached_sp, cached_dp = os.dup(h_fd), os.dup(p_fd)
                    else:
                        with _open_rel_parent(h_fd, rel) as (sp, _), _open_rel_parent(p_fd, rel, create=True) as (dp, _):
                            cached_sp, cached_dp = os.dup(sp), os.dup(dp)

                src_fd = _open_readonly(fname, cached_sp)
                try:
                    pre = os.fstat(src_fd)
                    if not stat.S_ISREG(pre.st_mode) or not _same_file(_file_meta(pre), expected):
                        raise SourceChangedError(f'读取前源文件变化：{rel}')
                    if resume_off > 0:
                        dst_fd = os.open(fname, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=cached_dp)
                        os.ftruncate(dst_fd, resume_off); os.lseek(dst_fd, resume_off, os.SEEK_SET); os.lseek(src_fd, resume_off, os.SEEK_SET)
                    else:
                        with contextlib.suppress(FileNotFoundError):
                            os.unlink(fname, dir_fd=cached_dp)
                        dst_fd = os.open(fname, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=cached_dp)
                    offset, paused = resume_off, False
                    try:
                        while True:
                            if deadline is not None and ctx['monotonic']() >= deadline:
                                paused = True; break
                            t0 = ctx['monotonic']()
                            chunk = os.read(src_fd, CHUNK_BYTES)
                            if not chunk:
                                break
                            view = memoryview(chunk)
                            while view:
                                view = view[os.write(dst_fd, view):]
                            offset += len(chunk); batch_bytes += len(chunk)
                            if not rate_ctrl.pace(len(chunk), ctx['monotonic']() - t0, deadline=deadline):
                                paused = True; break
                        if paused:
                            os.fsync(dst_fd); os.fsync(cached_dp)
                            dst_partial = _file_meta(os.fstat(dst_fd))
                            flush_batch(p_fd)
                            if 0 < offset < expected['size']:
                                tx['partial'] = {'rel': rel, 'offset': offset, 'src': expected, 'dst': dst_partial}
                                _save_tx(tx_dir, tx)
                            elif offset == 0:
                                with contextlib.suppress(FileNotFoundError):
                                    os.unlink(fname, dir_fd=cached_dp)
                            return 'PAUSED'
                        if offset != expected['size'] or not _same_file(_file_meta(os.fstat(src_fd)), expected):
                            with contextlib.suppress(FileNotFoundError):
                                os.unlink(fname, dir_fd=cached_dp)
                            raise SourceChangedError(f'复制期间源文件变化：{rel}')
                        copy_metadata(src_fd, dst_fd)
                        _emit(ctx, 'after_file_copy_before_fsync', jid, {'rel': rel})
                        dst_meta = _file_meta(os.fstat(dst_fd))
                    finally:
                        os.close(dst_fd)
                finally:
                    os.close(src_fd)
                if partial is not None:
                    tx['partial'] = None; partial = None; _save_tx(tx_dir, tx)
                batch_records.append({'k': 'f', 'r': rel, 's': expected, 'd': dst_meta})
                batch_files_to_sync.append(rel); batch_dirs.add(parent_rel)
                maybe_flush(p_fd)
        finally:
            for fd in (cached_sp, cached_dp):
                if fd is not None:
                    os.close(fd)

        for kind, sec in (('l', 'links'), ('s', 'sockets')):
            for rel in sorted(source_m.get(sec, {})):
                if (kind, rel) in completed:
                    continue
                expected = source_m[sec][rel]
                parent_rel = rel.rsplit('/', 1)[0] if '/' in rel else ''
                with _open_rel_parent(p_fd, rel, create=True) as (dp, dn):
                    with contextlib.suppress(FileNotFoundError):
                        os.unlink(dn, dir_fd=dp)
                    if kind == 'l':
                        os.symlink(expected['target'], dn, dir_fd=dp)
                        with contextlib.suppress(OSError, NotImplementedError):
                            os.utime(dn, ns=(expected['atime_ns'], expected['mtime_ns']), dir_fd=dp, follow_symlinks=False)
                        dst_meta = _link_meta(os.stat(dn, dir_fd=dp, follow_symlinks=False), expected['target'])
                    else:
                        _create_socket(dp, dn, expected['mode'])
                        dst_meta = _sock_meta(os.stat(dn, dir_fd=dp, follow_symlinks=False))
                batch_records.append({'k': kind, 'r': rel, 's': expected, 'd': dst_meta})
                batch_dirs.add(parent_rel)
                maybe_flush(p_fd)

        flush_batch(p_fd)
        for rel in sorted(source_m['dirs'], key=lambda p: (-p.count('/'), p)):
            with _open_rel_parent(h_fd, rel) as (sp, sn), _open_rel_parent(p_fd, rel) as (dp, dn):
                sd, dd = os.open(sn, d.DIR_FLAGS, dir_fd=sp), os.open(dn, d.DIR_FLAGS, dir_fd=dp)
                try:
                    copy_metadata(sd, dd); os.fsync(dd)
                finally:
                    os.close(dd); os.close(sd)
        copy_metadata(h_fd, p_fd); os.fsync(p_fd)
    return 'DONE'


def migrate(config, root, base, entry, key, snap, cache, rate_ctrl, deadline, ctx):
    owner, project, jid = key.parts
    row_base = {'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project}
    expected_pid = _expected_projid(config, owner, project)

    for attempt in range(2):
        now = ctx['clock']()
        try:
            source_m, st, reason = _probe_entry(entry, root, snap, now, ctx, expected_pid=expected_pid)
        except SkipEntryError as err:
            return {**row_base, 'state': 'SKIPPED', 'reason': str(err)[:200]}
        if st is not None:
            return {**row_base, 'state': st, 'allocBytes': source_m['allocBytes'], ('error' if st == 'DEFERRED' else 'reason'): reason}

        history = store.content(config, True)
        v3_staging = s.private_dir(s.private_dir(base / '.incoming', create=True, same_disk_as=base) / V3, create=True, same_disk_as=base)
        v3_switches = s.private_dir(s.private_dir(root / '.output-switch', create=True, same_disk_as=root) / V3, create=True, same_disk_as=root)
        tx_dir, pending, cold_dev = v3_switches / jid, v3_staging / jid, os.stat(v3_staging).st_dev

        old_tx = None
        if (tx_dir / 'tx.json').exists():
            with contextlib.suppress(OSError, ValueError):
                old_tx = s.read_json(tx_dir / 'tx.json')
        completed, partial = _reconcile_staging(tx_dir, pending, cold_dev, source_m, old_tx, now)
        remaining = sum(
            max(0, max(m['size'], _alloc_bytes(m)) - (partial['offset'] if isinstance(partial, dict) and partial.get('rel') == rel else 0))
            for rel, m in source_m['files'].items() if ('f', rel) not in completed
        )
        s.require_workspace_space(base, needed=max(1, remaining))
        s.private_dir(pending, create=True, same_disk_as=v3_staging)
        s.private_dir(tx_dir, create=True, same_disk_as=v3_switches)

        file_count = _entry_count(source_m)
        s.atomic_json(tx_dir / 'source.json', source_m)
        if completed or (tx_dir / 'progress.jsonl').exists():
            _write_progress(tx_dir, completed)
        tx = {'version': 3, 'jobId': jid, 'ownerId': owner, 'project': project, 'state': 'COPYING',
              'hotDev': source_m['root']['dev'], 'coldDev': cold_dev, 'hotBytes': source_m['taggedAllocBytes'],
              'logicalBytes': source_m['logicalBytes'], 'allocBytes': source_m['allocBytes'],
              'fileCount': file_count, 'leaseCheckedAt': now, 'partial': partial}
        _save_tx(tx_dir, tx)

        try:
            copy_state = _copy_files(config, entry, pending, tx_dir, tx, source_m, completed, rate_ctrl, deadline, ctx)
        except SourceChangedError:
            if attempt == 0:
                continue
            return {**row_base, 'state': 'SKIPPED', 'allocBytes': source_m['allocBytes'], 'reason': '复制期间输出持续变动，延后处理。'}
        if copy_state == 'PAUSED':
            return {**row_base, 'state': 'PAUSED', 'bytes': source_m['logicalBytes'],
                    'allocBytes': source_m['allocBytes'], 'reason': '达到本轮复制时间预算，保留进度。'}

        # Refresh node state outside EX lock while reusing immutable job/terminal specs cached for this round.
        now = ctx['clock']()
        _, _, pressure = _disk_pressure(root)
        fresh_snap = _inspect_node(config, root, history, ctx, cache=cache)
        skip_reason = _eligible_reason(jid, owner, key, fresh_snap, now, pressure)
        if skip_reason:
            return {**row_base, 'state': 'DEFERRED', 'allocBytes': source_m['allocBytes'], 'reason': skip_reason}
        if fresh_snap['proc'].blocks_tree(tree_inodes(source_m)):
            return {**row_base, 'state': 'DEFERRED', 'allocBytes': source_m['allocBytes'], 'reason': '切换前有进程访问该输出目录或文件。'}
        with s.directory(entry) as h_fd:
            try:
                if verify_tree(h_fd, source_m, lease_fn=ctx['lease_fn']) is None:
                    return {**row_base, 'state': 'SKIPPED', 'allocBytes': source_m['allocBytes'], 'reason': '切换前发现活跃写者。'}
            except SourceChangedError:
                if attempt == 0:
                    continue
                return {**row_base, 'state': 'SKIPPED', 'allocBytes': source_m['allocBytes'], 'reason': '切换前输出持续变动，延后处理。'}

        tx['tagStartedAt'] = ctx['clock']()
        _save_tx(tx_dir, tx)
        try:
            _tag_archive_tree(config, owner, project, pending, base, ctx)
            with s.directory(pending) as p_fd:
                target_m = scan_tree(p_fd)
            if (set(target_m['files']) != set(source_m['files']) or set(target_m['dirs']) != set(source_m['dirs'])
                    or set(target_m['links']) != set(source_m['links']) or set(target_m['sockets']) != set(source_m['sockets'])
                    or any(target_m['files'][r]['size'] != sm['size'] for r, sm in source_m['files'].items())
                    or any(target_m['links'][r]['target'] != lm['target'] for r, lm in source_m['links'].items())):
                raise ValueError('归档暂存清单与源清单不一致，保留原目录。')
        except Exception:
            _untag_tree(pending); tx.pop('tagStartedAt', None); _save_tx(tx_dir, tx)
            raise
        _emit(ctx, 'after_tag_before_prepare', jid, {})

        swap = tx_dir / 'swap'
        if swap.is_symlink():
            swap.unlink()
        elif os.path.lexists(swap):
            return _mark_check(tx_dir, tx, '旧切换目录残留异常条目，保留现场。')
        swap.symlink_to(store.MOUNT / key); sync(tx_dir)
        s.atomic_json(tx_dir / 'target.json', target_m)
        tx['state'] = 'PREPARED'; _save_tx(tx_dir, tx)
        _emit(ctx, 'after_prepare_before_archive_rename', jid, {})

        retry_copy, cold = False, base / 'projects' / key
        try:
            with _acquire_ex_lock(config, ctx, deadline=deadline):
                ex_deadline = ctx['monotonic']() + ctx['ex_budget']
                now = ctx['clock']()
                _, _, pressure = _disk_pressure(root)
                fast_reason = _fast_ex_check(config, root, jid, key, now, pressure)
                if fast_reason:
                    raise SwitchDeferredError(fast_reason)
                with s.directory(s.private_dir(entry, same_disk_as=root)) as h_fd:
                    if verify_tree(h_fd, source_m, lease_fn=ctx['lease_fn'], deadline=ex_deadline, monotonic=ctx['monotonic']) is None:
                        raise SwitchDeferredError('切换前检测到活跃写者。')
                if ctx['monotonic']() > ex_deadline:
                    raise ExBudgetExceededError('切换前锁内复核超出时间预算。')

                s.require_workspace_space(base, needed=1)
                with s.directory(v3_staging) as pp, d.parent(history, str(key), create=True) as (fp, fn), \
                        s.directory(entry.parent) as hp, s.directory(tx_dir) as op:
                    rename_at(pp, pending.name, fp, fn, exchange=False)
                    _emit(ctx, 'after_archive_rename_before_parent_fsync', jid, {})
                    os.fsync(fp); os.fsync(pp)
                    _emit(ctx, 'after_archive_parent_fsync_before_exchange', jid, {})
                    rename_at(hp, entry.name, op, 'swap', exchange=True)
                    _emit(ctx, 'after_exchange_before_parent_fsync', jid, {})
                    os.fsync(hp); os.fsync(op)
                    _emit(ctx, 'after_exchange_parent_fsync_before_hold_tx', jid, {})
                    _enter_hold(tx_dir, tx, source_m, target_m, entry, swap, cold, base, key, ctx['clock'](), ctx)
        except ExBudgetExceededError:
            if not os.path.lexists(cold):
                _revert_prepared(tx_dir, tx, swap, pending)
            return {**row_base, 'state': 'SKIPPED', 'fileCount': file_count, 'allocBytes': source_m['allocBytes'],
                    'reason': f'切换前锁内复核超过 {ctx["ex_budget"]:g} 秒预算（共 {file_count} 个文件），跳过本次切换。'}
        except SourceChangedError:
            if not os.path.lexists(cold):
                _revert_prepared(tx_dir, tx, swap, pending)
            retry_copy = True
        except (BlockingIOError, SwitchDeferredError) as err:
            if not os.path.lexists(cold):
                _revert_prepared(tx_dir, tx, swap, pending)
            return {**row_base, 'state': 'BUSY' if type(err) is BlockingIOError else 'DEFERRED',
                    'allocBytes': source_m['allocBytes'], 'reason': str(err) or '输出锁忙，延后切换。'}
        except (OSError, ValueError, RuntimeError) as err:
            if os.path.lexists(cold) or entry.is_symlink():
                return _mark_check(tx_dir, tx, err)
            _revert_prepared(tx_dir, tx, swap, pending)
            return {**row_base, 'state': 'DEFERRED', 'allocBytes': source_m['allocBytes'], 'error': str(err)[:200]}

        if retry_copy:
            if attempt == 0:
                continue
            return {**row_base, 'state': 'SKIPPED', 'allocBytes': source_m['allocBytes'], 'reason': '切换前输出持续变动，延后处理。'}
        try:
            with s.directory(swap) as o_fd:
                if verify_tree(o_fd, _held_source(source_m, tx), allowed_root_ctime_ns=tx.get('rootCtimeHot'), lease_fn=ctx['lease_fn']) is None:
                    return _mark_check(tx_dir, tx, '换链后检测到旧副本仍有写者，保留两份。')
        except (OSError, ValueError, probe.LeaseUnavailableError) as err:
            return _mark_check(tx_dir, tx, err)
        return {**row_base, 'bytes': source_m['logicalBytes'], 'allocBytes': source_m['allocBytes'],
                'fileCount': file_count, 'state': 'ARCHIVED'}
    return {**row_base, 'state': 'SKIPPED', 'reason': '输出持续变动，延后处理。'}


def plan(config, env=None):
    """Strictly read-only dry-run: never creates directories, changes timestamps, or writes state."""
    ctx = _env(env)
    root, now = d.root(config, 'root'), ctx['clock']()
    disk, ratio, pressure = _disk_pressure(root)
    dual_disk, archive_projects = False, None
    if config.get('datasetsRoot'):
        with contextlib.suppress(OSError, ValueError):
            dual_disk = store.separate(root, d.root(config, 'datasetsRoot'))
            base = store.archive(config, create=False)
            if base is not None and (base / 'projects').exists():
                archive_projects = base / 'projects'
    snap = _inspect_node(config, root, archive_projects, ctx)
    items, known_v3 = [], set()
    counts = dict(eligibleCount=0, eligibleAllocBytes=0, eligibleLogicalBytes=0, skippedCount=0,
                  skippedAllocBytes=0, unknownCount=0, holdingCount=0, holdingAllocBytes=0,
                  missingArchiveContainers=len(snap['proc'].missing_archive), unreadableProcesses=snap['proc'].unreadable)
    v3_dir = root / '.output-switch' / V3
    if v3_dir.exists():
        for tx_dir in sorted(v3_dir.iterdir(), key=lambda p: p.name):
            if not s.JOB_ID.fullmatch(tx_dir.name):
                continue
            try:
                tx = s.read_json(tx_dir / 'tx.json')
            except (OSError, ValueError):
                counts['unknownCount'] += 1; known_v3.add(tx_dir.name)
                items.append({'jobId': tx_dir.name, 'action': 'CHECK', 'reason': '迁移记录无法读取'})
                continue
            if tx.get('state') in ('HOLD', 'GC', 'CHECK'):
                known_v3.add(tx_dir.name)
                hb = tx.get('allocBytes', tx.get('hotBytes', 0)) or 0
                if tx['state'] in ('HOLD', 'GC'):
                    counts['holdingCount'] += 1; counts['holdingAllocBytes'] += hb
                items.append({'jobId': tx_dir.name, 'ownerId': tx.get('ownerId'), 'project': tx.get('project'),
                              'action': tx['state'], 'allocBytes': hb, 'reason': tx.get('error') or '保留或清理中'})
    out_dir = root / 'outputs'
    if out_dir.exists():
        try:
            with s.directory(out_dir) as fd:
                names = sorted(os.listdir(fd))
        except OSError:
            names = (); counts['unknownCount'] += 1
        for name in names:
            if not s.JOB_ID.fullmatch(name) or name in known_v3:
                continue
            entry = out_dir / name
            try:
                if entry.is_symlink() or not entry.is_dir():
                    continue
                spec = snap['job_specs'].get(name)
                if not spec:
                    counts['unknownCount'] += 1; items.append({'jobId': name, 'action': 'SKIP', 'reason': '缺少任务元数据'})
                    continue
                owner, project = spec.get('ownerId') or spec['userId'], spec['project']
                key = store.relative(owner, project, name)
                pre_reason = '单盘节点无需归档' if not dual_disk else _eligible_reason(name, owner, key, snap, now, pressure)
                m, _, probe_reason = _probe_entry(entry, root, snap, now, ctx,
                                                  expected_pid=_expected_projid(config, owner, project),
                                                  check_leases=(pre_reason is None))
                reason = pre_reason or probe_reason
                fin = (snap['jobs_db'].get(name) or {}).get('finished_at')
                item = {'jobId': name, 'ownerId': owner, 'project': project, 'bytes': m['logicalBytes'],
                        'allocBytes': m['allocBytes'], 'fileCount': _entry_count(m),
                        'finishedAt': fin, 'ageSeconds': (now - fin) if _valid_finished(fin, now) else None}
                if reason is None:
                    counts['eligibleCount'] += 1; counts['eligibleAllocBytes'] += m['allocBytes']; counts['eligibleLogicalBytes'] += m['logicalBytes']
                    items.append({**item, 'action': 'MOVE', 'reason': '满足归档条件'})
                else:
                    counts['skippedCount'] += 1; counts['skippedAllocBytes'] += m['allocBytes']
                    items.append({**item, 'action': 'SKIP', 'reason': reason})
            except (OSError, ValueError, KeyError, TypeError) as err:
                counts['unknownCount'] += 1; items.append({'jobId': name, 'action': 'SKIP', 'reason': str(err)[:200]})
    return {'checkedAt': now, 'enabled': config.get('archiveOutputs') is True, 'dualDisk': dual_disk,
            'disk': {'totalBytes': disk.total, 'usedBytes': disk.used, 'usedRatio': round(ratio, 4),
                     'pressure': pressure, 'thresholdAgeSeconds': PRESSURE_AGE if pressure else NORMAL_AGE},
            'summary': counts, 'items': items}


def sweep(config, root, base, snap, cache, blocked, deadline, ctx):
    _, _, pressure = _disk_pressure(root)
    now, results, candidates, resuming = ctx['clock'](), list(snap['trash_errors']), [], set()
    v3_switches = root / '.output-switch' / V3
    if v3_switches.exists():
        for tx_dir in v3_switches.iterdir():
            if s.JOB_ID.fullmatch(tx_dir.name):
                with contextlib.suppress(OSError, ValueError):
                    tx = s.read_json(tx_dir / 'tx.json')
                    if isinstance(tx, dict) and tx.get('state') == 'COPYING' and (base / '.incoming' / V3 / tx_dir.name).exists():
                        resuming.add(tx_dir.name)

    for jid, info in sorted(snap['jobs_db'].items(), key=lambda p: (p[1].get('finished_at') or 0, p[0])):
        if not s.JOB_ID.fullmatch(jid) or jid in blocked or info['state'] not in DONE_ELIGIBLE:
            continue
        fin = info.get('finished_at')
        if not _valid_finished(fin, now) or now - fin < (PRESSURE_AGE if pressure else NORMAL_AGE):
            continue
        entry = root / 'outputs' / jid
        try:
            if entry.is_symlink() or not entry.exists():
                continue
            spec = snap['job_specs'].get(jid)
            if not spec:
                raise ValueError('缺少任务记录。')
            owner = spec.get('ownerId') or spec['userId']
            key = store.relative(owner, spec['project'], jid)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            results.append({'jobId': jid, 'kind': 'outputArchive', 'state': 'SKIPPED'})
            continue
        reason = _eligible_reason(jid, owner, key, snap, now, pressure)
        if reason is not None:
            if jid not in snap['trashed_jobs']:
                results.append({'jobId': jid, 'kind': 'outputArchive', 'ownerId': owner, 'project': key.parts[1], 'state': 'SKIPPED', 'reason': reason})
            continue
        prio = 0 if jid in resuming else 1
        if pressure:
            try:
                with s.directory(s.private_dir(entry, same_disk_as=root)) as h_fd:
                    m = scan_tree(h_fd)
                sort_key = (prio, -m['allocBytes'], -m['logicalBytes'], fin, jid)
            except (OSError, ValueError, AttributeError, RecursionError):
                results.append({'jobId': jid, 'kind': 'outputArchive', 'ownerId': owner, 'project': key.parts[1], 'state': 'SKIPPED'})
                continue
        else:
            sort_key = (prio, fin, jid)
        candidates.append((sort_key, jid, key))

    rate_ctrl = ctx['rate_controller'] or probe.RateController(
        monotonic=ctx['monotonic'], sleep=ctx['sleep'], psi_fn=ctx['psi_fn'],
        slow_training_fn=ctx['slow_training_fn'], start_rate=ctx['start_rate'], max_rate=ctx['max_rate'],
        check_interval=ctx['check_interval'], ramp_seconds=ctx['ramp_seconds'], yield_seconds=ctx['yield_seconds'],
    )
    for _, jid, key in sorted(candidates, key=lambda item: item[0]):
        if ctx['monotonic']() >= deadline:
            break
        entry = root / 'outputs' / jid
        row = {'jobId': jid, 'kind': 'outputArchive', 'ownerId': key.parts[0], 'project': key.parts[1]}
        try:
            res = migrate(config, root, base, entry, key, snap, cache, rate_ctrl, deadline, ctx)
            results.append(res)
            if res.get('state') == 'PAUSED':
                break
        except (OSError, ValueError) as err:
            try:
                switched = entry.is_symlink()
            except OSError:
                switched = True
            results.append({**row, 'state': 'CHECK' if switched else 'DEFERRED', 'error': str(err)[:200]})
            if switched:
                break
    return results


def _summarize_skipped(rows):
    """Aggregate SKIPPED rows by reason so hourly run logs stay compact."""
    out, skipped = [], {}
    for row in rows:
        if row.get('state') != 'SKIPPED':
            out.append(row)
            continue
        reason = row.get('reason') or row.get('error') or '跳过'
        bucket = skipped.get(reason)
        if bucket is None:
            bucket = {'kind': 'outputArchive', 'state': 'SKIPPED', 'reason': reason,
                      'count': 0, 'allocBytes': 0, 'bytes': 0}
            if 'fileCount' in row:
                bucket['fileCount'] = row['fileCount']
            skipped[reason] = bucket
        bucket['count'] += int(row.get('count') or 1)
        bucket['allocBytes'] += int(row.get('allocBytes') or 0)
        bucket['bytes'] += int(row.get('bytes') or 0)
    out.extend(skipped.values())
    return out


def _build_last_run(checked_at, rows):
    summary, checks = {}, []
    for row in rows:
        st = row.get('state') or 'UNKNOWN'
        b = summary.setdefault(st, {'count': 0, 'bytes': 0, 'allocBytes': 0, 'releasedBytes': 0})
        b['count'] += int(row.get('count') or 1)
        for k in ('bytes', 'allocBytes', 'releasedBytes'):
            b[k] += int(row.get(k) or 0)
        if st == 'CHECK':
            checks.append({'jobId': row.get('jobId'), 'ownerId': row.get('ownerId'), 'project': row.get('project'),
                           'reason': row.get('error') or row.get('reason') or '', 'allocBytes': int(row.get('allocBytes') or 0)})
    return {'checkedAt': checked_at, 'summary': summary, 'checks': checks, 'items': rows}


def collect(config, env=None):
    if config.get('archiveOutputs') is not True:
        return []
    ctx = _env(env)
    root = d.root(config, 'root')
    if not (root / 'outputs').exists() and not (root / '.output-switch').exists():
        return []
    base = store.archive(config, True)
    if base is None:
        return []
    with s.directory(base) as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return [{'kind': 'outputArchive', 'state': 'BUSY'}]
        deadline = ctx['monotonic']() + ctx['round_budget']
        cache = {'job_specs': {}, 'seen_jobs': set(), 'terminal_specs': {}, 'terminal_exited': set()}
        try:
            snap = _inspect_node(config, root, base / 'projects' if (base / 'projects').exists() else None, ctx, cache=cache)
        except (OSError, ValueError, sqlite3.Error) as err:
            rows = [{'kind': 'outputArchive', 'state': 'CHECK', 'error': f'无法读取节点运行状态，请检查后再迁移：{err}'[:200]}]
        else:
            try:
                rows, blocked = recover(config, root, base, snap, deadline, ctx)
            except (OSError, ValueError) as err:
                rows = [{'kind': 'outputArchive', 'state': 'CHECK', 'error': str(err)[:200]}]
            else:
                rows.extend(sweep(config, root, base, snap, cache, blocked, deadline, ctx))
        rows = _summarize_skipped(rows)
        s.atomic_json(base / 'last-run.json', _build_last_run(ctx['clock'](), rows))
        return rows


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, help='Node profile config JSON path')
    parser.add_argument('--dry-run', action='store_true', help='Read-only preview without writing any files or state')
    args = parser.parse_args(argv)
    config = json.loads(Path(args.config).read_text(encoding='utf-8'))
    print(json.dumps(plan(config) if args.dry_run else collect(config), ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
