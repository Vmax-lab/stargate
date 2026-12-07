"""Reboot that reorders GPU indices: real SQLite, fake nvidia-smi/systemd."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'gpuq'))
from gpuq.backends import GpuDevice, SystemdUnitStatus, UnitNotFoundError
from gpuq.config import Config
from gpuq.constants import AttemptState, JobState
from gpuq.coordinator import Coordinator
from gpuq.store import Store
from gpuq.submission import validate_submission

UUIDS = ('GPU-a', 'GPU-b')


class RebootIndexDriftTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.now = 1000.0
        self.config = Config(root=root, db_path=root / 'state.db', log_dir=root / 'logs',
                             control_dir=root / 'control', socket_path=root / 'gpuq.sock',
                             managed_gpu_uuids=UUIDS, allowed_uid=os.getuid(), observe_only=False)
        self.config.log_dir.mkdir()
        self.config.control_dir.mkdir()
        self.store = Store(self.config.db_path).initialize()
        self.addCleanup(self.store.close)
        self.systemd = Mock()
        self.systemd.status.side_effect = UnitNotFoundError('systemd unit is not loaded')
        # After the repair the two cards enumerate in swapped order.
        self.gpus = Mock()
        self.gpus.snapshot.return_value = (
            GpuDevice(0, 'GPU-b', 24000, 15, 23985, 0, ()),
            GpuDevice(1, 'GPU-a', 24000, 15, 23985, 0, ()),
        )
        self.coordinator = Coordinator(self.config, self.store, self.gpus, self.systemd,
                                       boot_id='new-boot', clock=lambda: self.now,
                                       cgroup_for_pid=lambda pid: None)

    def running(self, gpu_uuid, index, *, boot_id='old-boot'):
        raw = {'submit_key': str(uuid.uuid4()), 'name': 'test', 'owner': 'test-user',
               'priority': 2, 'dispatch_mode': 'queue', 'yield_policy': 'never',
               'checkpoint_capability': 'none', 'restart_policy': 'never', 'gpu_count': 1,
               'placement': 'any', 'requested_gpu_uuids': [], 'argv': [sys.executable, '-c', 'pass'],
               'cwd': str(self.config.root), 'env': {}}
        job = self.store.submit_job(validate_submission(raw, 1, managed_gpu_uuids=UUIDS))
        aid = 'A' + uuid.uuid4().hex
        control, log = self.coordinator._create_attempt_paths(job['id'], aid)
        self.store.create_attempt(job['id'], attempt_id=aid, state=AttemptState.RUNNING,
                                  gpu_uuids=[gpu_uuid], gpu_indices=[index],
                                  unit_name='gpuq-' + aid.lower(), unit_token='attempt:' + aid,
                                  boot_id=boot_id, invocation_id='a' * 32,
                                  control_dir=str(control), log_path=str(log))
        self.store.acquire_leases(job['id'], aid, {gpu_uuid: index})
        self.store.update_job(job['id'], state=JobState.RUNNING)
        return job, aid

    def ticks(self, count=6):
        for _ in range(count):
            self.coordinator.tick()
            self.now += 1.2

    def test_canceled_attempts_from_previous_boot_release_after_reorder(self):
        jobs = [self.running('GPU-a', 0), self.running('GPU-b', 1)]
        for job, _ in jobs:  # cancel while degraded, as the portal did on 4090-6
            self.coordinator.handle_api('cancel', {'job_id': job['id']})
        self.ticks()
        self.assertEqual(self.coordinator.health_name, 'ok', self.coordinator._last_error)
        self.assertEqual(self.store.list_leases(), [])
        for job, aid in jobs:
            self.assertEqual(self.store.get_attempt(aid)['state'], 'CANCELED')
            self.assertEqual(self.store.get_job(job['id'])['state'], 'CANCELED')
        self.systemd.terminate.assert_not_called()
        self.systemd.kill.assert_not_called()

    def test_running_attempt_from_previous_boot_is_failed_not_left_leased(self):
        job, aid = self.running('GPU-a', 0)
        self.ticks()
        self.assertEqual(self.coordinator.health_name, 'ok', self.coordinator._last_error)
        self.assertEqual(self.store.get_attempt(aid)['state'], 'EXITED_FAILURE')
        self.assertEqual(self.store.list_leases(), [])

    def test_same_boot_index_change_still_fails_closed(self):
        _, aid = self.running('GPU-a', 0, boot_id='new-boot')
        self.ticks()
        self.assertEqual(self.coordinator.health_name, 'degraded')
        self.assertIn('lease GPU index changed', self.coordinator._last_error)
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_loaded_unit_with_changed_index_still_fails_closed(self):
        _, aid = self.running('GPU-a', 0)
        self.systemd.status.side_effect = None
        self.systemd.status.return_value = SystemdUnitStatus(
            unit_name='gpuq-' + aid.lower() + '.service',
            description='GPUQ managed job token:attempt:' + aid, invocation_id='a' * 32,
            control_group='/user.slice/test/gpuq-' + aid.lower() + '.service', main_pid=4242,
            exec_main_status=0, result='success', active_state='active', sub_state='running',
            load_state='loaded', exec_main_code='0')
        self.ticks()
        self.assertEqual(self.coordinator.health_name, 'degraded')
        self.assertIn('lease GPU index changed', self.coordinator._last_error)
        self.assertEqual(self.store.get_attempt(aid)['state'], 'RUNNING')
        self.assertEqual(len(self.store.list_leases()), 1)


if __name__ == '__main__':
    unittest.main()
