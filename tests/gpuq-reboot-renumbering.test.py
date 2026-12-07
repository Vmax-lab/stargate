"""After a reboot the same card may get a new number; work from before it must not stop the node."""
import importlib.util
from pathlib import Path
import unittest

loader = importlib.util.spec_from_file_location('renumber_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
from gpuq.constants import ACTIVE_ATTEMPT_STATES
from gpuq.coordinator import GpuFenceAuditError


class RebootRenumbering(unittest.TestCase):
    setUp = F.SchedulerPriorityTests.setUp
    submit = F.SchedulerPriorityTests.submit
    running = F.SchedulerPriorityTests.running
    snapshot = F.SchedulerPriorityTests.snapshot

    def renumbered(self):
        # GPU-0 used to be card 0 and is card 3 after the reboot.
        order = ['GPU-1', 'GPU-2', 'GPU-3', 'GPU-0']
        self.coordinator._snapshot = tuple(F.GpuDevice(i, uuid, 24000, 0, 24000, 0, ()) for i, uuid in enumerate(order))

    def audit(self):
        store = self.store
        self.coordinator._audit_gpu_fences(store.list_attempts(states=ACTIVE_ATTEMPT_STATES, limit=10_000), store.list_leases(),
                                           store.list_scale_up_reservations(), self.coordinator._snapshot, self.coordinator._statuses)

    def test_work_from_before_a_reboot_does_not_fence_its_old_card_number(self):
        _, attempt = self.running((0,))
        with F.sqlite3.connect(self.config.db_path) as db:
            db.execute("UPDATE attempts SET boot_id='old-boot' WHERE id=?", (attempt['id'],))
        self.renumbered()
        self.audit()

    def test_running_work_of_this_boot_with_a_changed_number_still_stops(self):
        _, attempt = self.running((0,))
        self.coordinator._statuses[attempt['id']] = F.SimpleNamespace(control_group='/' + attempt['id'], main_pid=1,
                                                                      is_cleanup_ready=False)
        self.renumbered()
        with self.assertRaises(GpuFenceAuditError):
            self.audit()


if __name__ == '__main__':
    unittest.main()
