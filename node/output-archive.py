"""Online, low-priority, opt-in output archival while other tasks keep running."""
import argparse, contextlib, ctypes, fcntl, importlib.util, json, math, os, shutil, sqlite3, stat, time
from pathlib import Path


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


store = _load('output_store', 'output-store.py')
probe = _load('output_probe', 'output-probe.py')
s, d = store.s, store.d

NORMAL_AGE = 24 * 3600
PRESSURE_AGE = 3600
PRESSURE_RATIO = 0.60
HOLD_SECONDS = 3600
SETTLE_SECONDS = 2.0
ROUND_BUDGET = 50 * 60
EX_BUDGET = 0.5
CHUNK_BYTES = 1024 * 1024
GC_BATCH_SIZE = 16
V3 = 'v3'
DONE_ELIGIBLE = ('SUCCEEDED', 'FAILED', 'CANCELED')
DONE_ALL = ('SUCCEEDED', 'FAILED', 'CANCELED', 'LOST')


class SourceChangedError(ValueError):
    """Source tree changed during copy or verification."""


class SwitchDeferredError(BlockingIOError):
    """Temporary condition prevented publication or GC; keep staged progress."""


class SkipEntryError(ValueError):
    """Output tree contains unsupported entries (symlink, hardlink, FIFO, foreign owner/device)."""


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
        'psi_fn': probe.read_io_psi, 'latency_fn': None, 'slow_training_fn': None,
        'tag_fn': None, 'check_enabled': lambda cfg: cfg.get('archiveOutputs') is True,
        'hook': None, 'start_rate': probe.MIN_RATE, 'max_rate': probe.MAX_RATE,
        'round_budget': ROUND_BUDGET, 'ex_budget': EX_BUDGET, 'hold_seconds': HOLD_SECONDS,
        'settle_seconds': SETTLE_SECONDS, 'check_interval': probe.PRESSURE_INTERVAL,
        'ramp_seconds': probe.RAMP_SECONDS, 'yield_seconds': probe.YIELD_SECONDS,
        'outputs_mount_id': None, 'archive_mount_id': None, 'rate_controller': None,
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


def _dir_meta(info, projid=None):
    return {'dev': info.st_dev, 'ino': info.st_ino, 'mode': stat.S_IMODE(info.st_mode),
            'mtime_ns': info.st_mtime_ns, 'ctime_ns': info.st_ctime_ns,
            'blocks': getattr(info, 'st_blocks', 0), 'projid': projid}


def _file_meta(info, projid=None):
    return {'dev': info.st_dev, 'ino': info.st_ino, 'nlink': info.st_nlink, 'size': info.st_size,
            'mode': stat.S_IMODE(info.st_mode), 'atime_ns': info.st_atime_ns,
            'mtime_ns': info.st_mtime_ns, 'ctime_ns': info.st_ctime_ns,
            'blocks': getattr(info, 'st_blocks', 0), 'projid': projid}


def _same_file(a, b):
    return all(a.get(k) == b.get(k) for k in ('dev', 'ino', 'nlink', 'size', 'mtime_ns', 'ctime_ns'))


def _same_dir(a, b, *, allow_time_change=False, allowed_ctime_ns=None):
    if a.get('dev') != b.get('dev') or a.get('ino') != b.get('ino'):
        return False
    if allow_time_change:
        return True
    return a.get('mtime_ns') == b.get('mtime_ns') and (
        a.get('ctime_ns') == b.get('ctime_ns') or (allowed_ctime_ns is not None and a.get('ctime_ns') == allowed_ctime_ns)
    )


def _alloc_bytes(meta):
    return int(meta.get('blocks') or 0) * 512


def scan_tree(root_fd, *, expected_projid=None):
    """Build manifest of a single-device, service-owned directory tree."""
    root_info = os.fstat(root_fd)
    uid, gid = os.geteuid(), os.getegid()
    if not stat.S_ISDIR(root_info.st_mode):
        raise SkipEntryError('输出入口不是目录。')
    if root_info.st_uid != uid or root_info.st_gid != gid:
        raise SkipEntryError('包含其他用户的目录，保留原目录。')
    device = root_info.st_dev
    root_pid = _safe_projid(root_fd)
    root_meta = _dir_meta(root_info, root_pid)
    dirs, files = {}, {}
    logical_bytes = 0
    alloc_bytes = _alloc_bytes(root_meta)
    tagged_alloc = alloc_bytes if (expected_projid is None or root_pid in (None, expected_projid)) else 0
    max_ctime = root_info.st_ctime_ns

    def walk(fd, prefix):
        nonlocal logical_bytes, alloc_bytes, tagged_alloc, max_ctime
        with os.scandir(fd) as entries:
            items = sorted(entries, key=lambda e: e.name)
        for entry in items:
            info = entry.stat(follow_symlinks=False)
            if info.st_dev != device or info.st_uid != uid or info.st_gid != gid:
                raise SkipEntryError('包含跨盘或其他用户的文件，保留原目录。')
            rel = f'{prefix}/{entry.name}' if prefix else entry.name
            if stat.S_ISDIR(info.st_mode):
                child = os.open(entry.name, d.DIR_FLAGS, dir_fd=fd)
                try:
                    ci = os.fstat(child)
                    if ci.st_uid != uid or ci.st_gid != gid:
                        raise SkipEntryError('包含其他用户的目录，保留原目录。')
                    if ci.st_dev != device or ci.st_ino != info.st_ino:
                        raise ValueError('扫描期间目录发生变化，保留原目录。')
                    pid = _safe_projid(child)
                    meta = _dir_meta(ci, pid)
                    dirs[rel] = meta
                    ab = _alloc_bytes(meta)
                    alloc_bytes += ab
                    if expected_projid is None or pid in (None, expected_projid):
                        tagged_alloc += ab
                    max_ctime = max(max_ctime, ci.st_ctime_ns)
                    walk(child, rel)
                finally:
                    os.close(child)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                child = _open_readonly(entry.name, fd)
                try:
                    ci = os.fstat(child)
                    if ci.st_uid != uid or ci.st_gid != gid:
                        raise SkipEntryError('包含其他用户的文件，保留原目录。')
                    if not stat.S_ISREG(ci.st_mode) or ci.st_nlink != 1 or ci.st_dev != device or ci.st_ino != info.st_ino:
                        raise ValueError('扫描期间文件发生变化，保留原目录。')
                    pid = _safe_projid(child)
                    meta = _file_meta(ci, pid)
                    files[rel] = meta
                    logical_bytes += ci.st_size
                    ab = _alloc_bytes(meta)
                    alloc_bytes += ab
                    if expected_projid is None or pid in (None, expected_projid):
                        tagged_alloc += ab
                    max_ctime = max(max_ctime, ci.st_ctime_ns)
                finally:
                    os.close(child)
            else:
                raise SkipEntryError('包含链接、多硬链或特殊文件，保留原目录。')

    walk(root_fd, '')
    return {'root': root_meta, 'dirs': dirs, 'files': files, 'logicalBytes': logical_bytes,
            'allocBytes': alloc_bytes, 'taggedAllocBytes': tagged_alloc, 'maxCtimeNs': max_ctime}


def tree_inodes(manifest):
    inodes = {(manifest['root']['dev'], manifest['root']['ino'])}
    for sec in ('dirs', 'files'):
        inodes.update((m['dev'], m['ino']) for m in manifest[sec].values())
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
                os.close(child)
                raise ValueError('目录跨盘。')
            os.close(fd)
            fd = child
        yield fd, parts[-1]
    finally:
        os.close(fd)


def verify_tree(root_fd, manifest, *, allowed_root_ctime_ns=None, partial_ok=False):
    try:
        live = scan_tree(root_fd)
    except (OSError, ValueError) as err:
        raise SourceChangedError(str(err)) from None
    if not _same_dir(live['root'], manifest['root'], allow_time_change=partial_ok, allowed_ctime_ns=allowed_root_ctime_ns):
        raise SourceChangedError('根目录身份或时间发生变化。')
    if partial_ok:
        if (set(live['dirs']) - set(manifest['dirs'])) or (set(live['files']) - set(manifest['files'])):
            raise SourceChangedError('旧目录出现清单之外的新增文件或目录。')
    elif set(live['dirs']) != set(manifest['dirs']) or set(live['files']) != set(manifest['files']):
        raise SourceChangedError('目录或文件清单发生变化。')
    for rel, meta in live['dirs'].items():
        if not _same_dir(meta, manifest['dirs'][rel], allow_time_change=partial_ok):
            raise SourceChangedError(f'子目录变化：{rel}')
    for rel, meta in live['files'].items():
        if not _same_file(meta, manifest['files'][rel]):
            raise SourceChangedError(f'文件内容或元数据变化：{rel}')
    return live


def check_tree_leases(root_fd, manifest, lease_fn, *, check_deadline=None, monotonic=time.monotonic):
    for rel in sorted(manifest['files']):
        if check_deadline is not None and monotonic() > check_deadline:
            raise SwitchDeferredError('切换前复核超出时间预算，延后处理。')
        with _open_rel_parent(root_fd, rel) as (parent_fd, name):
            try:
                fd = _open_readonly(name, parent_fd)
            except FileNotFoundError:
                raise SourceChangedError(f'源文件已消失：{rel}') from None
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or not _same_file(_file_meta(info), manifest['files'][rel]):
                    raise SourceChangedError(f'源文件已变化：{rel}')
                if not probe.check_no_writer(fd, lease_fn=lease_fn):
                    return False
            finally:
                os.close(fd)
    return True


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
    q = s.quota()
    key = q.outputs_key(owner, project)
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
        id_col = 'id' if 'id' in cols else 'NULL'
        fin_col = 'finished_at' if 'finished_at' in cols else 'NULL'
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


def _scan_proc(root, archive_projects, unit_to_job, job_specs, terminal_specs, ctx):
    return probe.scan_processes(
        root / 'outputs' if (root / 'outputs').exists() else None, archive_projects,
        proc_root=ctx['proc_root'], unit_to_job=unit_to_job, job_specs=job_specs, terminal_specs=terminal_specs,
        outputs_mount_id=ctx['outputs_mount_id'], archive_mount_id=ctx['archive_mount_id'],
    )


def _inspect_node(config, root, archive_projects, ctx):
    jobs_db, unit_to_job, job_to_units = _load_db(config)
    trashed_jobs, trash_errors = set(), []
    for record in records(root / '.trash'):
        try:
            row = s.read_json(record)
            if row.get('state') not in ('RESTORED', 'PURGED') and row['kind'] == 'output':
                if not s.JOB_ID.fullmatch(row['jobId']):
                    raise ValueError('无效的任务编号')
                trashed_jobs.add(row['jobId'])
        except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
            trash_errors.append({'kind': 'outputArchive', 'state': 'CHECK', 'error': f'回收站记录 {record.stem} 无法识别，请核对后再迁移。'})

    job_specs = {}
    for path in records(root / 'jobs'):
        with contextlib.suppress(OSError, ValueError, TypeError, AttributeError, RecursionError):
            spec = s.read_json(path)
            if isinstance(spec, dict):
                job_specs[path.stem] = spec

    terminal_specs, terminal_sessions = {}, {}
    for path in records(root / 'terminals'):
        if any(path.with_suffix(ext).exists() for ext in ('.exit.json', '.void.json')):
            continue
        try:
            spec = s.read_json(path)
            terminal_specs[path.stem] = spec if isinstance(spec, dict) else {}
        except (OSError, ValueError, TypeError, AttributeError, RecursionError):
            terminal_specs[path.stem] = {}
        try:
            terminal_sessions[path.stem] = s.read_json(path.with_suffix('.session.json'))
        except FileNotFoundError:
            terminal_sessions[path.stem] = {}
        except (OSError, ValueError, TypeError, AttributeError, RecursionError):
            terminal_sessions[path.stem] = {'state': 'UNKNOWN'}

    systemd_units = probe.query_systemd_units(run_fn=ctx['systemd_fn'])
    proc_snap = _scan_proc(root, archive_projects, unit_to_job, job_specs, terminal_specs, ctx)

    pending_specs = {}
    for jid, info in jobs_db.items():
        if jid in job_specs and info['state'] not in DONE_ALL:
            if info['state'] != 'RUNNING' or not any(u in proc_snap.live_units for u in job_to_units.get(jid, ())):
                pending_specs[jid] = job_specs[jid]
    for jid, spec in job_specs.items():
        if jid not in jobs_db and not (root / 'jobs' / (jid + '.rejected.json')).exists() and not (root / 'jobs' / (jid + '.canceled.json')).exists():
            pending_specs[jid] = spec

    return {'jobs_db': jobs_db, 'unit_to_job': unit_to_job, 'job_to_units': job_to_units,
            'job_specs': job_specs, 'pending_specs': pending_specs, 'terminal_specs': terminal_specs,
            'terminal_sessions': terminal_sessions, 'trashed_jobs': trashed_jobs, 'trash_errors': trash_errors,
            'systemd_units': systemd_units, 'proc': proc_snap}


def _producer_residual(jid, snap):
    units = set(snap['job_to_units'].get(jid, ()))
    if jid in snap['terminal_specs']:
        units.add(f'amax-term-{jid}.service')
    for u in units:
        if u in snap['proc'].live_units or (snap['systemd_units'] is not None and snap['systemd_units'].get(u) is True):
            return True
    if jid in snap['terminal_specs'] and not snap['terminal_specs'][jid].get('interactive'):
        if snap['systemd_units'] is None:
            return snap['terminal_sessions'].get(jid, {}).get('state') not in ('CLOSED', 'EXITED', 'FAILED')
        return snap['systemd_units'].get(f'amax-term-{jid}.service', False) is not False
    return False


def _disk_pressure(root):
    disk = shutil.disk_usage(root)
    ratio = (disk.used / disk.total) if disk.total else 0.0
    return disk, ratio, (disk.total > 0 and disk.used >= PRESSURE_RATIO * disk.total)


def _valid_finished(value, now):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value <= now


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


def _save_tx(tx_dir, tx):
    s.atomic_json(tx_dir / 'tx.json', tx)


def _mark_check(tx_dir, tx, message):
    tx['state'], tx['error'] = 'CHECK', str(message)[:200]
    _save_tx(tx_dir, tx)
    return {'kind': 'outputArchive', 'jobId': tx['jobId'], 'ownerId': tx.get('ownerId'),
            'project': tx.get('project'), 'state': 'CHECK', 'error': tx['error']}


def _verify_public_link(entry, key):
    return entry.is_symlink() and os.readlink(entry) == str(store.MOUNT / key)


def _enter_hold(tx_dir, tx, entry, swap, cold, base, key, now, ctx):
    if not _verify_public_link(entry, key):
        raise ValueError('工作盘链接指向不符，保留两份。')
    s.private_dir(swap, same_disk_as=tx_dir)
    s.private_dir(cold, same_disk_as=base)
    si, ci = os.stat(swap, follow_symlinks=False), os.stat(cold, follow_symlinks=False)
    if (si.st_dev, si.st_ino) != (tx['source']['root']['dev'], tx['source']['root']['ino']) or \
       (ci.st_dev, ci.st_ino) != (tx['target']['root']['dev'], tx['target']['root']['ino']):
        raise ValueError('换链后目录身份与清单不符。')
    tx.update(state='HOLD', switchedAt=now, holdUntil=now + ctx['hold_seconds'],
              rootCtimeHot=si.st_ctime_ns, rootCtimeCold=ci.st_ctime_ns)
    _save_tx(tx_dir, tx)


def _revert_prepared(tx_dir, tx, swap, pending, *, clear_if_missing=False):
    if swap.is_symlink():
        swap.unlink(missing_ok=True); sync(tx_dir)
    if pending.exists() and tx.get('tagStartedAt') is not None:
        _untag_tree(pending)
    tx['state'] = 'COPYING'
    for k in ('target', 'tagStartedAt'):
        tx.pop(k, None)
    if clear_if_missing and not pending.exists():
        tx['completed'] = {}
        tx.pop('partial', None)
    _save_tx(tx_dir, tx)


def _probe_entry(entry, root, snap, now, ctx, *, expected_pid=None, check_leases=True):
    """Scan entry and run Point 1 checks (empty, settle, /proc, read lease). Returns (manifest, state, reason)."""
    with s.directory(s.private_dir(entry, same_disk_as=root)) as h_fd:
        m = scan_tree(h_fd, expected_projid=expected_pid)
        if not m['files'] and m['logicalBytes'] == 0:
            return m, 'SKIPPED', '空输出目录'
        if m['maxCtimeNs'] > int((now - ctx['settle_seconds']) * 1e9):
            return m, 'SKIPPED', '目录最近刚发生变动，延后处理'
        if snap['proc'].blocks_tree(tree_inodes(m)):
            return m, 'SKIPPED', '进程正在访问该输出目录或文件'
        if check_leases:
            try:
                if not check_tree_leases(h_fd, m, ctx['lease_fn']):
                    return m, 'SKIPPED', '输出文件存在活跃写者或可写共享映射'
            except probe.LeaseUnavailableError as err:
                return m, 'DEFERRED', str(err)[:200]
        return m, None, None


def _verify_ready(config, root, history, entry, jid, owner, key, source_m, ctx, *, deadline=None):
    """Re-verify pressure, eligibility, /proc, manifest and leases (Point 2)."""
    now = ctx['clock']()
    _, _, pressure = _disk_pressure(root)
    snap = _inspect_node(config, root, history, ctx)
    if snap['trash_errors']:
        return snap['trash_errors'][0]['error'], 'TRASH'
    reason = _eligible_reason(jid, owner, key, snap, now, pressure)
    if reason:
        return reason, 'DEFERRED'
    if snap['proc'].blocks_tree(tree_inodes(source_m)):
        return '切换前有进程访问该输出目录或文件。', 'DEFERRED'
    with s.directory(entry) as h_fd:
        verify_tree(h_fd, source_m)
        if not check_tree_leases(h_fd, source_m, ctx['lease_fn'], check_deadline=deadline, monotonic=ctx['monotonic']):
            return '切换前发现活跃写者。', 'SKIPPED'
    if deadline is not None and ctx['monotonic']() > deadline:
        return '切换前复核超出时间预算，延后处理。', 'DEFERRED'
    return None, None


def _run_gc(config, root, base, tx_dir, tx, snap, ctx, *, resuming=False):
    """DECISIONS §2: per-file lease-guarded verification + unlink, bottom-up rmdir."""
    jid, owner, project = tx['jobId'], tx['ownerId'], tx['project']
    key = store.relative(owner, project, jid)
    entry, swap, cold = root / 'outputs' / jid, tx_dir / 'swap', base / 'projects' / key
    row_base = {'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project}
    if not ctx['check_enabled'](config):
        return None
    if not _verify_public_link(entry, key):
        return _mark_check(tx_dir, tx, '工作盘输出链接缺失或指向变化，保留两份。')
    if not swap.exists() or swap.is_symlink():
        if resuming and not os.path.lexists(swap):
            (tx_dir / 'tx.json').unlink(missing_ok=True)
            with contextlib.suppress(OSError):
                os.rmdir(tx_dir)
            sync(tx_dir.parent)
            return {**row_base, 'state': 'RELEASED', 'releasedBytes': tx.get('hotBytes', 0)}
        return _mark_check(tx_dir, tx, '旧副本目录异常，保留两份。')
    if not cold.exists() or cold.is_symlink():
        return _mark_check(tx_dir, tx, '归档盘副本缺失，保留工作盘旧副本。')

    source_m, target_m = tx.get('source'), tx.get('target')
    if not isinstance(source_m, dict) or not isinstance(target_m, dict):
        return _mark_check(tx_dir, tx, '缺少有效迁移清单，保留两份。')
    try:
        s.private_dir(swap, same_disk_as=tx_dir)
        s.private_dir(cold, same_disk_as=base)
        with s.directory(swap) as o_fd, s.directory(cold) as f_fd:
            o_live = verify_tree(o_fd, source_m, allowed_root_ctime_ns=tx.get('rootCtimeHot'), partial_ok=resuming)
            verify_tree(f_fd, target_m, allowed_root_ctime_ns=tx.get('rootCtimeCold'), partial_ok=False)
            o_inodes = tree_inodes(o_live)
            fresh_proc = _scan_proc(root, base / 'projects', snap['unit_to_job'], snap['job_specs'], snap['terminal_specs'], ctx)
            if fresh_proc.has_write_map(o_inodes):
                return _mark_check(tx_dir, tx, '旧副本存在可写共享映射，保留两份。')
            if not check_tree_leases(o_fd, o_live, ctx['lease_fn']):
                return _mark_check(tx_dir, tx, '旧副本存在活跃写者，保留两份。')
            if fresh_proc.blocks_tree(o_inodes):
                return {**row_base, 'state': 'HOLD', 'reason': '仍有进程打开旧目录或只读引用，延后清理。'}
    except (OSError, ValueError, probe.LeaseUnavailableError) as err:
        return _mark_check(tx_dir, tx, err)

    if tx.get('state') != 'GC':
        tx['state'], tx['gcStartedAt'] = 'GC', ctx['clock']()
        _save_tx(tx_dir, tx)

    files = sorted(o_live['files'])
    for start in range(0, len(files), GC_BATCH_SIZE):
        if not ctx['check_enabled'](config):
            return {**row_base, 'state': 'GC', 'reason': '自动归档已关闭，暂停清理。'}
        try:
            with store.io_lock(config, exclusive=True):
                ex_deadline = ctx['monotonic']() + ctx['ex_budget']
                if not _verify_public_link(entry, key):
                    return _mark_check(tx_dir, tx, '清理期间输出链接变化，保留剩余旧副本。')
                with s.directory(swap) as o_fd, s.directory(cold) as f_fd:
                    if os.fstat(o_fd).st_ino != source_m['root']['ino'] or os.fstat(f_fd).st_ino != target_m['root']['ino']:
                        return _mark_check(tx_dir, tx, '清理期间目录身份变化，保留剩余旧副本。')
                    for rel in files[start:start + GC_BATCH_SIZE]:
                        if ctx['monotonic']() > ex_deadline:
                            return {**row_base, 'state': 'GC', 'reason': '清理让行，下轮继续。'}
                        try:
                            with _open_rel_parent(o_fd, rel) as (op, on), _open_rel_parent(f_fd, rel) as (fp, fn):
                                s_fd = _open_readonly(on, op)
                                try:
                                    with ctx['lease_fn'](s_fd) as lease:
                                        si = os.fstat(s_fd)
                                        if not stat.S_ISREG(si.st_mode) or not _same_file(_file_meta(si), source_m['files'][rel]):
                                            return _mark_check(tx_dir, tx, f'旧文件已变化，停止清理：{rel}')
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
                        except (OSError, ValueError, probe.LeaseBusyError, probe.LeaseUnavailableError) as err:
                            return _mark_check(tx_dir, tx, err)
        except BlockingIOError:
            return {**row_base, 'state': 'GC', 'reason': '输出锁忙，延后继续清理。'}

    try:
        with store.io_lock(config, exclusive=True):
            if not _verify_public_link(entry, key):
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
                os.rmdir('swap', dir_fd=t_fd)
                os.fsync(t_fd)
            (tx_dir / 'tx.json').unlink(missing_ok=True)
            with contextlib.suppress(OSError):
                os.rmdir(tx_dir)
            sync(tx_dir.parent)
    except BlockingIOError:
        return {**row_base, 'state': 'GC', 'reason': '输出锁忙，延后完成目录清理。'}
    except (OSError, ValueError) as err:
        return _mark_check(tx_dir, tx, err)
    return {**row_base, 'state': 'RELEASED', 'releasedBytes': tx.get('hotBytes', 0)}


def recover(config, root, base, snap, ctx):
    """Reconcile interrupted v3 transactions and expired HOLD copies; leave legacy switch dirs as CHECK."""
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
                            'state': 'CHECK', 'error': tx.get('error', '请人工核对两份输出。')})
        elif state == 'COPYING':
            if os.path.lexists(cold) or entry.is_symlink():
                blocked.add(jid)
                notices.append(_mark_check(tx_dir, tx, '迁移状态与磁盘入口不符，保留现场请核对。'))
        elif state == 'PREPARED':
            if entry.is_symlink():
                blocked.add(jid)
                try:
                    sync(entry.parent); sync(tx_dir)
                    _enter_hold(tx_dir, tx, entry, swap, cold, base, key, now, ctx)
                    notices.append({'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project, 'state': 'HOLD'})
                except (OSError, ValueError, KeyError) as err:
                    notices.append(_mark_check(tx_dir, tx, err))
            elif os.path.lexists(cold):
                blocked.add(jid)
                notices.append(_mark_check(tx_dir, tx, '归档目录已公开但工作盘未切换，保留两份请核对。'))
            else:
                _revert_prepared(tx_dir, tx, swap, pending, clear_if_missing=True)
        elif state == 'HOLD':
            blocked.add(jid)
            if now < tx.get('holdUntil', float('inf')):
                if not _verify_public_link(entry, key) or not swap.is_dir() or not cold.is_dir():
                    notices.append(_mark_check(tx_dir, tx, '保留期内目录状态异常，保留两份。'))
            else:
                res = _run_gc(config, root, base, tx_dir, tx, snap, ctx, resuming=False)
                if res is not None:
                    notices.append(res)
        elif state == 'GC':
            blocked.add(jid)
            res = _run_gc(config, root, base, tx_dir, tx, snap, ctx, resuming=True)
            if res is not None:
                notices.append(res)
        else:
            blocked.add(jid)
            notices.append(_mark_check(tx_dir, tx, f'未知迁移状态：{state}'))
    return notices, blocked


def _reconcile_staging(pending, cold_dev, source_m, tx, now):
    if os.path.lexists(pending):
        s.private_dir(pending, same_disk_as=pending.parent)
    if (not isinstance(tx, dict) or tx.get('version') != 3 or not isinstance(tx.get('leaseCheckedAt'), (int, float))
            or tx['leaseCheckedAt'] > now or tx.get('hotDev') != source_m['root']['dev'] or tx.get('coldDev') != cold_dev):
        _remove_staging_tree(pending, cold_dev)
        return {}, None
    if not pending.exists():
        return {}, None

    valid_completed, valid_partial = {}, None
    with s.directory(pending) as p_fd:
        def staged_ok(rel, expected_dst):
            with contextlib.suppress(OSError, ValueError):
                with _open_rel_parent(p_fd, rel) as (parent_fd, name):
                    info = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
                    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_dev == cold_dev and _same_file(_file_meta(info), expected_dst)
            return False
        for rel, entry in (tx.get('completed') or {}).items():
            if rel in source_m['files'] and isinstance(entry, dict) and _same_file(entry.get('src', {}), source_m['files'][rel]) and staged_ok(rel, entry.get('dst', {})):
                valid_completed[rel] = entry
        partial = tx.get('partial')
        if isinstance(partial, dict) and partial.get('rel') in source_m['files'] and partial['rel'] not in valid_completed:
            rel, off = partial['rel'], partial.get('offset')
            if type(off) is int and 0 < off < source_m['files'][rel]['size'] and _same_file(partial.get('src', {}), source_m['files'][rel]) and staged_ok(rel, partial.get('dst', {})):
                valid_partial = partial
        keep = set(valid_completed) | ({valid_partial['rel']} if valid_partial else set())
        def prune(fd, prefix):
            with os.scandir(fd) as entries:
                items = list(entries)
            for item in items:
                rel = f'{prefix}/{item.name}' if prefix else item.name
                info = item.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(item.name, d.DIR_FLAGS, dir_fd=fd)
                    try:
                        prune(child, rel)
                    finally:
                        os.close(child)
                    if rel not in source_m['dirs']:
                        with contextlib.suppress(OSError):
                            os.rmdir(item.name, dir_fd=fd)
                elif rel not in keep:
                    os.unlink(item.name, dir_fd=fd)
        prune(p_fd, '')
    return valid_completed, valid_partial


def _copy_files(config, entry, pending, tx_dir, tx, source_m, rate_ctrl, deadline, ctx):
    jid, completed, partial = tx['jobId'], tx['completed'], tx.get('partial')
    with s.directory(entry) as h_fd, s.directory(pending) as p_fd:
        for rel in sorted(source_m['dirs']):
            with _open_rel_parent(p_fd, rel, create=True) as (pf, name):
                with contextlib.suppress(FileExistsError):
                    os.mkdir(name, 0o700, dir_fd=pf)
        for rel in sorted(source_m['files']):
            if not ctx['check_enabled'](config):
                return 'DISABLED'
            if rel in completed:
                continue
            expected = source_m['files'][rel]
            resume_off = partial['offset'] if isinstance(partial, dict) and partial.get('rel') == rel else 0
            with _open_rel_parent(h_fd, rel) as (sp, sn), _open_rel_parent(p_fd, rel, create=True) as (dp, dn):
                src_fd = _open_readonly(sn, sp)
                try:
                    pre = os.fstat(src_fd)
                    if not stat.S_ISREG(pre.st_mode) or not _same_file(_file_meta(pre), expected):
                        raise SourceChangedError(f'读取前源文件变化：{rel}')
                    if resume_off > 0:
                        dst_fd = os.open(dn, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dp)
                        os.ftruncate(dst_fd, resume_off)
                        os.lseek(dst_fd, resume_off, os.SEEK_SET)
                        os.lseek(src_fd, resume_off, os.SEEK_SET)
                    else:
                        with contextlib.suppress(FileNotFoundError):
                            os.unlink(dn, dir_fd=dp)
                        dst_fd = os.open(dn, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dp)
                    offset, paused = resume_off, False
                    try:
                        while True:
                            if not ctx['check_enabled'](config):
                                os.fsync(dst_fd); os.fsync(dp)
                                tx['partial'] = {'rel': rel, 'offset': offset, 'src': expected, 'dst': _file_meta(os.fstat(dst_fd))}
                                _save_tx(tx_dir, tx)
                                return 'DISABLED'
                            if deadline is not None and ctx['monotonic']() >= deadline:
                                paused = True; break
                            t0 = ctx['monotonic']()
                            chunk = os.read(src_fd, CHUNK_BYTES)
                            if not chunk:
                                break
                            view = memoryview(chunk)
                            while view:
                                view = view[os.write(dst_fd, view):]
                            offset += len(chunk)
                            if not rate_ctrl.pace(len(chunk), ctx['monotonic']() - t0, deadline=deadline):
                                paused = True; break
                        if paused:
                            os.fsync(dst_fd); os.fsync(dp)
                            if 0 < offset < expected['size']:
                                tx['partial'] = {'rel': rel, 'offset': offset, 'src': expected, 'dst': _file_meta(os.fstat(dst_fd))}
                                _save_tx(tx_dir, tx)
                            elif offset == 0:
                                with contextlib.suppress(FileNotFoundError):
                                    os.unlink(dn, dir_fd=dp)
                            return 'PAUSED'
                        post = os.fstat(src_fd)
                        if offset != expected['size'] or not _same_file(_file_meta(post), expected):
                            with contextlib.suppress(FileNotFoundError):
                                os.unlink(dn, dir_fd=dp)
                            raise SourceChangedError(f'复制期间源文件变化：{rel}')
                        copy_metadata(src_fd, dst_fd)
                        _emit(ctx, 'after_file_copy_before_fsync', jid, {'rel': rel})
                        os.fsync(dst_fd); os.fsync(dp)
                        _emit(ctx, 'after_file_fsync_before_tx_commit', jid, {'rel': rel})
                        dst_meta = _file_meta(os.fstat(dst_fd))
                    finally:
                        os.close(dst_fd)
                finally:
                    os.close(src_fd)
            completed[rel], tx['partial'], partial = {'src': expected, 'dst': dst_meta}, None, None
            _save_tx(tx_dir, tx)
        for rel in sorted(source_m['dirs'], key=lambda p: (-p.count('/'), p)):
            with _open_rel_parent(h_fd, rel) as (sp, sn), _open_rel_parent(p_fd, rel) as (dp, dn):
                sd, dd = os.open(sn, d.DIR_FLAGS, dir_fd=sp), os.open(dn, d.DIR_FLAGS, dir_fd=dp)
                try:
                    copy_metadata(sd, dd); os.fsync(dd)
                finally:
                    os.close(dd); os.close(sd)
        copy_metadata(h_fd, p_fd); os.fsync(p_fd)
    return 'DONE'


def migrate(config, root, base, entry, key, snap, rate_ctrl, deadline, ctx):
    owner, project, jid = key.parts
    row_base = {'kind': 'outputArchive', 'jobId': jid, 'ownerId': owner, 'project': project}
    expected_pid = _expected_projid(config, owner, project)

    for attempt in range(2):
        if not ctx['check_enabled'](config):
            return {**row_base, 'state': 'DEFERRED', 'reason': '自动归档已关闭。'}
        now = ctx['clock']()
        try:
            source_m, st, reason = _probe_entry(entry, root, snap, now, ctx, expected_pid=expected_pid)
        except SkipEntryError as err:
            return {**row_base, 'state': 'SKIPPED', 'reason': str(err)[:200]}
        if st is not None:
            return {**row_base, 'state': st, ('error' if st == 'DEFERRED' else 'reason'): reason}

        history = store.content(config, True)
        v3_staging = s.private_dir(s.private_dir(base / '.incoming', create=True, same_disk_as=base) / V3, create=True, same_disk_as=base)
        v3_switches = s.private_dir(s.private_dir(root / '.output-switch', create=True, same_disk_as=root) / V3, create=True, same_disk_as=root)
        tx_dir, pending, cold_dev = v3_switches / jid, v3_staging / jid, os.stat(v3_staging).st_dev

        old_tx = None
        if (tx_dir / 'tx.json').exists():
            with contextlib.suppress(OSError, ValueError):
                old_tx = s.read_json(tx_dir / 'tx.json')
        completed, partial = _reconcile_staging(pending, cold_dev, source_m, old_tx, now)
        remaining = sum(
            max(0, max(m['size'], _alloc_bytes(m)) - (partial['offset'] if isinstance(partial, dict) and partial.get('rel') == rel else 0))
            for rel, m in source_m['files'].items() if rel not in completed
        )
        s.require_workspace_space(base, needed=max(1, remaining))
        s.private_dir(pending, create=True, same_disk_as=v3_staging)
        s.private_dir(tx_dir, create=True, same_disk_as=v3_switches)

        tx = {'version': 3, 'jobId': jid, 'ownerId': owner, 'project': project, 'state': 'COPYING',
              'hotDev': source_m['root']['dev'], 'coldDev': cold_dev, 'source': source_m,
              'hotBytes': source_m['taggedAllocBytes'], 'leaseCheckedAt': now, 'completed': completed, 'partial': partial}
        _save_tx(tx_dir, tx)

        try:
            copy_state = _copy_files(config, entry, pending, tx_dir, tx, source_m, rate_ctrl, deadline, ctx)
        except SourceChangedError:
            if attempt == 0:
                continue
            return {**row_base, 'state': 'SKIPPED', 'reason': '复制期间输出持续变动，延后处理。'}
        if copy_state != 'DONE':
            return {**row_base, 'state': 'PAUSED' if copy_state == 'PAUSED' else 'DEFERRED',
                    'bytes': source_m['logicalBytes'], 'reason': '达到本轮复制时间预算，保留进度。' if copy_state == 'PAUSED' else '自动归档已关闭。'}

        # Re-check pressure, eligibility, /proc, tree & read leases (Point 2) lock-free BEFORE tagging.
        try:
            reason, kind = _verify_ready(config, root, history, entry, jid, owner, key, source_m, ctx)
        except SourceChangedError:
            if attempt == 0:
                continue
            return {**row_base, 'state': 'SKIPPED', 'reason': '切换前输出持续变动，延后处理。'}
        if reason is not None:
            return {'kind': 'outputArchive', 'state': 'CHECK', 'error': reason} if kind == 'TRASH' else {**row_base, 'state': kind, 'reason': reason}

        # DECISIONS §6: tag private copy P right before switch, then scan D and prepare symlink O.
        tx['tagStartedAt'] = ctx['clock']()
        _save_tx(tx_dir, tx)
        try:
            _tag_archive_tree(config, owner, project, pending, base, ctx)
            with s.directory(pending) as p_fd:
                target_m = scan_tree(p_fd)
            if set(target_m['files']) != set(source_m['files']) or set(target_m['dirs']) != set(source_m['dirs']) or \
               any(target_m['files'][r]['size'] != sm['size'] for r, sm in source_m['files'].items()):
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
        tx.update(target=target_m, state='PREPARED')
        _save_tx(tx_dir, tx)
        _emit(ctx, 'after_prepare_before_archive_rename', jid, {})

        retry_copy = False
        cold = base / 'projects' / key
        try:
            with store.io_lock(config, exclusive=True):
                ex_deadline = ctx['monotonic']() + ctx['ex_budget']
                if not ctx['check_enabled'](config):
                    raise SwitchDeferredError('自动归档已关闭。')
                reason, _ = _verify_ready(config, root, history, entry, jid, owner, key, source_m, ctx, deadline=ex_deadline)
                if reason is not None:
                    raise SwitchDeferredError(reason)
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
                    _enter_hold(tx_dir, tx, entry, swap, cold, base, key, ctx['clock'](), ctx)
        except SourceChangedError:
            if not os.path.lexists(cold):
                _revert_prepared(tx_dir, tx, swap, pending)
            retry_copy = True
        except (BlockingIOError, SwitchDeferredError) as err:
            if not os.path.lexists(cold):
                _revert_prepared(tx_dir, tx, swap, pending)
            return {**row_base, 'state': 'BUSY' if type(err) is BlockingIOError else 'DEFERRED', 'reason': str(err) or '输出锁忙，延后切换。'}
        except (OSError, ValueError, RuntimeError) as err:
            if os.path.lexists(cold) or entry.is_symlink():
                return _mark_check(tx_dir, tx, err)
            _revert_prepared(tx_dir, tx, swap, pending)
            return {**row_base, 'state': 'DEFERRED', 'error': str(err)[:200]}

        if retry_copy:
            if attempt == 0:
                continue
            return {**row_base, 'state': 'SKIPPED', 'reason': '切换前输出持续变动，延后处理。'}
        try:
            with s.directory(swap) as o_fd:
                if not check_tree_leases(o_fd, source_m, ctx['lease_fn']):
                    return _mark_check(tx_dir, tx, '换链后检测到旧副本仍有写者，保留两份。')
        except (OSError, ValueError, probe.LeaseUnavailableError) as err:
            return _mark_check(tx_dir, tx, err)
        return {**row_base, 'bytes': source_m['logicalBytes'], 'allocBytes': source_m['allocBytes'], 'state': 'ARCHIVED'}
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
                hb = tx.get('hotBytes') or 0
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
                    counts['unknownCount'] += 1
                    items.append({'jobId': name, 'action': 'SKIP', 'reason': '缺少任务元数据'})
                    continue
                owner, project = spec.get('ownerId') or spec['userId'], spec['project']
                key = store.relative(owner, project, name)
                pre_reason = (
                    '单盘节点无需归档' if not dual_disk else
                    snap['trash_errors'][0]['error'] if snap['trash_errors'] else
                    _eligible_reason(name, owner, key, snap, now, pressure)
                )
                m, _, probe_reason = _probe_entry(entry, root, snap, now, ctx,
                                                  expected_pid=_expected_projid(config, owner, project),
                                                  check_leases=(pre_reason is None))
                reason = pre_reason or probe_reason
                fin = (snap['jobs_db'].get(name) or {}).get('finished_at')
                item = {'jobId': name, 'ownerId': owner, 'project': project, 'bytes': m['logicalBytes'],
                        'allocBytes': m['allocBytes'], 'finishedAt': fin, 'ageSeconds': (now - fin) if _valid_finished(fin, now) else None}
                if reason is None:
                    counts['eligibleCount'] += 1; counts['eligibleAllocBytes'] += m['allocBytes']; counts['eligibleLogicalBytes'] += m['logicalBytes']
                    items.append({**item, 'action': 'MOVE', 'reason': '满足归档条件'})
                else:
                    counts['skippedCount'] += 1; counts['skippedAllocBytes'] += m['allocBytes']
                    items.append({**item, 'action': 'SKIP', 'reason': reason})
            except (OSError, ValueError, KeyError, TypeError) as err:
                counts['unknownCount'] += 1
                items.append({'jobId': name, 'action': 'SKIP', 'reason': str(err)[:200]})
    return {'checkedAt': now, 'enabled': config.get('archiveOutputs') is True, 'dualDisk': dual_disk,
            'disk': {'totalBytes': disk.total, 'usedBytes': disk.used, 'usedRatio': round(ratio, 4),
                     'pressure': pressure, 'thresholdAgeSeconds': PRESSURE_AGE if pressure else NORMAL_AGE},
            'summary': counts, 'items': items}


def sweep(config, root, base, snap, blocked, ctx):
    if snap['trash_errors']:
        return list(snap['trash_errors'])
    _, _, pressure = _disk_pressure(root)
    now, results, candidates, resuming = ctx['clock'](), [], [], set()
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

    latency_fn = ctx['latency_fn'] or (lambda: probe.measure_read_latency_ms((root, base), monotonic=ctx['monotonic']))
    rate_ctrl = ctx['rate_controller'] or probe.RateController(
        monotonic=ctx['monotonic'], sleep=ctx['sleep'], psi_fn=ctx['psi_fn'], latency_fn=latency_fn,
        slow_training_fn=ctx['slow_training_fn'], start_rate=ctx['start_rate'], max_rate=ctx['max_rate'],
        check_interval=ctx['check_interval'], ramp_seconds=ctx['ramp_seconds'], yield_seconds=ctx['yield_seconds'],
    )
    deadline = ctx['monotonic']() + ctx['round_budget']
    for _, jid, key in sorted(candidates, key=lambda item: item[0]):
        if not ctx['check_enabled'](config) or ctx['monotonic']() >= deadline:
            break
        entry = root / 'outputs' / jid
        row = {'jobId': jid, 'kind': 'outputArchive', 'ownerId': key.parts[0], 'project': key.parts[1]}
        try:
            res = migrate(config, root, base, entry, key, snap, rate_ctrl, deadline, ctx)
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


def collect(config, env=None):
    ctx = _env(env)
    if not ctx['check_enabled'](config):
        return []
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
        try:
            snap = _inspect_node(config, root, base / 'projects' if (base / 'projects').exists() else None, ctx)
        except (OSError, ValueError, sqlite3.Error) as err:
            rows = [{'kind': 'outputArchive', 'state': 'CHECK', 'error': f'无法读取节点运行状态，请检查后再迁移：{err}'[:200]}]
        else:
            try:
                rows, blocked = recover(config, root, base, snap, ctx)
            except (OSError, ValueError) as err:
                rows = [{'kind': 'outputArchive', 'state': 'CHECK', 'error': str(err)[:200]}]
            else:
                if ctx['check_enabled'](config):
                    rows.extend(sweep(config, root, base, snap, blocked, ctx))
        s.atomic_json(base / 'last-run.json', {'checkedAt': ctx['clock'](), 'items': rows})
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
