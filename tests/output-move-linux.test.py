"""Real Linux dual-filesystem (/dev/shm + temp dir), F_SETLEASE, /proc, and renameat2 tests.

Skipped cleanly on non-Linux hosts (e.g. macOS). Note: /dev/shm (tmpfs) validates real
cross-device semantics, Linux F_SETLEASE(F_RDLCK), /proc scanning, and renameat2, but does
not validate real power-loss durability or ext4/XFS project quota enforcement.
"""
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


def load_module(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), ROOT / 'node' / f'{name}.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(sys.platform == 'linux', 'Linux-only: requires /dev/shm dual-FS, F_SETLEASE, /proc and renameat2')
class LinuxDualFsOutputMove(unittest.TestCase):
    def setUp(self):
        self.hot_tmp = tempfile.TemporaryDirectory(prefix='stargate-hot-')
        self.addCleanup(self.hot_tmp.cleanup)
        self.cold_tmp = tempfile.TemporaryDirectory(dir='/dev/shm', prefix='stargate-cold-')
        self.addCleanup(self.cold_tmp.cleanup)
        self.hot_base = Path(self.hot_tmp.name).resolve()
        self.cold_base = Path(self.cold_tmp.name).resolve()
        os.chmod(self.hot_base, 0o700)
        os.chmod(self.cold_base, 0o700)
        # Verify genuine dual-filesystem setup without root!
        self.assertNotEqual(os.stat(self.hot_base).st_dev, os.stat(self.cold_base).st_dev)

        self.root = self.hot_base / 'state'
        self.workspaces = self.hot_base / 'workspaces'
        self.datasets = self.cold_base / 'datasets'
        self.archive_base = self.cold_base / 'datasets-outputs'
        for p in (self.root, self.workspaces, self.datasets, self.root / 'outputs', self.root / 'jobs', self.root / 'quota'):
            p.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db_path = self.root / 'gpuq.db'
        with sqlite3.connect(self.db_path) as db:
            db.execute('CREATE TABLE jobs (id TEXT, submit_key TEXT, state TEXT, finished_at REAL)')
            db.execute('CREATE TABLE attempts (job_id TEXT, unit_name TEXT)')

        self.config = {
            'root': str(self.root),
            'workspacesRoot': str(self.workspaces),
            'datasetsRoot': str(self.datasets),
            'dataMountPoints': [str(self.hot_base), str(self.cold_base)],
            'database': str(self.db_path),
            'archiveOutputs': True,
        }
        self.archive = load_module('output-archive')
        self.probe = self.archive.probe
        self.store = self.archive.store

        # Allow the temporary directories as configured data mounts while preserving real /proc/<pid> reads!
        real_read_text = Path.read_text
        real_stat = os.stat
        fake_mountinfo = (
            f'1 0 0:1 / / rw - ext4 root rw\n'
            f'2 1 {os.major(os.stat(self.hot_base).st_dev)}:{os.minor(os.stat(self.hot_base).st_dev)} / {self.hot_base} rw - ext4 hot rw\n'
            f'3 1 {os.major(os.stat(self.cold_base).st_dev)}:{os.minor(os.stat(self.cold_base).st_dev)} / {self.cold_base} rw - tmpfs cold rw\n'
        )
        def fake_read_text(path, *args, **kwargs):
            if str(path) == '/proc/self/mountinfo':
                return fake_mountinfo
            return real_read_text(path, *args, **kwargs)
        def fake_stat(path, *args, **kwargs):
            info = real_stat(path, *args, **kwargs)
            if not isinstance(path, int) and os.fspath(path) == '/':
                fields = list(info)
                fields[2] += 999999
                return os.stat_result(fields)
            return info
        vfs = type('VFS', (), {'f_bavail': 100 * 1024**3, 'f_frsize': 1, 'f_blocks': 200 * 1024**3, 'f_bfree': 100 * 1024**3})()
        for p in (
            patch.object(Path, 'read_text', fake_read_text),
            patch('os.stat', fake_stat),
            patch('os.fstatvfs', return_value=vfs),
            patch.object(self.archive.shutil, 'disk_usage', return_value=type('D', (), {'total': 10000, 'used': 5000})()),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.now = [time.time() + 100.0]

    def make_job(self, owner='alice', content=b'linux-real-data', age=25 * 3600):
        jid = str(uuid.uuid4())
        (self.root / 'jobs' / f'{jid}.json').write_text(json.dumps({
            'id': jid, 'ownerId': owner, 'project': 'demo', 'argv': ['python', 'train.py'],
        }))
        with sqlite3.connect(self.db_path) as db:
            db.execute('INSERT INTO jobs VALUES (?,?,?,?)', (jid, jid, 'SUCCEEDED', self.now[0] - age))
        out = self.root / 'outputs' / jid
        out.mkdir(mode=0o700)
        (out / 'sub').mkdir()
        (out / 'sub/model.bin').write_bytes(content)
        self.now[0] = max(self.now[0], time.time() + 10.0)
        return jid, out

    def env(self, **extra):
        base = {'clock': lambda: self.now[0], 'psi_fn': lambda: 0.0, 'latency_fn': lambda: 1.0, 'systemd_fn': lambda cmd: ''}
        base.update(extra)
        return base

    def spawn(self, code, *args):
        proc = subprocess.Popen(
            [sys.executable, '-c', code, *map(str, args)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(lambda: (proc.terminate(), proc.wait(timeout=5)) if proc.poll() is None else None)
        line = proc.stdout.readline().strip()
        if line != 'READY':
            err = proc.stderr.read()
            raise AssertionError(f'helper failed ({line!r}): {err}')
        return proc

    def test_real_linux_lease_detects_writer_map_shared_and_non_dumpable_process(self):
        jid, out = self.make_job(content=b'A' * 4096)
        target = out / 'sub/model.bin'

        # 1. Active write FD held by child process -> real F_SETLEASE(F_RDLCK) returns EAGAIN -> SKIPPED.
        p_wr = self.spawn(
            'import sys, time\nf = open(sys.argv[1], "r+b")\nprint("READY", flush=True)\ntime.sleep(30)\n',
            target,
        )
        rows = self.archive.collect(self.config, env=self.env())
        self.assertFalse(out.is_symlink())
        self.assertEqual(sum(r['count'] for r in rows if r['state'] == 'SKIPPED'), 1)
        p_wr.terminate(); p_wr.wait(timeout=5)

        # 2. Writable MAP_SHARED after closing FD (Timing #1) -> real F_SETLEASE returns EAGAIN -> SKIPPED.
        p_mmap = self.spawn(
            'import mmap, os, sys, time\n'
            'fd = os.open(sys.argv[1], os.O_RDWR)\n'
            'm = mmap.mmap(fd, 4096, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)\n'
            'os.close(fd)\n'
            'm[0:4] = b"BBBB"\n'
            'print("READY", flush=True)\n'
            'time.sleep(30)\n',
            target,
        )
        rows = self.archive.collect(self.config, env=self.env())
        self.assertFalse(out.is_symlink())
        self.assertEqual(sum(r['count'] for r in rows if r['state'] == 'SKIPPED'), 1)
        p_mmap.terminate(); p_mmap.wait(timeout=5)

        # 3. PR_SET_DUMPABLE=0 child holding write FD (Timing #3 unreadable /proc) -> real F_SETLEASE catches it!
        p_nd = self.spawn(
            'import ctypes, sys, time\n'
            'ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\n'  # PR_SET_DUMPABLE = 4
            'f = open(sys.argv[1], "r+b")\n'
            'print("READY", flush=True)\n'
            'time.sleep(30)\n',
            target,
        )
        rows = self.archive.collect(self.config, env=self.env())
        self.assertFalse(out.is_symlink())
        self.assertEqual(sum(r['count'] for r in rows if r['state'] == 'SKIPPED'), 1)
        p_nd.terminate(); p_nd.wait(timeout=5)

        # 4. Real /proc cwd held by child -> real scan_processes sees cwd and skips!
        p_cwd = self.spawn(
            'import os, sys, time\nos.chdir(sys.argv[1])\nprint("READY", flush=True)\ntime.sleep(30)\n',
            out / 'sub',
        )
        rows = self.archive.collect(self.config, env=self.env())
        self.assertFalse(out.is_symlink())
        self.assertEqual(sum(r['count'] for r in rows if r['state'] == 'SKIPPED'), 1)
        p_cwd.terminate(); p_cwd.wait(timeout=5)

        # 5. Once all holders exit: moves across real dual FS (ext4 -> /dev/shm), holds 1h, releases under real lease!
        self.now[0] = time.time() + 10.0
        r1 = self.archive.collect(self.config, env=self.env())
        self.assertEqual([r['state'] for r in r1 if r['jobId'] == jid], ['ARCHIVED'])
        self.assertTrue(out.is_symlink())
        cold = self.archive_base / 'projects' / 'alice' / 'demo' / jid
        self.assertEqual((cold / 'sub/model.bin').read_bytes()[:4], b'BBBB')
        self.assertNotEqual(os.stat(cold).st_dev, os.stat(self.root).st_dev)

        self.now[0] += 3601
        r2 = self.archive.collect(self.config, env=self.env())
        self.assertEqual([r['state'] for r in r2 if r['jobId'] == jid], ['RELEASED'])
        self.assertFalse((self.root / '.output-switch' / 'v3' / jid).exists())
        self.assertEqual((cold / 'sub/model.bin').read_bytes()[:4], b'BBBB')

    def test_real_linux_renameat2_noreplace_rejects_existing_empty_dir(self):
        # Verify real Linux renameat2(RENAME_NOREPLACE) refuses an existing empty directory on /dev/shm.
        src = self.cold_base / 'src-dir'; src.mkdir()
        (src / 'f').write_bytes(b'ok')
        dst = self.cold_base / 'dst-empty'; dst.mkdir()
        with self.archive.s.directory(self.cold_base) as pfd:
            with self.assertRaises(FileExistsError):
                self.archive.rename_at(pfd, 'src-dir', pfd, 'dst-empty', exchange=False)
        self.assertTrue((src / 'f').exists())

    def test_real_linux_dual_fs_busy_old_lock_and_crash_recovery(self):
        # Old runner holding .output-use while two outputs move and recover from exchange crash on real dual FS!
        j_k, _ = self.make_job(content=b'K-linux')
        j_l, _ = self.make_job(content=b'L-linux')
        p_old = self.spawn(
            'import fcntl, os, sys, time\n'
            'fd = os.open(sys.argv[1], os.O_RDONLY | os.O_CREAT, 0o600)\n'
            'fcntl.flock(fd, fcntl.LOCK_SH)\n'
            'print("READY", flush=True)\n'
            'time.sleep(30)\n',
            self.root / '.output-use',
        )
        class InjectedCrash(BaseException):
            pass
        tripped = []
        def crash_k(stage, jid, detail):
            if stage == 'after_exchange_parent_fsync_before_hold_tx' and jid == j_k and not tripped:
                tripped.append(True)
                raise InjectedCrash('injected power loss after exchange')
        with self.assertRaises(InjectedCrash):
            self.archive.collect(self.config, env=self.env(hook=crash_k))
        self.assertTrue(tripped)
        # Double recovery reconciles j_k to HOLD and archives j_l cleanly while old lock still held!
        r1 = self.archive.collect(self.config, env=self.env())
        r2 = self.archive.collect(self.config, env=self.env())
        by1 = {r['jobId']: r['state'] for r in r1}
        self.assertEqual(by1.get(j_k), 'HOLD')
        self.assertIn(by1.get(j_l), ('ARCHIVED', None))
        if by1.get(j_l) is None:
            self.assertEqual((self.archive_base / 'projects' / 'alice' / 'demo' / j_l / 'sub/model.bin').read_bytes(), b'L-linux')
        self.assertEqual([r for r in r2 if r['jobId'] == j_k], [])
        self.assertIsNone(p_old.poll())
        p_old.terminate(); p_old.wait(timeout=5)

    def test_real_linux_safe_symlinks_and_mknod_socket_across_dual_fs(self):
        import stat
        jid, out = self.make_job(content=b'sock-and-link')
        (out / 'abs-link').symlink_to('/workspace/train.py')
        (out / 'rel-link').symlink_to('sub/model.bin')
        os.mknod(out / 'ipc.sock', stat.S_IFSOCK | 0o600, 0)
        self.now[0] = time.time() + 10.0

        r1 = self.archive.collect(self.config, env=self.env())
        self.assertEqual([r['state'] for r in r1 if r['jobId'] == jid], ['ARCHIVED'])
        cold = self.archive_base / 'projects' / 'alice' / 'demo' / jid
        self.assertEqual(os.readlink(cold / 'abs-link'), '/workspace/train.py')
        self.assertEqual(os.readlink(cold / 'rel-link'), 'sub/model.bin')
        self.assertTrue(stat.S_ISSOCK(os.lstat(cold / 'ipc.sock').st_mode))

        self.now[0] += 3601
        r2 = self.archive.collect(self.config, env=self.env())
        self.assertEqual([r['state'] for r in r2 if r['jobId'] == jid], ['RELEASED'])
        self.assertFalse((self.root / '.output-switch' / 'v3' / jid).exists())

    def test_real_linux_review2_edit_on_cold_extends_hold_and_releases_after_7d(self):
        jid, _ = self.make_job(content=b'linux-edit')
        self.assertEqual([r['state'] for r in self.archive.collect(self.config, env=self.env()) if r.get('jobId') == jid], ['ARCHIVED'])
        cold = self.archive_base / 'projects' / 'alice' / 'demo' / jid
        (cold / 'eval.json').write_text('{}')
        self.now[0] += 3601
        self.assertEqual([r['state'] for r in self.archive.collect(self.config, env=self.env()) if r.get('jobId') == jid], ['HOLD'])
        self.now[0] += 7 * 86400
        self.assertEqual([r['state'] for r in self.archive.collect(self.config, env=self.env()) if r.get('jobId') == jid], ['RELEASED'])
        self.assertEqual((cold / 'eval.json').read_text(), '{}')


if __name__ == '__main__':
    unittest.main()
