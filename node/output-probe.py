"""Linux-specific inspection for online output archival: read leases, /proc, mounts and I/O pressure."""
import contextlib, errno, fcntl, os, posixpath, re, signal, subprocess, sys, threading, time
from pathlib import Path

F_SETLEASE = getattr(fcntl, 'F_SETLEASE', 1024 if sys.platform == 'linux' else None)
F_GETLEASE = getattr(fcntl, 'F_GETLEASE', 1025 if sys.platform == 'linux' else None)
LEASE_SUPPORTED = sys.platform == 'linux' and F_SETLEASE is not None and F_GETLEASE is not None

UNIT_RE = re.compile(r'((?:gpuq-[A-Za-z0-9_.-]+|amax-term-[a-f0-9-]+)\.service)')
PSI_SOME_RE = re.compile(r'^some\s+avg10=([0-9]+(?:\.[0-9]+)?)', re.MULTILINE)

MIN_RATE = 8 * 1024**2
FLOOR_RATE = 4 * 1024**2
MAX_RATE = 32 * 1024**2
RAMP_SECONDS = 300.0
PRESSURE_INTERVAL = 10.0
PSI_LIMIT = 10.0
LATENCY_RATIO = 1.20
YIELD_SECONDS = 300.0

_lease_breaks = 0
_sigio_depth = 0
_prev_sigio = None


class LeaseBusyError(BlockingIOError):
    """Another process holds a write FD or writable shared mapping on this file."""


class LeaseUnavailableError(OSError):
    """Read lease could not be checked; caller must fail closed."""


def _on_sigio(signum, frame):
    global _lease_breaks
    _lease_breaks += 1


class LeaseHandle:
    def __init__(self, fd, initial_breaks):
        self.fd, self._initial = fd, initial_breaks

    def intact(self):
        if _lease_breaks != self._initial:
            return False
        try:
            return fcntl.fcntl(self.fd, F_GETLEASE) == fcntl.F_RDLCK
        except OSError:
            return False


@contextlib.contextmanager
def read_lease(fd):
    """Hold Linux F_RDLCK lease on `fd`; raises LeaseBusyError if any writer exists."""
    global _sigio_depth, _prev_sigio
    if not LEASE_SUPPORTED:
        raise LeaseUnavailableError(errno.EOPNOTSUPP, '当前系统不支持文件读租约。')
    installed = threading.current_thread() is threading.main_thread()
    if installed:
        if _sigio_depth == 0:
            _prev_sigio = signal.getsignal(signal.SIGIO)
            signal.signal(signal.SIGIO, _on_sigio)
        _sigio_depth += 1
    acquired = False
    try:
        try:
            fcntl.fcntl(fd, F_SETLEASE, fcntl.F_RDLCK)
            acquired = True
        except OSError as err:
            if err.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                raise LeaseBusyError(err.errno, '文件存在活跃写者或可写共享映射。') from None
            raise LeaseUnavailableError(err.errno, f'无法获取文件读租约：{err.strerror}') from None
        yield LeaseHandle(fd, _lease_breaks)
    finally:
        if acquired:
            with contextlib.suppress(OSError):
                fcntl.fcntl(fd, F_SETLEASE, fcntl.F_UNLCK)
        if installed:
            _sigio_depth -= 1
            if _sigio_depth == 0:
                signal.signal(signal.SIGIO, _prev_sigio)
                _prev_sigio = None


def check_no_writer(fd, *, lease_fn=None):
    """Acquire and immediately release a read lease. Returns False if any writer exists."""
    try:
        with (read_lease if lease_fn is None else lease_fn)(fd):
            return True
    except LeaseBusyError:
        return False


def _decode_mount(value):
    return re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), value)


def parse_mountinfo(text):
    rows = []
    for line in text.splitlines():
        fields = line.partition(' - ')[0].split()
        if len(fields) >= 5:
            rows.append((_decode_mount(fields[4]), fields[2], _decode_mount(fields[3])))
    return rows


def _resolve_mount(path, mount_rows, *, expected_dev=None):
    target = posixpath.normpath(str(path))
    matches = []
    for point, dev, mroot in mount_rows:
        mp = posixpath.normpath(point)
        if target == mp or mp == '/' or target.startswith(mp.rstrip('/') + '/'):
            matches.append((len(mp), dev == expected_dev, mp, dev, posixpath.normpath(mroot)))
    if not matches:
        return None
    same = [m for m in matches if m[1]] if expected_dev is not None else []
    _, _, point, dev, mroot = max(same or matches, key=lambda item: item[0])
    rel = posixpath.relpath(target, point)
    return dev, mroot if rel == '.' else posixpath.normpath(posixpath.join(mroot, rel))


def mount_identity(path, mount_rows, *, st_dev=None):
    dev_key = f'{os.major(st_dev)}:{os.minor(st_dev)}' if st_dev is not None else None
    return _resolve_mount(path, mount_rows, expected_dev=dev_key)


def mount_matches(mount_rows, target_point, expected_identity):
    return expected_identity is not None and _resolve_mount(target_point, mount_rows) == expected_identity


def parse_maps_inodes(text):
    all_refs, write_shared = set(), set()
    for line in text.splitlines():
        fields = line.split(None, 5)
        if len(fields) < 5 or ':' not in fields[3] or not fields[4].isdigit():
            continue
        ino = int(fields[4])
        if ino == 0:
            continue
        maj_s, min_s = fields[3].split(':', 1)
        try:
            ident = (os.makedev(int(maj_s, 16), int(min_s, 16)), ino)
        except ValueError:
            continue
        all_refs.add(ident)
        if 'w' in fields[1] and 's' in fields[1]:
            write_shared.add(ident)
    return all_refs, write_shared


def normalize_unit(unit):
    return (unit if unit.endswith('.service') else unit + '.service') if unit else ''


def argv_references(argv, jid, key):
    """Complete path-segment match for /job-outputs/<jid> or /job-archive/<owner>/<project>/<jid>."""
    if not isinstance(argv, list) or not argv:
        return False
    pat = re.compile(
        r'(?<![A-Za-z0-9_./-])(?:/job-outputs/' + re.escape(jid)
        + r'|/job-archive/' + re.escape(str(key).replace('\\', '/')) + r')(?![A-Za-z0-9_.-])'
    )
    return any(isinstance(arg, str) and pat.search(arg) for arg in argv)


class ProcessSnapshot:
    def __init__(self, *, refs=None, write_maps=None, missing_archive=None, live_units=None, unreadable=0):
        self.refs = set() if refs is None else refs
        self.write_maps = set() if write_maps is None else write_maps
        self.missing_archive = [] if missing_archive is None else missing_archive
        self.live_units = set() if live_units is None else live_units
        self.unreadable = unreadable

    def blocks_tree(self, inodes):
        return bool(self.refs & inodes)

    def has_write_map(self, inodes):
        return bool(self.write_maps & inodes)

    def missing_archive_reason(self, owner, jid, key):
        """A container missing the archive mount blocks same-owner outputs, explicit argv refs, or all outputs if owner is unknown."""
        for item in self.missing_archive:
            if item.get('unknown'):
                return '存在无法识别归属且缺少归档挂载的容器'
            if item.get('ownerId') == owner:
                return '同创建人存在缺少归档挂载的运行中容器'
            if argv_references(item.get('argv'), jid, key):
                return '缺少归档挂载的容器参数明确引用了该输出'
        return None


def scan_processes(outputs_dir, archive_projects, *, proc_root=None, self_pid=None,
                   unit_to_job=None, job_specs=None, terminal_specs=None,
                   outputs_mount_id=None, archive_mount_id=None):
    """Single-pass read-only scan of readable /proc entries for open references, writable maps, and missing archive mounts."""
    proc = Path('/proc') if proc_root is None else Path(proc_root)
    if not proc.exists():
        if proc_root is None and sys.platform != 'linux':
            return ProcessSnapshot()
        raise FileNotFoundError(f'无法访问进程目录：{proc}')
    me = os.getpid() if self_pid is None else self_pid
    unit_map = {normalize_unit(k): v for k, v in (unit_to_job or {}).items()}
    jobs, terms = job_specs or {}, terminal_specs or {}

    if outputs_mount_id is None and outputs_dir is not None:
        with contextlib.suppress(OSError):
            self_mounts = parse_mountinfo((proc / 'self' / 'mountinfo').read_text(encoding='utf-8', errors='replace'))
            outputs_mount_id = mount_identity(Path(outputs_dir).resolve(), self_mounts, st_dev=os.stat(outputs_dir).st_dev)
            if archive_mount_id is None and archive_projects is not None and Path(archive_projects).exists():
                archive_mount_id = mount_identity(Path(archive_projects).resolve(), self_mounts, st_dev=os.stat(archive_projects).st_dev)

    refs, write_maps, missing_archive, live_units = set(), set(), [], set()
    unreadable, mnt_ns_cache, seen_missing = 0, {}, set()

    for entry in os.listdir(proc):
        if not entry.isdigit() or int(entry) == me:
            continue
        pid, pdir, denied = int(entry), proc / entry, False
        unit = None
        with contextlib.suppress(OSError):
            m = UNIT_RE.search((pdir / 'cgroup').read_text(encoding='utf-8', errors='replace'))
            if m:
                unit = m.group(1)
                live_units.add(unit)

        for special in ('cwd', 'root', 'exe'):
            try:
                st = os.stat(pdir / special)
                refs.add((st.st_dev, st.st_ino))
            except PermissionError:
                denied = True
            except OSError:
                pass

        try:
            fd_names = os.listdir(pdir / 'fd')
        except PermissionError:
            denied, fd_names = True, ()
        except OSError:
            fd_names = ()
        for fd_name in fd_names:
            with contextlib.suppress(OSError):
                st = os.stat(pdir / 'fd' / fd_name)
                refs.add((st.st_dev, st.st_ino))

        try:
            m_all, m_ws = parse_maps_inodes((pdir / 'maps').read_text(encoding='utf-8', errors='replace'))
            refs.update(m_all)
            write_maps.update(m_ws)
        except PermissionError:
            denied = True
        except OSError:
            pass

        if outputs_mount_id is not None:
            try:
                ns = os.stat(pdir / 'ns' / 'mnt')
                ns_key = (ns.st_dev, ns.st_ino)
            except OSError:
                ns_key = ('pid', pid)
            if ns_key not in mnt_ns_cache:
                try:
                    m_rows = parse_mountinfo((pdir / 'mountinfo').read_text(encoding='utf-8', errors='replace'))
                    mnt_ns_cache[ns_key] = (
                        mount_matches(m_rows, '/job-outputs', outputs_mount_id),
                        archive_mount_id is not None and mount_matches(m_rows, '/job-archive', archive_mount_id),
                    )
                except PermissionError:
                    denied = True
                    mnt_ns_cache[ns_key] = (False, False)
                except OSError:
                    mnt_ns_cache[ns_key] = (False, False)
            has_out, has_arch = mnt_ns_cache[ns_key]
            if has_out and not has_arch and (ns_key, unit) not in seen_missing:
                seen_missing.add((ns_key, unit))
                spec, jid = None, None
                if unit and unit.startswith('amax-term-'):
                    jid = unit[len('amax-term-'):-len('.service')]
                    spec = terms.get(jid) or jobs.get(jid)
                elif unit and unit in unit_map:
                    jid = unit_map[unit]
                    spec = jobs.get(jid)
                owner = (spec.get('ownerId') or spec.get('userId')) if isinstance(spec, dict) else None
                argv = spec.get('argv') if isinstance(spec, dict) else None
                missing_archive.append({'pid': pid, 'unit': unit, 'jobId': jid, 'ownerId': owner, 'argv': argv, 'unknown': not bool(owner)})

        if denied:
            unreadable += 1

    return ProcessSnapshot(refs=refs, write_maps=write_maps, missing_archive=missing_archive, live_units=live_units, unreadable=unreadable)


def query_systemd_units(run_fn=None):
    cmd = ['/usr/bin/systemctl', '--user', 'list-units', '--all', '--plain', '--no-legend', '--no-pager', 'amax-term-*', 'gpuq-*']
    try:
        if run_fn is not None:
            output = run_fn(cmd)
        else:
            if not Path('/usr/bin/systemctl').exists():
                return None
            uid = os.getuid()
            env = {'PATH': '/usr/bin:/bin', 'HOME': str(Path.home()),
                   'XDG_RUNTIME_DIR': f'/run/user/{uid}', 'DBUS_SESSION_BUS_ADDRESS': f'unix:path=/run/user/{uid}/bus'}
            res = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=2)
            if res.returncode != 0:
                return None
            output = res.stdout
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    states = {}
    for line in (output or '').splitlines():
        fields = line.split()
        if len(fields) >= 4 and fields[0].endswith('.service'):
            a = fields[2]
            states[fields[0]] = True if a in ('active', 'activating', 'deactivating') else False if a in ('inactive', 'failed') else None
    return states


def read_io_psi(path=Path('/proc/pressure/io')):
    try:
        m = PSI_SOME_RE.search(Path(path).read_text(encoding='utf-8', errors='replace'))
        return float(m.group(1)) if m else None
    except OSError:
        return None


def measure_read_latency_ms(paths, *, monotonic=time.monotonic):
    samples = []
    for path in paths or ():
        try:
            t0 = monotonic()
            os.statvfs(path)
            samples.append((monotonic() - t0) * 1000.0)
        except OSError:
            return None
    return max(samples) if samples else None


class RateController:
    """Adaptive single-stream copy pacing: 8 -> 16 -> 32 MiB/s with PSI/latency backoff."""

    def __init__(self, *, monotonic=time.monotonic, sleep=time.sleep, psi_fn=read_io_psi, latency_fn=None,
                 slow_training_fn=None, start_rate=MIN_RATE, max_rate=MAX_RATE,
                 check_interval=PRESSURE_INTERVAL, ramp_seconds=RAMP_SECONDS, yield_seconds=YIELD_SECONDS):
        self.monotonic, self.sleep = monotonic, sleep
        self.psi_fn, self.latency_fn, self.slow_training_fn = psi_fn, latency_fn, slow_training_fn
        self.rate, self.max_rate = start_rate, max_rate
        self.check_interval, self.ramp_seconds, self.yield_seconds = check_interval, ramp_seconds, yield_seconds
        self.last_check = self.stable_since = self.baseline_latency = None
        self.consecutive_high = self.yield_count = 0
        self.halved_under_pressure = False
        self.yielded_seconds = 0.0

    def check_pressure(self, deadline=None):
        now = self.monotonic()
        if self.last_check is not None and now - self.last_check < self.check_interval:
            return True
        self.last_check = now
        psi = self.psi_fn() if self.psi_fn is not None else None
        lat = self.latency_fn() if self.latency_fn is not None else None
        if lat is not None and self.baseline_latency is None and lat > 0:
            self.baseline_latency = lat
        if self.slow_training_fn is not None and self.slow_training_fn():
            return self._yield_backoff(deadline)
        high = (psi is not None and psi >= PSI_LIMIT) or (lat is not None and self.baseline_latency is not None and lat > self.baseline_latency * LATENCY_RATIO)
        if high:
            self.consecutive_high += 1
            self.stable_since = None
            if self.consecutive_high >= 2:
                self.consecutive_high = 0
                if self.halved_under_pressure or self.rate <= FLOOR_RATE:
                    return self._yield_backoff(deadline)
                self.rate = max(FLOOR_RATE, self.rate // 2)
                self.halved_under_pressure = True
            return True
        self.consecutive_high, self.halved_under_pressure = 0, False
        if (self.psi_fn is not None and psi is None) or (self.latency_fn is not None and lat is None) or (psi is None and lat is None):
            self.stable_since = None
            return True
        if self.stable_since is None:
            self.stable_since = now
        elif now - self.stable_since >= self.ramp_seconds and self.rate < self.max_rate:
            self.rate = min(self.max_rate, self.rate * 2)
            self.stable_since = now
        return True

    def _yield_backoff(self, deadline):
        self.rate, self.stable_since, self.consecutive_high, self.halved_under_pressure = MIN_RATE, None, 0, False
        if deadline is not None and self.monotonic() + self.yield_seconds >= deadline:
            return False
        self.yield_count += 1
        self.yielded_seconds += self.yield_seconds
        self.sleep(self.yield_seconds)
        self.last_check = self.monotonic()
        return True

    def pace(self, nbytes, elapsed, deadline=None):
        extra = nbytes / max(1, self.rate) - max(0.0, elapsed)
        if extra > 0:
            if deadline is not None:
                rem = deadline - self.monotonic()
                if rem <= 0:
                    return False
                extra = min(extra, rem)
            self.sleep(extra)
        return self.check_pressure(deadline=deadline)
