"""GPU idle observation using the scheduler fixtures, SQLite and simulated clocks."""
import dataclasses
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

loader = importlib.util.spec_from_file_location('mig_fixture', Path(__file__).with_name('gpuq-mig-slices.test.py'))
M = importlib.util.module_from_spec(loader)
loader.loader.exec_module(M)
from gpuq import gpu_idle
from gpuq.coordinator import Coordinator


def xml(*cards):
    return '<nvidia_smi_log>' + ''.join(f'<gpu><uuid>GPU-{i}</uuid>{table}</gpu>'
                                        for i, table in enumerate(cards)) + '</nvidia_smi_log>'


def procs(*pids):
    return '<processes>' + ''.join(f'<process_info><pid>{pid}</pid><type>G</type>'
                                   '<used_memory>N/A</used_memory></process_info>'
                                   for pid in pids) + '</processes>'


class Observations(unittest.TestCase):
    submit = M.Slices.submit
    running = M.Slices.running
    snapshot = M.Slices.snapshot
    device = M.Slices.device
    refresh = M.Slices.refresh
    on_slice = M.Slices.on_slice

    def setUp(self):
        M.Slices.setUp(self)
        self.c = self.coordinator
        self.now = 1000.
        self.c.monotonic = lambda: self.now
        self.c._observe_only = True
        self.devices = tuple(d for d in self.c._snapshot if not d.mig_parent)
        self.provider.snapshot = lambda: self.devices
        self.units, self.groups = {}, {}
        self.systemd.status.side_effect = lambda unit_name: self.units[unit_name]
        self.c.cgroup_for_pid = self.groups.get
        self.immediate()

    def immediate(self):
        # State-machine tests supply one completed table per simulated step.
        def poll(c, targets, physical, gap):
            if not targets:
                return {}
            wanted = set().union(*targets.values())
            indices = ','.join(str(d.index) for d in physical if d.uuid in wanted)
            return dict.fromkeys(targets, gpu_idle._whole_cards(c.gpu_provider, indices))
        self.c.gpu_idle.whole.poll = poll

    def background(self):
        from concurrent.futures import Future
        sampler = self.c.gpu_idle.whole
        del sampler.poll
        sampler.pool.submit = Mock(side_effect=lambda *args: Future())
        return sampler

    def test_actual_worker_does_not_hold_up_scheduler_or_queue_more_queries(self):
        from threading import Event
        sampler = self.c.gpu_idle.whole
        del sampler.poll
        self.addCleanup(sampler.pool.shutdown)
        self.unit(self.running())
        self.whole(procs())
        started, finish = Event(), Event()
        def wait(*args):
            started.set()
            finish.wait(3)
            return xml(procs())
        with patch.object(self.provider, 'read_text', side_effect=wait) as read:
            try:
                self.tick()
                self.assertTrue(started.wait(2))
                self.assertEqual(self.tick(6), {})
                self.assertFalse(sampler.future.done())
                read.assert_called_once()
            finally:
                finish.set()
            sampler.future.result(2)

    def test_pending_does_not_advance_and_failed_or_late_xml_breaks_continuity(self):
        aid = self.unit(self.running())
        self.whole(procs())
        sampler = self.background()
        self.assertEqual(self.tick(), {})
        sampler.future.set_result({'GPU-0': []})
        first = self.tick()[aid]
        self.assertIs(self.tick(3)[aid], first)
        self.assertIs(self.tick()[aid], first)
        self.assertEqual(sampler.pool.submit.call_count, 2)
        sampler.future.set_result({'GPU-0': []})
        # Delay delivery: count to query start, not to this later tick.
        self.assertEqual(self.tick(2)[aid].seconds, 5)
        self.tick(3)
        sampler.future.set_result({})
        self.assertNotIn(aid, self.tick())
        self.tick(4)
        sampler.future.set_result({'GPU-0': []})
        self.assertNotIn(aid, self.tick(12))
        self.assertEqual(self.c.health_name, 'ok')

    def test_compute_is_immediate_even_with_a_pending_empty_table(self):
        aid = self.unit(self.running())
        self.whole(procs())
        sampler = self.background()
        self.tick()
        old = self.devices
        self.groups[42] = next(iter(self.units.values())).control_group
        self.devices = (dataclasses.replace(old[0], compute_pids=(42,)), *old[1:])
        self.assertTrue(self.tick()[aid].used)
        sampler.future.set_result({'GPU-0': []})
        self.devices = old
        self.assertTrue(self.tick()[aid].used)
        self.devices = (dataclasses.replace(old[0], compute_pids=(42,)), *old[1:])
        self.assertTrue(self.tick(5)[aid].used)
        sampler.pool.submit.assert_called_once()

    def test_unverified_or_changed_target_cannot_use_an_earlier_query(self):
        sampler = self.background()
        target = {'run': ('GPU-0',)}
        def poll(mapping):
            return sampler.poll(self.c, mapping, self.devices, 11)
        poll(target)
        sampler.future.set_result({'GPU-0': []})
        self.assertEqual(poll({'run': ('GPU-1',)}), {})
        self.now += 6
        poll(target)
        self.c.gpu_idle.interrupt()
        sampler.future.set_result({'GPU-0': []})
        self.assertEqual(poll(target), {})

    def unit(self, pair):
        _, attempt = pair
        name = attempt['unit_name']
        self.units[name] = SimpleNamespace(unit_name=name, control_group='/units/' + name,
                                            invocation_id=attempt['invocation_id'], main_pid=0,
                                            active_state='active', sub_state='running',
                                            is_active=True, is_cleanup_ready=False, is_terminal=False)
        return attempt['id']

    def tick(self, elapsed=1):
        self.now += elapsed
        self.c.tick()
        self.assertIn(self.c.health_name, ('ok', 'recovering'), self.c._last_error)
        return self.c.gpu_idle.windows

    def whole(self, *tables):
        self.devices = tuple(dataclasses.replace(d, mig_enabled=False) for d in self.devices)
        self.provider.xml = xml(*tables)

    def test_gang_counts_only_continuous_complete_samples_and_never_releases(self):
        aid = self.unit(self.running((0, 1)))
        self.whole(procs(), procs())
        leases = self.store.list_leases()
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.tick()
        for _ in range(179):
            self.tick(10)
        self.assertFalse(self.tick(9)[aid].due)
        self.assertTrue(self.tick()[aid].due)
        self.assertEqual([entry['gpu_uuid'] for entry in self.store.list_leases()],
                         [entry['gpu_uuid'] for entry in leases])
        self.assertEqual(self.store.list_actions(), [])
        self.groups[12] = next(iter(self.units.values())).control_group + '/pod/ray'
        self.whole(procs(), procs(12))
        used = self.tick()[aid]
        self.assertEqual((used.used, used.seconds), (True, 0))
        self.whole(procs(), procs())
        self.assertEqual(self.tick(3)[aid].seconds, 3)

    def test_shared_card_attribution_uses_attempt_not_submitter_or_total_utilization(self):
        self.whole(procs())
        assign = self.store.acquire_leases
        with patch.object(self.store, "acquire_leases",
                          lambda *args: assign(*args, memory_capacity_mb=23000)):
            shared = dict(placement='pinned', requested_gpu_uuids=['GPU-0'], share_gpu=True, vram_mb=8000)
            first, second = (self.unit(self.running(**shared)) for _ in range(2))
        self.groups[44] = next(iter(self.units.values())).control_group + '/payload/ddp'
        self.devices = (dataclasses.replace(self.devices[0], compute_pids=(44,),
                                             compute_memory_mib={44: None}), *self.devices[1:])
        self.provider.calls.clear()
        self.tick()
        self.tick()
        windows = self.tick(4)
        self.assertTrue(windows[first].used)
        self.assertEqual(windows[second].seconds, 4)
        self.assertEqual(self.provider.calls, [['-q', '-x', '-i', '0']] * 3)
        self.groups.clear()
        self.assertEqual(self.tick(), {})
        self.assertEqual(self.c.health_name, 'ok')

    def test_missing_invalid_or_unattributable_rows_interrupt_only_affected_gang(self):
        first = self.unit(self.running())
        second = self.unit(self.running((1,)))
        self.whole(procs(), procs())
        self.tick()
        self.tick()
        for table in ('', '<processes>N/A</processes>', '<processes><error/></processes>',
                      procs('bad'), procs(0), procs('23oops'), procs(121), procs() * 2):
            with self.subTest(table=table):
                self.whole(table, procs())
                current = self.tick()
                self.assertNotIn(first, current)
                self.assertGreater(current[second].seconds, 0)
                self.whole(procs(), procs())
                self.assertEqual(self.tick()[first].seconds, 0)
        for bad in ('<broken', TimeoutError()):
            self.provider.xml = bad
            self.assertEqual(self.tick(), {})
            self.assertEqual(self.c.health_name, 'ok')
            self.whole(procs(), procs())
            self.assertEqual(self.tick()[first].seconds, 0)

    def test_display_server_on_every_card_does_not_stop_the_timer(self):
        aid = self.unit(self.running())
        self.groups[121] = '/user.slice/user-1000.slice/session-2.scope'
        self.whole(procs(121))
        self.tick()
        self.tick()
        self.assertEqual(self.tick(5)[aid].seconds, 5)
        # Its own drawing process is still use.
        self.groups[42] = list(self.units.values())[-1].control_group + '/container'
        self.whole(procs(121, 42))
        self.assertTrue(self.tick(5)[aid].used)
        self.whole(procs(121))
        self.assertFalse(self.tick(5)[aid].used)
        # Computing from a login session, or drawing from anywhere else, stays unknown.
        self.whole(procs(121).replace('<type>G<', '<type>C<'))
        self.assertNotIn(aid, self.tick(5))
        for group in ('/system.slice/other.service', '/user.slice/user-1000.slice/user@1000.service/app.slice/x.service', None):
            self.groups[121] = group
            self.whole(procs(121))
            self.assertNotIn(aid, self.tick(5), group)

    def test_mig_neighbour_parent_and_disappeared_slice(self):
        aid = self.unit(self.on_slice(M.A))
        self.provider.calls.clear()
        self.provider.xml = M.query_xml(processes=((2, 0, 77, 10),))
        self.tick()
        self.tick()
        self.assertEqual(self.tick(2)[aid].seconds, 2)
        self.assertEqual(self.provider.calls, [['-L'], ['-q', '-x', '-i', '3']] * 3)
        self.provider.xml = M.query_xml(processes=(('N/A', 'N/A', 78, 10),))
        self.assertNotIn(aid, self.tick())
        self.groups[78] = next(iter(self.units.values())).control_group
        self.assertTrue(self.tick()[aid].used)
        self.provider.xml = M.query_xml()
        self.provider.mig_processes = {M.A: {78: None}}
        self.assertTrue(self.tick()[aid].used)
        self.provider.mig_processes = {}
        self.provider.listing = M.LISTING.replace(M.A, 'MIG-another')
        self.assertNotIn(aid, self.tick())
        self.assertIn(M.A, {d.uuid for d in self.c._snapshot})  # placeholder for a live lease
        self.provider.listing = M.LISTING
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.provider.xml = TimeoutError()
        self.assertNotIn(aid, self.tick())

    def test_raw_compute_on_parent_without_location_is_not_an_empty_slice(self):
        aid = self.unit(self.on_slice(M.A))
        self.devices = (*self.devices[:3], dataclasses.replace(self.devices[3],
                         compute_pids=(99,), compute_memory_mib={99: None}))
        self.assertNotIn(aid, self.tick())
        self.groups[99] = next(iter(self.units.values())).control_group
        self.assertTrue(self.tick()[aid].used)

    def test_cpu_only_and_empty_queue_skip_extra_queries(self):
        self.whole(procs())
        self.provider.calls.clear()
        self.tick()
        self.unit(self.running(()))
        self.assertEqual(self.tick(), {})
        self.assertEqual(self.provider.calls, [])
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))

    def test_conflict_and_unverified_unit_never_advance(self):
        aid = self.unit(self.running())
        self.whole(procs())
        self.tick()
        self.tick()
        status = next(iter(self.units.values()))
        for name, value in [('invocation_id', 'other'), ('control_group', ''),
                            ('active_state', 'activating')]:
            with patch.object(status, name, value):
                self.assertNotIn(aid, self.tick())
            self.assertEqual(self.tick()[aid].seconds, 0)
        self.devices = (dataclasses.replace(self.devices[0], compute_pids=(45,)), *self.devices[1:])
        self.assertNotIn(aid, self.tick())
        self.assertIn('GPU-0', self.c._quarantines)

    def restart(self, boot='test-boot'):
        self.c = self.coordinator = Coordinator(self.config, self.store, self.provider, self.systemd,
                                               boot_id=boot, monotonic=lambda: self.now,
                                               cgroup_for_pid=self.groups.get)
        self.c._observe_only = True
        self.immediate()

    def test_restart_and_discontinuity(self):
        aid = self.unit(self.running())
        self.whole(procs())
        self.tick()
        self.tick()
        self.assertEqual(self.tick(5)[aid].seconds, 5)
        self.tick(2)
        self.c.gpu_idle.flush()  # graceful stop
        self.restart()
        self.assertEqual(self.tick(3)[aid].seconds, 7)
        self.assertEqual(self.tick()[aid].seconds, 7)
        self.assertEqual(self.tick(2)[aid].seconds, 9)
        self.restart()  # abrupt stop loses the unflushed seconds
        self.assertEqual(self.tick()[aid].seconds, 7)
        self.assertEqual(self.tick(12)[aid].seconds, 0)
        self.c.clock = lambda: -1e6
        self.assertEqual(self.tick(5)[aid].seconds, 5)
        self.assertEqual(self.tick(-1)[aid].seconds, 0)
        self.tick(5)
        self.restart('other-boot')
        self.assertNotIn(aid, self.tick())
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))

    def test_stale_during_query_and_failing_primary_scan(self):
        aid = self.unit(self.running())
        self.whole(procs())
        self.tick()
        self.tick()
        self.tick(5)
        def slow(*args):
            self.now += 12
            return xml(procs())
        with patch.object(self.provider, 'read_text', slow):
            self.assertNotIn(aid, self.tick())
        self.assertEqual(self.tick()[aid].seconds, 0)
        with patch.object(self.provider, 'snapshot', side_effect=RuntimeError('synthetic')), \
                self.assertLogs('gpuq.coordinator', level='ERROR'):
            self.c.tick()
        self.assertEqual(self.c.health_name, 'degraded')
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))
        self.assertEqual(self.tick()[aid].seconds, 0)

    def test_writes_batched_by_node_transitions_immediate_failure_discards_time(self):
        observer = self.c.gpu_idle
        self.c._recovery_scans = 3
        def record(**usage):
            self.now += 1
            observer.record(self.now, usage)
        with patch.object(self.store, 'set_setting', wraps=self.store.set_setting) as write:
            for _ in range(11):
                record(a=False, b=False)
            self.assertEqual(write.call_count, 3)
            record(a=True, b=False)
            self.assertEqual(write.call_count, 4)
            self.assertTrue(self.store.get_setting(gpu_idle.SETTING)['windows']['a']['used'])
            record(a=False, b=False)
            record(b=False)
            self.assertEqual(write.call_count, 6)
            self.assertNotIn('a', self.store.get_setting(gpu_idle.SETTING)['windows'])
            with self.assertLogs('gpuq.gpu_idle', level='ERROR'):
                write.side_effect = OSError()
                record(b=True)
            self.assertEqual(observer.windows, {})
            write.side_effect = None
            record(b=False)
            self.assertEqual(observer.windows['b'].seconds, 0)
        record()
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))

    def test_temporary_return_ends_window_and_reattach_starts_fresh(self):
        from gpuq import kept_terminals
        job, attempt = self.running(owner='guest:ours', priority=0, yield_policy='now', restart_policy='on-preempt')
        self.store.set_setting(kept_terminals.KEEPS + job['id'], True)
        aid = self.unit((job, attempt))
        self.whole(procs())
        self.tick()
        self.tick()
        self.assertEqual(self.tick(6)[aid].seconds, 6)
        with patch.object(kept_terminals, 'stop'), patch.object(kept_terminals, 'tell'), \
                patch.object(kept_terminals, '_terminal_pids', return_value=[]):
            kept_terminals.give_back(self.c, attempt, job)
            self.assertNotIn(aid, self.tick())
            self.tick()
            kept_terminals.reattach(self.c)
        self.assertEqual(self.tick()[aid].seconds, 0)

    def test_shutdown_flushes_pending_time_without_an_extra_sample(self):
        from gpuq.daemon import _scheduler_loop
        aid = self.unit(self.running())
        self.whole(procs())
        self.tick()
        self.tick()
        self.tick(2)
        stop = Mock()
        stop.is_set.return_value = True
        _scheduler_loop(self.c, stop, 1)
        self.assertEqual(self.store.get_setting(gpu_idle.SETTING)['windows'][aid]['seconds'], 2)

    def test_scaling_or_ended_run_cannot_contribute_to_later_windows(self):
        job, attempt = self.running()
        aid = self.unit((job, attempt))
        self.whole(procs())
        self.tick()
        self.tick()
        self.tick(7)
        with patch.object(self.store, 'list_scale_up_plans', return_value=[{'source_attempt_id': aid}]):
            self.assertEqual(gpu_idle._eligible(self.c, [attempt], self.store.list_leases()), [])
        self.store.release_leases(attempt_id=aid)
        self.store.update_attempt(aid, state='EXITED_SUCCESS')
        self.store.update_job(job['id'], state='SUCCEEDED')
        self.assertEqual(self.tick(), {})
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))
        new = self.unit(self.running())
        self.assertEqual(self.tick()[new].seconds, 0)

    def test_ordinary_scheduler_keeps_an_expired_observation_and_leases(self):
        self.c._observe_only = False
        aid = self.unit(self.running())
        self.whole(procs())
        self.tick()
        self.tick()
        self.tick(5)
        for _ in range(180):
            self.tick(10)
        self.assertTrue(self.c.gpu_idle.windows[aid].due)
        self.assertEqual(self.store.get_attempt(aid)['state'], 'RUNNING')
        self.assertEqual([r['attempt_id'] for r in self.store.list_leases()], [aid])
        self.assertEqual(self.store.list_actions(), [])

    def test_pending_after_restart_does_not_count_downtime_or_bridge_a_timeout(self):
        aid = self.unit(self.running())
        self.whole(procs())
        self.tick()
        self.tick()
        self.tick(5)
        self.restart()
        sampler = self.background()
        self.assertEqual(self.tick(2)[aid].seconds, 5)
        self.tick()
        sampler.future.set_result({'GPU-0': []})
        self.assertEqual(self.tick()[aid].seconds, 5)
        self.tick(3)
        self.assertNotIn(aid, self.tick(6))  # in flight past driver deadline
        sampler.future.set_result({'GPU-0': []})
        self.assertNotIn(aid, self.tick())
        sampler.future.set_result({'GPU-0': []})
        self.assertEqual(self.tick()[aid].seconds, 0)


if __name__ == "__main__":
    unittest.main()
