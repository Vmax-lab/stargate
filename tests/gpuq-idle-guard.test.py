"""Release guard, synthetic scheduler runs and fake process handles only."""
from concurrent.futures import Future
from dataclasses import replace
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = spec_from_file_location('guard_fixture', Path(__file__).with_name('gpuq-idle-release.test.py'))
R = module_from_spec(spec)
spec.loader.exec_module(R)
from gpuq import gpu_guard, mig


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.r = r = R.Release()
        self.addCleanup(r.doCleanups)
        r.setUp()
        # Never touch a real PID, even when testing the actual tick.
        fake = patch('gpuq.gpu_guard.stop', return_value=True)
        self.stop = fake.start()
        self.addCleanup(fake.stop)

    def released(self, pair=None):
        r = self.r
        job, aid = r.ready(pair or r.running())
        self.assertTrue(r.release(aid))
        self.stop.assert_not_called()
        self.log = Path(r.store.get_attempt(aid)['log_path'])
        self.assertIn(gpu_guard.RELEASED, self.log.read_text())
        r.groups[42] = r.c._statuses[aid].control_group + '/container'
        return aid

    def immediate(self):
        def submit(fn, *args):
            f = Future()
            f.set_result(fn(*args))
            return f
        self.r.c.gpu_guard.pool.submit = submit

    def test_restart_switch_off_new_holder_and_cpu_process_survive(self):
        r = self.r
        aid = self.released()
        other = r.unit(r.running())
        r.groups[43] = list(r.units.values())[-1].control_group
        r.groups[44] = r.groups[42]  # CPU-only sibling
        r.reboot_daemon(False)
        self.immediate()
        r.whole(R.F.procs(42, 43))
        r.devices = (replace(r.devices[0], compute_pids=(42, 43)), *r.devices[1:])
        r.tick()
        self.stop.assert_not_called()
        r.tick()
        self.assertEqual(self.stop.call_count, 1)
        self.assertEqual(self.stop.call_args.args[:2], (42, r.c._statuses[aid].control_group))
        self.assertFalse(r.c._quarantines)
        self.assertEqual([x['attempt_id'] for x in r.store.list_leases()], [other])
        r.tick()
        r.tick()
        self.assertEqual(self.log.read_text().count(gpu_guard.STOPPED), 1)
        self.assertEqual(r.store.get_attempt(aid)['state'], 'RUNNING')

    def test_graphics_only_failure_wait_and_unknown_dont_allow_sharing(self):
        r = self.r
        self.released()
        self.immediate()
        self.stop.return_value = False
        r.whole(R.F.procs(42))
        shared = dict(share_gpu=True, requested_gpu_uuids=['GPU-0'], vram_mb=1000)
        for _ in range(3):
            r.tick()
            self.assertFalse(r.c._shared_devices_for_job(shared))
            self.assertNotIn('GPU-0', {d.uuid for d in r.c._free_devices()})
        self.assertEqual(self.log.read_text().count(gpu_guard.PENDING), 1)
        self.assertNotIn(gpu_guard.STOPPED, self.log.read_text())
        with patch.object(r.c.gpu_idle.whole, 'poll', return_value={}):
            r.tick()
            self.assertIn('GPU-0', r.c.gpu_guard.blocked)
        r.whole('<missing/>')
        r.tick()
        self.assertIn('GPU-0', r.c.gpu_guard.blocked)
        r.whole(R.F.procs())
        for _ in range(r.config.idle_confirmations):
            r.tick()
        self.assertIn('GPU-0', {d.uuid for d in r.c._free_devices()})
        self.assertTrue(r.c._shared_devices_for_job(shared))

    def test_returned_card_with_a_display_server_can_be_used_again(self):
        r = self.r
        self.released()
        self.immediate()
        r.groups[121] = '/user.slice/user-1000.slice/session-2.scope'
        r.whole(R.F.procs(121))
        for _ in range(r.config.idle_confirmations):
            r.tick()
        self.assertIn('GPU-0', {d.uuid for d in r.c._free_devices()})
        self.stop.assert_not_called()

    def test_stale_empty_graphics_result_cannot_clear_a_newer_compute_process(self):
        r = self.r
        self.released()
        r.whole(R.F.procs())
        self.immediate()
        old = r.devices
        r.devices = (replace(old[0], compute_pids=(42,)), *old[1:])
        r.tick()
        r.devices = old
        r.c.gpu_idle.whole.observed_at = {None: r.now - 2}
        r.tick()
        self.assertIn('GPU-0', r.c.gpu_guard.blocked)
        r.c.gpu_idle.whole.observed_at.clear()
        r.tick()
        self.assertNotIn('GPU-0', r.c.gpu_guard.blocked)

    def test_slice_remap_blocks_only_offending_slice_and_leaves_neighbor_alone(self):
        r = self.r
        m = R.F.M
        self.released(r.on_slice(m.A))
        self.immediate()
        r.provider.listing = m.LISTING.replace(m.A, 'MIG-replaced')
        r.provider.xml = m.query_xml(processes=((1, 0, 42, 10),))
        r.tick()
        self.assertEqual(r.c.gpu_guard.blocked, {'MIG-replaced'})
        self.assertEqual(self.stop.call_args.args[0], 42)
        self.assertIn(m.B, {d.uuid for d in mig.free_slices(r.c)})
        r.provider.xml = m.query_xml(processes=(('N/A', 'N/A', 42, 10),))
        r.tick()
        self.assertFalse(mig.free_slices(r.c))

    def test_old_process_appearing_at_launch_defers_without_quarantining_new_tenant(self):
        from gpuq.coordinator import StartCapacityBlocked
        r = self.r
        self.released()
        r.whole(R.F.procs())
        r.tick()
        r.c._record_start_capacity_block({'attempt_id': 'new'}, StartCapacityBlocked('GPU-0', 0, [42]))
        self.assertFalse(r.c._quarantines)
        self.assertIn('GPU-0', r.c.gpu_guard.blocked)
        self.assertEqual(r.c._idle_counts['GPU-0'], 0)
        self.stop.assert_not_called()

    def test_unattributed_graphics_and_passive_mode_never_signal(self):
        r = self.r
        self.released()
        r.whole(R.F.procs(123))
        r.tick()
        self.assertIn('GPU-0', r.c.gpu_guard.blocked)
        r.c._observe_only = True
        r.whole(R.F.procs(42))
        r.tick()
        self.stop.assert_not_called()

    def test_log_symlink_and_missing_file_are_ignored(self):
        r = self.r
        log = r.root / 'log'
        gpu_guard.note({'log_path': str(log)}, 'message')
        self.assertFalse(log.exists())
        dest = r.root / 'elsewhere'
        dest.write_text('untouched')
        log.symlink_to(dest)
        gpu_guard.note({'log_path': str(log)}, 'message')
        self.assertEqual(dest.read_text(), 'untouched')


class PidTests(unittest.TestCase):
    def test_pin_recheck_subgroup_reuse_and_permission_fallback(self):
        fake = lambda name: patch('gpuq.gpu_guard.' + name, create=True)
        with fake('os.pidfd_open') as pin, fake('os.close') as close, \
             fake('signal.pidfd_send_signal') as send, fake('subprocess.run') as run, \
             fake('os.sysconf') as hz, patch.object(Path, 'read_text') as group, \
             patch.object(Path, 'read_bytes') as stat:
            pin.return_value, hz.return_value = 25, 100
            stat.return_value = b'42 (prog)) ' + b'0 ' * 19 + b'100'
            group.return_value = '0::/unit/sub'
            def stop(when=2):
                return gpu_guard.stop(42, '/unit', when, lambda: 3, 10)
            self.assertFalse(stop(1))
            group.return_value = '0::/unit-other'
            self.assertFalse(stop())
            send.assert_not_called()
            group.return_value = '0::/unit/sub'
            self.assertTrue(stop())
            send.assert_called_once_with(25, gpu_guard.signal.SIGKILL)
            send.side_effect = PermissionError
            run.return_value = SimpleNamespace(returncode=1)
            self.assertFalse(stop())
            self.assertEqual(run.call_args.args[0][-3:], ['42', '100', '/unit'])
            self.assertEqual(close.call_count, 4)
            pin.side_effect = ProcessLookupError
            self.assertFalse(stop())
            self.assertEqual(run.call_count, 1)


if __name__ == '__main__':
    unittest.main()
