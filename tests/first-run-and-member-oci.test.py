"""First-run OCI preparation status, pull retry backoff, diagnostics, and deleted-member .oci trash."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location('test_' + name.replace('-', '_'), ROOT / 'node' / (name + '.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


oci = load('personal-oci')
store_mod = load('project-store')
diag_mod = load('job-diagnostics')
purge_mod = load('project-purge')

IMAGE = 'docker.io/library/python@sha256:' + 'a' * 64
LOCAL = 'localhost/stargate/python-base:a'


class FirstRunPrepareAndPullRetry(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'state'
        (self.root / 'jobs').mkdir(parents=True, mode=0o700)
        self.state_file = Path(self.temp.name) / 'oci.json'
        self.jid = str(uuid.uuid4())
        self.now = [1000.0]
        self.sleeps = []
        self.engine = oci.PersonalOCI.__new__(oci.PersonalOCI)
        self.engine.s = store_mod
        self.engine.root = self.root
        self.engine.config = {'root': str(self.root)}
        self.engine.owner = 'alice'
        self.engine.policy = {'baseImage': IMAGE}
        self.engine.state_path = lambda slug: self.state_file
        self.engine.monotonic = lambda: self.now[0]
        self.engine.sleep = lambda sec: (self.sleeps.append(sec), self.now.__setitem__(0, self.now[0] + sec))

    def prepare_file(self):
        return self.root / 'jobs' / (self.jid + '.prepare.json')

    def test_pull_retries_transient_proxy_errors_with_doubling_backoff_then_succeeds(self):
        attempts = []
        seen_states = []

        def run(*args, timeout=30):
            if args[0] == 'pull':
                attempts.append(timeout)
                seen_states.append(store_mod.read_json(self.prepare_file()))
                if len(attempts) <= 3:
                    raise ValueError('容器操作失败：Get "https://registry-1.docker.io/v2/": EOF')
                return ''
            if args[0] == 'create':
                seen_states.append(store_mod.read_json(self.prepare_file()))
                return ''
            return ''

        self.engine.run = run
        head = self.engine.workspace_container('demo', job_id=self.jid)
        self.assertIsNotNone(head['container'])
        self.assertEqual(len(attempts), 4)
        self.assertEqual(self.sleeps, [2, 4, 8])
        self.assertEqual([s['step'] for s in seen_states], ['pull_image', 'pull_image', 'pull_image', 'pull_image', 'create_container'])
        self.assertEqual([s.get('attempt') for s in seen_states[:4]], [1, 2, 3, 4])
        self.assertIn('正在准备运行环境，第一次可能要十几分钟', seen_states[0]['message'])
        self.assertIn('第 4 次尝试', seen_states[3]['message'])
        self.assertFalse(self.prepare_file().exists())

    def test_pull_retries_6_times_from_2s_doubling_and_records_retryable_failure(self):
        calls = []

        def run(*args, timeout=30):
            calls.append((args[0], timeout))
            raise ValueError('容器操作失败：EOF')

        self.engine.run = run
        with self.assertRaises(oci.PrepareError) as ctx:
            self.engine.workspace_container('demo', job_id=self.jid)
        self.assertEqual(len(calls), 7)  # 1 initial + 6 retries
        self.assertEqual(self.sleeps, [2, 4, 8, 16, 32, 64])
        self.assertEqual(ctx.exception.step, 'pull_image')
        self.assertTrue(ctx.exception.retryable)
        self.assertIn('下载基础镜像失败（已重试 6 次），可直接重试', str(ctx.exception))
        saved = store_mod.read_json(self.prepare_file())
        self.assertEqual(saved['state'], 'FAILED')
        self.assertEqual(saved['step'], 'pull_image')
        self.assertTrue(saved['retryable'])
        self.assertIn('下载基础镜像失败（已重试 6 次），可直接重试', saved['message'])
        # Diagnostics preserves plain-Chinese prepare error metadata.
        err_info = diag_mod._runner_error(ctx.exception, 'OCI_EXECUTION')
        self.assertEqual(err_info['reason'], 'OCI_PREPARATION')
        self.assertEqual(err_info['step'], 'pull_image')
        self.assertTrue(err_info['retryable'])
        self.assertIn('下载基础镜像失败', err_info['message'])

    def test_pull_respects_1800s_total_time_cap_across_retries(self):
        timeouts = []

        def run(*args, timeout=30):
            timeouts.append(timeout)
            self.now[0] += 700.0
            raise ValueError('容器操作失败：EOF')

        self.engine.run = run
        with self.assertRaises(oci.PrepareError) as ctx:
            self.engine.pull_base_image(IMAGE, job_id=self.jid)
        # Attempt 1: 1800s -> +700s (rem 1100s), sleep 2s (rem 1098s)
        # Attempt 2: 1098s -> +700s (rem 398s), sleep 4s (rem 394s)
        # Attempt 3: 394s -> +700s (rem -306s <= 0) -> stops without sleeping again!
        self.assertEqual(timeouts, [1800.0, 1098.0, 394.0])
        self.assertEqual(self.sleeps, [2, 4])
        self.assertTrue(ctx.exception.retryable)
        self.assertIn('超时', ctx.exception.summary)
        self.assertIn('可直接重试', ctx.exception.summary)

    def test_space_error_stops_immediately_and_marks_not_directly_retryable(self):
        calls = []

        def run(*args, timeout=30):
            calls.append(args[0])
            raise ValueError('容器操作失败：write layer: no space left on device')

        self.engine.run = run
        with self.assertRaises(oci.PrepareError) as ctx:
            self.engine.workspace_container('demo', job_id=self.jid)
        self.assertEqual(calls, ['pull'])
        self.assertEqual(self.sleeps, [])
        self.assertFalse(ctx.exception.retryable)
        saved = store_mod.read_json(self.prepare_file())
        self.assertEqual(saved['state'], 'FAILED')
        self.assertFalse(saved['retryable'])
        self.assertIn('空间或配额不足', saved['message'])

    def test_create_container_failure_records_step_and_retryability(self):
        def run(*args, timeout=30):
            if args[0] == 'pull':
                return ''
            if args[0] == 'create':
                raise ValueError('容器操作失败：overlay busy')
            return ''

        self.engine.run = run
        with self.assertRaises(oci.PrepareError) as ctx:
            self.engine.workspace_container('demo', job_id=self.jid)
        self.assertEqual(ctx.exception.step, 'create_container')
        self.assertTrue(ctx.exception.retryable)
        saved = store_mod.read_json(self.prepare_file())
        self.assertEqual(saved['state'], 'FAILED')
        self.assertEqual(saved['step'], 'create_container')
        self.assertIn('创建项目运行环境失败，可直接重试', saved['message'])

    def test_preload_records_load_image_and_falls_back_to_retrying_pull(self):
        archive = Path(self.temp.name) / 'base.oci.tar'
        archive.write_bytes(b'x')
        self.engine.policy = {'baseImage': IMAGE, 'baseImageArchive': str(archive), 'baseImageLocal': LOCAL}
        steps = []

        def run(*args, timeout=30):
            if args[:2] == ('image', 'exists'):
                raise ValueError('missing')
            if args[0] == 'load':
                steps.append(('load', store_mod.read_json(self.prepare_file())['step']))
                raise ValueError('bad archive')
            if args[0] == 'pull':
                steps.append(('pull', store_mod.read_json(self.prepare_file())['step']))
                return ''
            return ''

        self.engine.run = run
        self.engine.workspace_container('demo', job_id=self.jid)
        self.assertEqual(steps, [('load', 'load_image'), ('pull', 'pull_image')])
        self.assertFalse(self.prepare_file().exists())


def _load_fixture(name):
    spec = importlib.util.spec_from_file_location('fix_' + name.replace('-', '_'), ROOT / 'tests' / name)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_dir_fixture = _load_fixture('node-friction.test.py')
_sec_fixture = _load_fixture('project-security.test.py')


class NodeExecutorPrepareAndMemberOci(unittest.TestCase):
    setUp = _dir_fixture.DirectoryContract.setUp
    key = _dir_fixture.DirectoryContract.key
    node = _sec_fixture.ProjectContract.node

    def test_executor_job_status_reads_prepare_state_and_interrupted_failure(self):
        node = self.node()
        jid = self.key()
        job = {'id': jid, 'userId': 'alice', 'project': 'demo'}
        pfile = node.ROOT / 'jobs' / (jid + '.prepare.json')
        pfile.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        store_mod.atomic_json(pfile, {
            'state': 'PREPARING', 'step': 'pull_image', 'attempt': 2, 'maxAttempts': 7,
            'attemptId': 'A1', 'message': '正在准备运行环境，第一次可能要十几分钟（下载基础镜像，第 2 次尝试）',
        })
        status = node.job_status(job, 'J1', {'job': {'state': 'RUNNING'}, 'attempts': [{'id': 'A1', 'gpu_indices': [0]}]})
        self.assertEqual(status['preparation']['state'], 'PREPARING')
        self.assertEqual(status['preparation']['step'], 'pull_image')
        self.assertEqual(status['preparation']['attempt'], 2)
        self.assertIsNone(status['error'])

        # Mismatched attemptId is ignored.
        other_attempt = node.job_status(job, 'J1', {'job': {'state': 'RUNNING'}, 'attempts': [{'id': 'A2', 'gpu_indices': [0]}]})
        self.assertNotIn('preparation', other_attempt)

        # Killed mid-prepare (FAILED while file still PREPARING) synthesizes clear failure + retryable.
        killed = node.job_status(job, 'J1', {'job': {'state': 'FAILED'}, 'attempts': [{'id': 'A1', 'exit_code': 137}]})
        self.assertEqual(killed['preparation']['state'], 'FAILED')
        self.assertTrue(killed['preparation']['retryable'])
        self.assertIn('下载基础镜像中断，可直接重试', killed['error'])

        # Explicit FAILED prepare.json populates error & preparation.
        store_mod.atomic_json(pfile, {
            'state': 'FAILED', 'step': 'pull_image', 'retryable': True, 'attemptId': 'A1',
            'message': '下载基础镜像失败（已重试 6 次），可直接重试。',
        })
        failed = node.job_status(job, 'J1', {'job': {'state': 'FAILED'}, 'attempts': [{'id': 'A1', 'exit_code': 125}]})
        self.assertEqual(failed['error'], '下载基础镜像失败（已重试 6 次），可直接重试。')
        self.assertEqual(failed['preparation']['step'], 'pull_image')

        # SUCCEEDED ignores leftover prepare.json.
        done = node.job_status(job, 'J1', {'job': {'state': 'SUCCEEDED'}, 'attempts': [{'id': 'A1', 'exit_code': 0}]})
        self.assertNotIn('preparation', done)

    def test_executor_members_oci_retire_requires_admin_and_trashes_directory(self):
        node = self.node()
        ws = Path(self.config['workspacesRoot'])
        uid = self.key()
        oci_dir = ws / '.oci' / uid
        (oci_dir / 'graph').mkdir(parents=True, mode=0o700)
        (oci_dir / 'graph' / 'layer.bin').write_bytes(b'layer')
        key = self.key()

        with self.assertRaises(ValueError):
            node.process('members.oci.retire', {'userId': uid, 'key': key, 'actor': {'userId': 'u1', 'isAdmin': False}})
        self.assertTrue(oci_dir.exists())

        res = node.process('members.oci.retire', {
            'userId': uid, 'key': key, 'username': 'simtest', 'name': '模拟测试',
            'actor': {'userId': 'admin', 'isAdmin': True},
        })
        self.assertEqual(res['state'], 'TRASHED')
        self.assertEqual(res['kind'], 'oci')
        self.assertFalse(oci_dir.exists())
        self.assertTrue((ws / '.trash' / (key + '.data') / 'graph' / 'layer.bin').is_file())

        absent = node.process('members.oci.retire', {
            'userId': self.key(), 'key': self.key(), 'actor': {'userId': 'admin', 'isAdmin': True},
        })
        self.assertEqual(absent['state'], 'ABSENT')


class DeletedMemberOciTrash(unittest.TestCase):
    setUp = _dir_fixture.DirectoryContract.setUp
    key = _dir_fixture.DirectoryContract.key

    def test_delete_member_oci_moves_to_same_disk_7d_trash_restores_and_expires(self):
        ws = Path(self.config['workspacesRoot'])
        uid = self.key()
        oci_dir = ws / '.oci' / uid
        (oci_dir / 'graph' / 'overlay').mkdir(parents=True, mode=0o700)
        (oci_dir / 'graph' / 'overlay' / 'layer.bin').write_bytes(b'image-layer')
        key = self.key()

        row = self.trash.delete_member_oci(uid, key, {'userId': 'admin', 'isAdmin': True}, username='simtest', name='模拟测试')
        self.assertEqual(row['state'], 'TRASHED')
        self.assertEqual(row['kind'], 'oci')
        self.assertEqual(row['userId'], uid)
        self.assertIn('模拟测试', row['originalPathDisplay'])
        self.assertAlmostEqual(row['retainUntil'] - row['deletedAt'], 7 * 86400, delta=5)
        self.assertFalse(oci_dir.exists())
        self.assertTrue((ws / '.trash' / (key + '.data') / 'graph' / 'overlay' / 'layer.bin').is_file())

        # Retry with the same key is idempotent.
        again = self.trash.delete_member_oci(uid, key, {'userId': 'admin', 'isAdmin': True}, username='simtest', name='模拟测试')
        self.assertEqual(again['state'], 'TRASHED')
        self.assertEqual(again['key'], key)

        # Appears in trash listing and can be restored within 7 days.
        listed = self.trash.listing()['items']
        self.assertTrue(any(item['key'] == key and item['kind'] == 'oci' for item in listed))
        restored = self.trash.restore({'key': key, 'actor': {'userId': 'admin', 'isAdmin': True}})
        self.assertEqual(restored['state'], 'RESTORED')
        self.assertEqual((oci_dir / 'graph' / 'overlay' / 'layer.bin').read_bytes(), b'image-layer')

        # Delete again with a new key, then expire after 7 days -> collect() purges it.
        key2 = self.key()
        row2 = self.trash.delete_member_oci(uid, key2, {'userId': 'admin', 'isAdmin': True})
        self.assertEqual(row2['state'], 'TRASHED')
        orig_rmtree = shutil.rmtree

        def local_rmtree(path, *a, **kw):
            if str(path).startswith('/proc/self/fd/'):
                return orig_rmtree(ws / '.trash' / Path(path).name, *a, **kw)
            return orig_rmtree(path, *a, **kw)

        with patch('time.time', return_value=row2['retainUntil'] + 1), patch.object(purge_mod.shutil, 'rmtree', side_effect=local_rmtree):
            collected = self.trash.collect()
        self.assertEqual([r['state'] for r in collected if r['key'] == key2], ['PURGED'])
        self.assertFalse((ws / '.trash' / (key2 + '.data')).exists())

    def test_absent_member_oci_returns_absent_without_creating_directory(self):
        ws = Path(self.config['workspacesRoot'])
        uid = self.key()
        key = self.key()
        row = self.trash.delete_member_oci(uid, key, {'userId': 'admin', 'isAdmin': True})
        self.assertEqual(row['state'], 'ABSENT')
        self.assertFalse((ws / '.oci' / uid).exists())
        self.assertFalse((ws / '.trash' / (key + '.json')).exists())

    def test_purging_deleted_members_project_never_recreates_deleted_oci_dir(self):
        ws = Path(self.config['workspacesRoot'])
        uid = self.key()
        proj = ws / uid / 'demo'
        (proj / 'code').mkdir(parents=True, mode=0o700)
        store_mod.atomic_json(proj / 'oci.json', {'container': 'gpuq-dev-old', 'image': IMAGE})
        key = self.key()
        self.trash.delete(proj, key, 'project', {'userId': 'admin', 'isAdmin': True}, project='demo', userId=uid)
        # Member's .oci/<uid> is already gone: purging the project must NOT instantiate PersonalOCI or recreate .oci/<uid>.
        orig_rmtree = shutil.rmtree

        def local_rmtree(path, *a, **kw):
            if str(path).startswith('/proc/self/fd/'):
                return orig_rmtree(ws / '.trash' / Path(path).name, *a, **kw)
            return orig_rmtree(path, *a, **kw)

        with patch.object(purge_mod.shutil, 'rmtree', side_effect=local_rmtree):
            row = self.trash.purge({'key': key, 'actor': {'userId': 'admin', 'isAdmin': True}})
        self.assertEqual(row['state'], 'PURGED')
        self.assertFalse((ws / '.oci' / uid).exists())


if __name__ == '__main__':
    unittest.main()
