"""CPU-only jobs (gpu_count 0): store contract, v13->v14 migration, scheduling."""
import contextlib
import io
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'gpuq'))
from gpuq.backends import GpuDevice
from gpuq.config import Config
from gpuq.constants import AttemptState, JobState, STORE_SCHEMA_VERSION
from gpuq.coordinator import Coordinator, GpuFenceAuditError
from gpuq import cli, cluster, cluster_node, store as store_module
from gpuq.policy import select_victims
from gpuq.store import Store, StoreConflictError, StoreError
from gpuq.submission import validate_submission

TABLES = ('settings', 'jobs', 'attempts', 'actions', 'events', 'leases', 'gpu_allocation_history',
          'scale_up_plans', 'scale_up_reservations', 'attempt_progress', 'schema_meta')


def raw_job(root, **overrides):
    raw = {
        'submit_key': str(uuid.uuid4()), 'name': 'test', 'owner': 'test-user',
        'priority': 2, 'dispatch_mode': 'queue', 'yield_policy': 'never',
        'checkpoint_capability': 'none', 'restart_policy': 'never',
        'gpu_count': 1, 'placement': 'any', 'requested_gpu_uuids': [],
        'argv': [sys.executable, '-c', 'pass'], 'cwd': str(root), 'env': {}, **overrides,
    }
    return validate_submission(raw, 4, managed_gpu_uuids=tuple(f'GPU-{i}' for i in range(4)))


def old_schema_statements():
    """The version-13 schema: the current one with the two old CHECKs restored."""
    result = []
    for sql in store_module._SCHEMA_STATEMENTS:
        if sql.startswith('CREATE TABLE jobs'):
            for new, old in (('gpu_count >= 0', 'gpu_count > 0'), ('min_gpu_count >= 0 AND', 'min_gpu_count > 0 AND')):
                assert new in sql
                sql = sql.replace(new, old, 1)
        result.append(sql)
    return result


def dump(path):
    connection = sqlite3.connect(str(path))
    try:
        return {t: connection.execute(f'SELECT * FROM {t} ORDER BY 1, 2').fetchall() for t in TABLES}
    finally:
        connection.close()


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.path = self.root / 'state.db'
        connection = sqlite3.connect(str(self.path))
        for sql in old_schema_statements():
            connection.execute(sql)
        connection.execute('INSERT INTO schema_meta VALUES (1, 13, 1.0)')
        connection.execute(f'PRAGMA application_id={store_module.APPLICATION_ID}')
        connection.execute('PRAGMA user_version=13')
        connection.commit()
        connection.close()
        with patch.object(Store, '_upgrade_schema'):
            store = Store(self.path).open()
            try:
                self.populate(store)
            finally:
                store.close()
        self.before = dump(self.path)

    def populate(self, store):
        self.jobs = [store.submit_job(raw_job(self.root, name=f'job{i}')) for i in range(4)]
        a, b, c, d = self.jobs
        att = store.create_attempt(a['id'], attempt_id='A1', state=AttemptState.RUNNING, gpu_uuids=['GPU-0'],
                                   gpu_indices=[0], unit_name='u1', unit_token='t1')
        store.acquire_leases(a['id'], 'A1', {'GPU-0': 0})
        store.update_job(a['id'], state=JobState.RUNNING)
        store.enqueue_action(job_id=a['id'], attempt_id='A1', action_type='START_UNIT', payload={'x': 1},
                             dedupe_key='start:A1', available_at=1.0)
        store.append_event('E', job_id=a['id'], attempt_id='A1', payload={})
        store.create_attempt(b['id'], attempt_id='A2', state=AttemptState.EXITED_SUCCESS, gpu_uuids=['GPU-1'],
                             gpu_indices=[1], unit_name='u2', unit_token='t2')
        store.update_job(b['id'], state=JobState.SUCCEEDED)
        store.update_job(c['id'], state=JobState.CANCELED)

    def test_upgrade_preserves_everything_and_relaxes_constraints(self):
        old = sqlite3.connect(str(self.path))
        with self.assertRaises(sqlite3.IntegrityError):
            old.execute("UPDATE jobs SET gpu_count=0, min_gpu_count=0")
        old.close()
        store = Store(self.path).open()
        self.addCleanup(store.close)
        self.assertEqual(store.check_integrity()['schema_version'], STORE_SCHEMA_VERSION)
        self.assertTrue(store.check_integrity()['foreign_keys'])
        after = dump(self.path)
        for table in TABLES:
            if table == 'schema_meta':
                continue
            self.assertEqual(after[table], self.before[table], table)
        self.assertEqual(after['schema_meta'][0][1], STORE_SCHEMA_VERSION)
        backups = list(self.root.glob('state.db.before-v14-*.bak'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(dump(backups[0]), self.before)
        # Same final schema as a fresh database.
        fresh = Store(self.root / 'fresh.db').initialize()
        self.addCleanup(fresh.close)
        def schema(p):
            c = sqlite3.connect(str(p))
            return sorted((r[0], r[1], r[2]) for r in c.execute(
                "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name<>'schema_meta'"))
        self.assertEqual(schema(self.path), schema(self.root / 'fresh.db'))
        # Reopen: no second backup, no second upgrade.
        store.close(); store.open()
        self.assertEqual(len(list(self.root.glob('state.db.before-v14-*.bak'))), 1)

    def test_triggers_and_cascades_still_work_and_cpu_job_runs(self):
        store = Store(self.path).open()
        self.addCleanup(store.close)
        conn = store._get_connection()
        with self.assertRaises(sqlite3.IntegrityError):
            conn.execute("INSERT INTO leases VALUES ('GPU-0', 0, ?, 'A2', 1, 1, 'x')", (self.jobs[1]['id'],))
        with self.assertRaises(sqlite3.DatabaseError):  # lease trigger: GPU-0 is held by A1
            conn.execute("INSERT INTO leases VALUES ('GPU-0', 0, ?, 'A2', 1, 1, 'x')", (self.jobs[0]['id'],))
        with self.assertRaises(sqlite3.DatabaseError):  # requested-UUID trigger still fires
            conn.execute("UPDATE jobs SET requested_gpu_uuids_json='[1]' WHERE id=?", (self.jobs[0]['id'],))
        cpu = store.submit_job(raw_job(self.root, gpu_count=0))
        self.assertEqual((cpu['gpu_count'], cpu['min_gpu_count']), (0, 0))
        attempt = store.create_attempt(cpu['id'], state=AttemptState.PLANNED)
        self.assertEqual(store.acquire_leases(cpu['id'], attempt['id'], {}), [])
        store.update_job(cpu['id'], state=JobState.STARTING, expected_states=[JobState.PENDING])
        store.update_attempt(attempt['id'], state=AttemptState.RUNNING)
        store.update_job(cpu['id'], state=JobState.RUNNING)
        store.update_attempt(attempt['id'], state=AttemptState.EXITED_SUCCESS)
        store.update_job(cpu['id'], state=JobState.SUCCEEDED)
        self.assertEqual(store.list_leases(job_id=cpu['id']), [])
        self.assertEqual(store.get_attempt(attempt['id'])['gpu_uuids'], [])
        # Deleting a job still cascades to its attempts (foreign keys are intact).
        conn.execute('DELETE FROM jobs WHERE id=?', (self.jobs[1]['id'],))
        self.assertEqual(conn.execute("SELECT count(*) FROM attempts WHERE id='A2'").fetchone()[0], 0)

    def test_not_enough_disk_leaves_database_untouched(self):
        usage = Mock(free=0)
        with patch('gpuq.store_migrate.shutil.disk_usage', return_value=usage):
            with self.assertRaises(StoreError) as caught:
                Store(self.path).open()
        self.assertIn('not enough free disk space', str(caught.exception))
        self.assertEqual(dump(self.path), self.before)
        self.assertEqual(sqlite3.connect(str(self.path)).execute('PRAGMA user_version').fetchone()[0], 13)

    def test_failed_rebuild_rolls_back(self):
        from gpuq.store_migrate import upgrade_to_cpu_jobs
        connection = sqlite3.connect(str(self.path), isolation_level=None)
        with self.assertRaises(sqlite3.Error):
            upgrade_to_cpu_jobs(connection, self.path, 'CREATE TABLE jobs (id TEXT PRIMARY KEY, bogus', lambda: 1.0)
        self.assertEqual(connection.execute('PRAGMA user_version').fetchone()[0], 13)
        connection.close()
        self.assertEqual(dump(self.path), self.before)


class CpuOnlyStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.store = Store(self.root / 'state.db').initialize()
        self.addCleanup(self.store.close)

    def test_validation(self):
        job = self.store.submit_job(raw_job(self.root, gpu_count=0))
        self.assertEqual(job['placement'], 'any')
        for bad in ({'gpu_count': -1}, {'gpu_count': 0, 'min_gpu_count': 1},
                    {'gpu_count': 0, 'elastic_gpu_count': True}, {'gpu_count': 2, 'min_gpu_count': 0, 'elastic_gpu_count': True},
                    {'gpu_count': 0, 'placement': 'pinned', 'requested_gpu_uuids': ['GPU-0']},
                    {'gpu_count': 0, 'share_gpu': True, 'vram_mb': 1}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                raw_job(self.root, **bad)

    def test_gpu_assignment_rules(self):
        cpu = self.store.submit_job(raw_job(self.root, gpu_count=0))
        gpu = self.store.submit_job(raw_job(self.root))
        with self.assertRaises(StoreConflictError):
            self.store.create_attempt(cpu['id'], gpu_uuids=['GPU-0'], gpu_indices=[0])
        attempt = self.store.create_attempt(cpu['id'])
        with self.assertRaises(StoreConflictError):
            self.store.acquire_leases(cpu['id'], attempt['id'], {'GPU-0': 0})
        gattempt = self.store.create_attempt(gpu['id'])
        with self.assertRaises(ValueError):
            self.store.acquire_leases(gpu['id'], gattempt['id'], {})
        with self.assertRaises(StoreConflictError):
            self.store.acquire_leases(gpu['id'], gattempt['id'], {'GPU-0': 0, 'GPU-1': 1})

    def test_cpu_requester_preempts_nothing(self):
        self.assertEqual(select_victims(requester_priority=4, requester_gpu_count=0, free_gpu_count=0,
                                        dispatch_mode='preempt-now', candidates=[]), ())


class CpuOnlySchedulerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.config = Config(
            root=self.root, db_path=self.root / 'state.db', log_dir=self.root / 'logs',
            control_dir=self.root / 'control', socket_path=Path(f'/run/user/{os.getuid()}/gpuq-test.sock'),
            managed_gpu_uuids=tuple(f'GPU-{i}' for i in range(2)), allowed_uid=os.getuid(), observe_only=False)
        self.config.log_dir.mkdir()
        self.config.control_dir.mkdir()
        self.store = Store(self.config.db_path).initialize()
        self.addCleanup(self.store.close)
        self.coordinator = Coordinator(self.config, self.store, Mock(), Mock(), boot_id='test-boot')
        self.coordinator._snapshot = tuple(GpuDevice(i, f'GPU-{i}', 24000, 1000, 23000, 0, (1000 + i,)) for i in range(2))
        self.coordinator._idle_counts = {f'GPU-{i}': 0 for i in range(2)}

    def submit(self, **kw):
        raw = raw_job(self.root, **kw)
        raw = validate_submission({**raw}, 2, managed_gpu_uuids=self.config.managed_gpu_uuids)
        return self.store.submit_job(raw)

    def running_gpu(self, index, **kw):
        job = self.submit(**kw)
        aid = 'A' + uuid.uuid4().hex
        control, log = self.coordinator._create_attempt_paths(job['id'], aid)
        self.store.create_attempt(job['id'], attempt_id=aid, state=AttemptState.RUNNING, gpu_uuids=[f'GPU-{index}'],
                                  gpu_indices=[index], unit_name='u' + aid, unit_token='t' + aid, boot_id='test-boot',
                                  invocation_id='a' * 32, control_dir=str(control), log_path=str(log))
        self.store.acquire_leases(job['id'], aid, {f'GPU-{index}': index})
        self.store.update_job(job['id'], state=JobState.RUNNING)
        return job

    def test_cpu_job_runs_while_all_gpus_busy_and_takes_no_lease(self):
        victims = [self.running_gpu(i, priority=0, yield_policy='now') for i in range(2)]
        blocked = self.submit(priority=0, dispatch_mode='queue')           # GPU job that must wait
        cpu = self.submit(priority=4, gpu_count=0, dispatch_mode='preempt-now')
        self.coordinator._schedule()
        self.assertEqual(self.store.get_job(cpu['id'])['state'], 'STARTING')
        attempt = self.store.list_attempts(job_id=cpu['id'])[0]
        self.assertEqual((attempt['gpu_uuids'], attempt['gpu_indices']), ([], []))
        self.assertEqual(self.store.list_leases(job_id=cpu['id']), [])
        self.assertEqual(len(self.store.list_leases()), 2)
        starts = [a for a in self.store.list_actions() if a['action_type'] == 'START_UNIT']
        self.assertEqual([a['job_id'] for a in starts], [cpu['id']])
        self.assertEqual(starts[0]['payload']['env']['NVIDIA_VISIBLE_DEVICES'], 'void')
        self.assertEqual(starts[0]['payload']['env']['CUDA_VISIBLE_DEVICES'], '')
        self.assertEqual(self.store.get_job(blocked['id'])['state'], 'PENDING')
        for v in victims:                      # nothing preempted for or by the CPU job
            self.assertEqual(self.store.get_job(v['id'])['state'], 'RUNNING')

    def test_cpu_attempt_is_never_a_victim_and_passes_fence_audit(self):
        cpu = self.submit(gpu_count=0, yield_policy='now', priority=0)
        aid = 'A' + uuid.uuid4().hex
        control, log = self.coordinator._create_attempt_paths(cpu['id'], aid)
        self.store.create_attempt(cpu['id'], attempt_id=aid, state=AttemptState.RUNNING, unit_name='u', unit_token='t',
                                  boot_id='test-boot', invocation_id='a' * 32, control_dir=str(control), log_path=str(log))
        self.store.update_job(cpu['id'], state=JobState.RUNNING)
        self.assertEqual(self.coordinator._running_candidates(), [])
        attempts = self.store.list_attempts(states=[AttemptState.RUNNING])
        self.coordinator._audit_gpu_fences(attempts, [], [], self.coordinator._snapshot, {})
        # A GPU attempt without a lease bundle is still rejected.
        gpu = self.submit()
        gid = 'A' + uuid.uuid4().hex
        self.store.create_attempt(gpu['id'], attempt_id=gid, state=AttemptState.RUNNING, gpu_uuids=['GPU-0'],
                                  gpu_indices=[0], unit_name='u2', unit_token='t2', boot_id='test-boot')
        with self.assertRaises(GpuFenceAuditError):
            self.coordinator._audit_gpu_fences(self.store.list_attempts(states=[AttemptState.RUNNING]), [], [],
                                               self.coordinator._snapshot, {})

    def test_cpu_job_finishes_and_status_marks_it(self):
        cpu = self.submit(gpu_count=0)
        self.coordinator._schedule()
        attempt = self.store.list_attempts(job_id=cpu['id'])[0]
        status = self.coordinator.handle_api('status', {})
        row = next(j for j in status['jobs'] if j['id'] == cpu['id'])
        self.assertIs(row['cpu_only'], True)
        self.assertEqual(row['assigned_gpu_count'], 0)
        self.assertIn('cpu-only-jobs-v1', status['daemon']['capabilities'])
        self.assertEqual(cli._job_placement(row, {}), 'CPU(0卡)')
        self.store.update_attempt(attempt['id'], state=AttemptState.DRAINING, exit_code=0)
        self.store.update_job(cpu['id'], state=JobState.RUNNING)
        self.coordinator._finalize_attempt(self.store.get_attempt(attempt['id']))
        self.assertEqual(self.store.get_job(cpu['id'])['state'], 'SUCCEEDED')

    def test_count_required_before_local_or_remote_submission(self):
        for options in ([], ['--slice'], ['--gpu', '0'], ['--gpu-indices', '0,1'],
                        ['--hosts', 'all'], ['--host', 'fixture']):
            error = io.StringIO()
            with self.subTest(options=options), contextlib.redirect_stderr(error):
                with self.assertRaises(SystemExit):
                    cli.build_parser().parse_args(['run', *options, '--', sys.executable])
                for hint in ('-g 0', '-g 1', '--cpu-only'):
                    self.assertIn(hint, error.getvalue())

    def test_zero_and_alias_are_the_same_before_dispatch(self):
        for action in ('submit', 'run'):
            for options in (['-g', '0'], ['--gpus', '0'], ['--cpu-only']):
                with self.subTest(options=options), patch.object(Config, 'from_json', return_value=self.config):
                    args = cli.build_parser().parse_args([action, *options, '--cwd', str(self.root), '--', sys.executable])
                    _, spec = cli.prepare_submission(args)
                    self.assertEqual((spec['gpu_count'], spec['min_gpu_count'], spec['placement']), (0, 0, 'any'))
                    self.assertEqual(spec['requested_gpu_uuids'], [])
        with patch.object(cluster, 'route_cli', return_value=0) as route:
            self.assertEqual(cli.main(['run', '-g', '0', '--', sys.executable]), 0)
            self.assertEqual(route.call_args.args[0].gpus, 0)

    def test_fixed_cards_need_matching_count_and_zero_rejects_gpu_options(self):
        parser = cli.build_parser()
        for options in (['-g', '-1'], ['-g', '2', '--gpu', '0'], ['-g', '0', '--gpu', '0'],
                        ['--cpu-only', '--gpu', '0'], ['-g', '2', '--slice'], ['-g', '0', '--slice'],
                        ['-g', '0', '--min-gpus', '1'], ['-g', '0', '--elastic-start'],
                        ['-g', '0', '--hami'], ['-g', '0', '--share'], ['-g', '0', '--vram-gb', '1'],
                        ['-g', '0', '--keep-terminal'], ['-g', '0', '--hosts', 'all', '--min-vram-gb', '1']):
            with self.subTest(options=options), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    parser.parse_args(['submit', *options, '--', sys.executable])
        with patch.object(Config, 'from_json', return_value=self.config), \
                patch.object(cli, 'resolve_pinned_gpu_uuids', return_value=['GPU-0', 'GPU-1']):
            args = parser.parse_args(['run', '-g', '2', '--gpu', '0,1', '--cwd', str(self.root), '--', sys.executable])
            _, spec = cli.prepare_submission(args)
            self.assertEqual((spec['placement'], spec['gpu_count']), ('pinned', 2))
        self.assertTrue(parser.parse_args(['run', '-g', '1', '--slice', '--', sys.executable]).slice)

    def test_fleet_zero_reaches_start_without_preempting_or_leasing(self):
        self.coordinator._set_health('ok')
        for i in range(2):
            self.running_gpu(i, priority=0, yield_policy='now')
        inventory = {'hosts': {'fixture': {}}}
        for options in (['-g', '0'], ['--cpu-only']):
            key = str(uuid.uuid4())
            spec = dict(hosts=['fixture'], args=['run', *options, '--cwd', str(self.root),
                        '--submit-key', key, '--', sys.executable], require_paths=[], require_modules=[],
                        gpu_model=None, min_vram_mb=0)
            with self.subTest(options=options), patch.object(Config, 'from_json', return_value=self.config):
                cluster.validate_spec(spec, inventory)
                with patch.object(cli.Client, 'call', side_effect=lambda op, data: cluster_node.node_api(self.coordinator, op, data)):
                    offer = cluster_node.preflight('fixture', spec)
                self.assertEqual((offer['kind'], offer['count']), ('idle', 0))
                args = dict(token=str(uuid.uuid4()), submission=offer['submission'], allow_preempt=True)
                result = cluster_node.node_api(self.coordinator, 'fleet_admit', args)
                self.assertEqual(result, cluster_node.node_api(self.coordinator, 'fleet_admit', args))
                self.assertEqual(self.store.get_job(result['job_id'])['state'], 'STARTING')
                self.assertEqual(len(self.store.list_attempts(job_id=result['job_id'])), 1)
                self.assertEqual(self.store.list_leases(job_id=result['job_id']), [])
        self.assertEqual(len(self.store.list_leases()), 2)

    def test_fleet_cpu_respects_dependencies(self):
        self.coordinator._set_health('ok')
        parent = self.running_gpu(0)
        args = dict(token=str(uuid.uuid4()), submission=raw_job(self.root, gpu_count=0, after=[parent['id']]))
        result = cluster_node.node_api(self.coordinator, 'fleet_admit', args)
        self.assertEqual(self.store.get_job(result['job_id'])['state'], 'PENDING')
        self.assertEqual(self.store.list_attempts(job_id=result['job_id']), [])

    def test_cli_cpu_only_flag(self):
        parser = cli.build_parser()
        self.assertTrue(parser.parse_args(['submit', '--cpu-only', '--', '/bin/true']).cpu_only)
        with self.assertRaises(SystemExit):
            parser.parse_args(['submit', '--cpu-only', '-g', '1', '--', '/bin/true'])


if __name__ == '__main__':
    unittest.main()
