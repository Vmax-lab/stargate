"""Idle release and its disabled-by-default scheduler switch. Real SQLite, scheduler fixtures, no devices or units."""
from dataclasses import replace
import json
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = spec_from_file_location('release_fixture', Path(__file__).with_name('gpuq-idle-observe.test.py'))
F = module_from_spec(spec)
spec.loader.exec_module(F)
from gpuq import gpu_idle
from gpuq.coordinator import GpuFenceAuditError
from gpuq.store import StoreConflictError


class Release(unittest.TestCase):
    setUp = F.Observations.setUp
    unit = F.Observations.unit
    whole = F.Observations.whole
    immediate = F.Observations.immediate
    refresh = F.Observations.refresh
    snapshot = F.Observations.snapshot
    device = F.Observations.device
    on_slice = F.Observations.on_slice
    running = F.Observations.running
    submit = F.Observations.submit
    restart = F.Observations.restart
    tick = F.Observations.tick

    def ready(self, pair):
        self.switch()
        job, attempt = pair
        aid = self.unit(pair)
        self.c._statuses[aid] = self.units[attempt['unit_name']]
        self.c._observe_only = False
        self.c._recovery_scans = 3
        self.c._set_health('ok')
        self.c.clock = lambda: self.now
        self.store._clock = self.c.clock
        # Advance through adjacent complete observations with the normal 30 min threshold.
        for _ in range(181):
            self.c.gpu_idle.record(self.now, {aid: False})
            self.now += 10
        self.now -= 10
        self.assertTrue(self.c.gpu_idle.windows[aid].due)
        return job, aid

    def release(self, aid):
        from gpuq.gpu_release import release_due
        return release_due(self.c, aid)

    def audit(self):
        attempts = self.store.list_attempts(states=['RUNNING', 'DRAINING'])
        self.c._audit_gpu_fences(attempts, self.store.list_leases(),
                                 self.store.list_scale_up_reservations(), self.c._snapshot, self.c._statuses)

    def events(self, aid):
        return [e for e in self.store.list_events(attempt_id=aid) if e['event_type'] == 'GPU_IDLE_RELEASED']

    def test_atomic_once_preserves_request_history_and_running_unit(self):
        job, aid = self.ready(self.running((0, 1)))
        original = self.store.get_attempt(aid)
        self.assertTrue(self.release(aid))
        self.assertFalse(self.release(aid))
        self.audit()
        current = self.store.get_attempt(aid)
        self.assertEqual(self.store.get_job(job['id']), job)
        self.assertEqual(current['state'], 'RUNNING')
        self.assertEqual((current['gpu_indices'], current['gpu_uuids']), ([], []))
        for key in ('gpu_indices', 'gpu_uuids'):
            self.assertEqual(current['gpu_release'][key], original[key])
        for key in ('unit_name', 'invocation_id', 'started_at', 'ordinal', 'control_dir', 'log_path'):
            self.assertEqual(current[key], original[key])
        self.assertEqual(self.store.list_leases(), [])
        self.assertEqual(self.store.list_actions(), [])
        self.assertEqual(len(self.events(aid)), 1)
        self.assertEqual(self.events(aid)[0]['payload'], current['gpu_release'])
        history = self.store.list_allocation_history(job_id=job['id'])
        self.assertEqual(len(history), 2)
        self.assertTrue(all(h['released_at'] == self.now and h['release_reason'] == 'GPU_IDLE_RELEASED'
                            for h in history))
        self.assertNotIn(aid, self.c.gpu_idle.windows)
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))

    def test_event_failure_rolls_back_the_entire_gang_and_observation(self):
        job, aid = self.ready(self.running((0, 1)))
        key = 'borrowed-for:' + job['id']
        self.store.set_setting(key, {'head': 'waiting', 'attempt': aid})
        before = self.store.list_settings()
        leases = self.store.list_leases()
        history = self.store.list_allocation_history(job_id=job['id'])
        with patch.object(self.store, 'append_event', side_effect=RuntimeError('synthetic')):
            with self.assertRaisesRegex(RuntimeError, 'synthetic'):
                self.release(aid)
        self.assertEqual(self.store.list_leases(), leases)
        self.assertEqual(self.store.list_allocation_history(job_id=job['id']), history)
        self.assertEqual(self.store.list_settings(), before)
        self.assertEqual(self.events(aid), [])
        self.assertTrue(self.c.gpu_idle.windows[aid].due)
        self.audit()
        self.assertTrue(self.release(aid))
        self.assertIsNone(self.store.get_setting(key))

    def test_release_requires_a_fresh_complete_observation_in_normal_mode(self):
        job, aid = self.ready(self.running())
        initial = self.store.list_leases()
        for attr, value in [('_observe_only', True), ('_health', 'degraded'), ('_recovery_scans', 1),
                            ('_quarantines', {'GPU-0': object()})]:
            with patch.object(self.c, attr, value):
                self.assertFalse(self.release(aid))
        with patch.object(self.store, 'get_active_scale_up_plan', return_value={'job_id': job['id']}):
            self.assertFalse(self.release(aid))
        with patch.object(self.store, 'list_scale_up_reservations', return_value=[{'job_id': job['id']}]):
            self.assertFalse(self.release(aid))
        self.c.gpu_idle.record(self.now, {aid: gpu_idle.WAIT})
        self.assertFalse(self.release(aid))
        self.c.gpu_idle.record(self.now, {aid: False})
        self.now += 12
        self.assertFalse(self.release(aid))
        self.assertEqual(self.store.list_leases(), initial)
        self.assertEqual(self.events(aid), [])

    def test_missing_or_partial_bundle_cannot_be_converted_to_an_idle_release(self):
        _, aid = self.ready(self.running((0, 1)))
        for card in ['GPU-0', 'GPU-1']:
            self.store.release_leases(attempt_id=aid, gpu_uuids=[card])
            self.assertFalse(self.release(aid))
            with self.assertRaises(GpuFenceAuditError):
                self.audit()
        self.assertEqual(self.events(aid), [])

    def test_restart_rejects_reacquisition_and_a_late_lease_still_fails_audit(self):
        job, aid = self.ready(self.running())
        original = self.store.list_leases()
        self.assertTrue(self.release(aid))
        self.c.gpu_idle.flush()
        self.store.close()
        self.store.open()
        self.restart('new-boot')
        self.snapshot()
        self.assertNotIn(aid, self.c.gpu_idle.windows)
        self.assertEqual(self.store.get_attempt(aid)['gpu_indices'], [])
        self.audit()
        with self.assertRaises(StoreConflictError):
            self.store.acquire_leases(job['id'], aid, {'GPU-0': 0})
        with self.assertRaises(GpuFenceAuditError):
            self.c._audit_gpu_fences([self.store.get_attempt(aid)], original, [], self.c._snapshot, {})
        self.assertEqual(len(self.events(aid)), 1)

    def test_neighbor_shares_keep_their_exact_budget_and_history(self):
        assign = self.store.acquire_leases
        with patch.object(self.store, 'acquire_leases',
                          lambda *args: assign(*args, memory_capacity_mb=23000)):
            shared = dict(placement='pinned', requested_gpu_uuids=['GPU-0'], share_gpu=True)
            first = self.running(vram_mb=4000, **shared)
            second, neighbor = self.running(vram_mb=8000, **shared)
        job, aid = self.ready(first)
        held = self.store.list_leases(attempt_id=neighbor['id'])
        history = self.store.list_allocation_history(job_id=second['id'])
        self.assertTrue(self.release(aid))
        self.assertEqual(self.store.list_leases(), held)
        self.assertEqual(self.store.list_allocation_history(job_id=second['id']), history)
        self.assertFalse(self.c._attempt_has_sharing(self.store.get_attempt(aid)))
        self.assertTrue(self.c._attempt_has_sharing(neighbor))
        self.audit()
        self.assertEqual(self.store.get_job(job['id'])['vram_mb'], 4000)

    def test_original_unit_must_drain_but_new_holder_cannot_block_or_be_released(self):
        from gpuq import gpu_metrics
        job, aid = self.ready(self.running())
        gpu_metrics.observe(self.store.get_attempt(aid), self.c._snapshot, self.now)
        path = Path(self.store.get_attempt(aid)['control_dir']) / gpu_metrics.FILE_NAME
        sample = path.read_bytes()
        self.c._idle_counts['GPU-0'] = 0
        self.assertTrue(self.release(aid))
        self.assertNotIn('GPU-0', {d.uuid for d in self.c._free_devices()})
        self.assertEqual(self.c._idle_counts['GPU-0'], 0)
        self.snapshot(occupied=(0,))
        other, _ = self.running()
        held = self.store.list_leases(job_id=other['id'])
        attempt = self.store.update_attempt(aid, state='DRAINING', exit_code=0)
        gpu_metrics.observe(attempt, self.c._snapshot, self.now + 1)
        self.assertEqual(path.read_bytes(), sample)
        self.assertEqual(gpu_metrics.read_metrics(attempt, self.now)['gpus'], [])
        self.assertFalse(self.c._attempt_gpus_released(attempt))
        self.c._statuses[aid].is_cleanup_ready = True
        with patch('gpuq.coordinator.read_cgroup_tree_processes', return_value=[25]):
            self.assertFalse(self.c._attempt_gpus_released(attempt))
        with patch('gpuq.coordinator.read_cgroup_tree_processes', side_effect=RuntimeError()):
            self.assertFalse(self.c._attempt_gpus_released(attempt))
        with patch('gpuq.coordinator.read_cgroup_tree_processes', return_value=[]):
            self.c._finalize_draining_attempts()
        self.assertEqual(self.store.get_job(job['id'])['state'], 'SUCCEEDED')
        self.assertEqual(self.store.list_leases(), held)
        self.assertEqual(self.store.get_attempt(aid)['gpu_indices'], [0])  # original, now historical
        self.assertFalse(any(aid in key for key in self.store.list_settings()))
        self.assertEqual(len(self.events(aid)), 1)
        self.audit()

    def test_returned_guest_no_longer_prevents_returning_a_borrowed_slice(self):
        from gpuq import mig_auto
        guest = dict(owner='guest:other', priority=0, yield_policy='now', restart_policy='on-preempt')
        _, aid = self.ready(self.running(**guest))
        _, borrowed = self.on_slice(F.M.A, **guest)
        self.assertTrue(self.release(aid))
        self.submit(gpu_count=4)
        with patch.object(mig_auto, 'own_cards', return_value=['GPU-3']), \
                patch.object(mig_auto, 'load', return_value={}), patch.object(mig_auto, 'save'), \
                patch.object(self.c, '_plan_preemption') as preempt:
            self.assertEqual(mig_auto.return_borrowed(self.c), 1)
        self.assertEqual(preempt.call_args.args[1][0].attempt_id, borrowed['id'])

    def test_slice_neighbor_keeps_lease_and_old_run_survives_a_merge(self):
        from gpuq import mig, mig_auto
        job, aid = self.ready(self.on_slice(F.M.A))
        neighbor, other = self.on_slice(F.M.B)
        self.assertTrue(self.release(aid))
        self.assertEqual([a['id'] for a in mig_auto._slice_attempts(self.c, 'GPU-3')], [other['id']])
        self.assertEqual([v.attempt_id for v in mig._candidates(self.c, 1)], [other['id']])
        self.assertEqual(mig_auto._leased_cards(self.c), {'GPU-3'})
        self.store.release_leases(attempt_id=other['id'])
        self.store.update_attempt(other['id'], state='EXITED_SUCCESS')
        self.store.update_job(neighbor['id'], state='SUCCEEDED')
        self.assertEqual(mig_auto._leased_cards(self.c), set())
        self.snapshot()  # the physical card is whole again
        self.audit()
        self.assertEqual(self.store.get_job(job['id'])['state'], 'RUNNING')
        self.assertEqual(self.c._running_candidates(), [])
        self.assertFalse(mig.holds_slice(self.store.get_attempt(aid)))

    def test_old_preemption_selection_and_borrowed_terminal_do_not_reattach(self):
        from gpuq import kept_terminals
        job, aid = self.ready(self.running(owner='guest:other', priority=0, yield_policy='now',
                                           restart_policy='on-preempt'))
        self.store.set_setting(kept_terminals.KEEPS + job['id'], True)
        candidates = self.c._running_candidates()
        self.assertEqual([v.attempt_id for v in candidates], [aid])
        requester = self.submit(priority=4, gpu_count=4)
        self.assertTrue(self.release(aid))
        self.c._plan_preemption(requester, candidates)
        self.c._return_borrowed_cards()
        kept_terminals.reattach(self.c)
        self.assertEqual(kept_terminals.returned(self.store), {})
        self.assertEqual(self.store.list_leases(), [])
        self.assertEqual(self.c._promised_preemption_gpu_uuids(requester), set())
        self.assertEqual(self.store.list_actions(), [])

    def test_a_temporary_return_stays_eligible_for_reattach_only(self):
        from gpuq import kept_terminals
        job, aid = self.ready(self.running(owner='guest:other', priority=0, yield_policy='now',
                                           restart_policy='on-preempt'))
        with patch.object(kept_terminals, '_terminal_pids', return_value=[]), \
                patch.object(kept_terminals, 'stop'), patch.object(kept_terminals, 'tell'):
            kept_terminals.give_back(self.c, self.store.get_attempt(aid), job)
            self.assertFalse(self.release(aid))
            self.assertIn(aid, kept_terminals.returned(self.store))
            kept_terminals.reattach(self.c)
        self.assertEqual([r['attempt_id'] for r in self.store.list_leases()], [aid])
        self.assertEqual(self.events(aid), [])

    def test_pinned_backfill_loan_is_cleared_without_spending_a_batch(self):
        waiting = self.submit(gpu_count=4)
        job, aid = self.ready(self.running(placement='pinned', requested_gpu_uuids=['GPU-0'],
                                          yield_policy='save', checkpoint_capability='epoch-v1'))
        self.store.set_setting('borrowed-for:' + job['id'], {'attempt': aid, 'head': waiting['id']})
        self.assertTrue(self.release(aid))
        self.assertIsNone(self.store.get_setting('borrowed-for:' + job['id']))
        self.assertIsNone(self.store.get_setting('queue-backfill:' + waiting['id']))
        self.assertEqual(self.c._running_candidates(), [])
        self.assertEqual(self.c._promised_preemption_gpu_uuids(waiting), set())
        self.assertEqual(self.store.get_job(job['id'])['requested_gpu_uuids'], ['GPU-0'])
        self.assertEqual(self.store.list_actions(), [])

    def test_dependency_waits_for_exit_then_resolves_using_real_exit_status(self):
        job, aid = self.ready(self.running())
        child = self.submit(after=[job['id']])
        self.assertTrue(self.release(aid))
        self.assertIn(child['id'], self.c._reconcile_dependencies())
        self.assertEqual(self.store.get_job(child['id'])['state'], 'PENDING')
        self.c._finalize_attempt(self.store.update_attempt(aid, state='DRAINING', exit_code=0))
        self.assertNotIn(child['id'], self.c._reconcile_dependencies())
        self.assertEqual(self.store.get_job(child['id'])['state'], 'PENDING')

    def test_failure_is_not_preemption_and_manual_retry_gets_the_original_request(self):
        job, aid = self.ready(self.running((0, 1), priority=0, yield_policy='now', restart_policy='on-preempt'))
        child = self.submit(after=[job['id']])
        self.assertTrue(self.release(aid))
        self.c._finalize_attempt(self.store.update_attempt(aid, state='DRAINING', exit_code=23))
        self.c._reconcile_dependencies()
        self.assertEqual(self.store.get_job(child['id'])['state'], 'CANCELED')
        self.assertEqual(self.store.get_job(job['id'])['state'], 'FAILED')
        self.c._api_retry({'job_id': job['id']})
        self.c._schedule()
        current = self.store.list_attempts(job_id=job['id'])[0]
        self.assertNotEqual(current['id'], aid)
        self.assertNotIn('gpu_release', current)
        self.assertEqual(len(current['gpu_indices']), 2)
        self.assertEqual(len(self.store.list_leases()), 2)
        self.assertEqual(len(self.events(aid)), 1)

    def elastic(self):
        original = self.submit
        def batch(**fields):
            fields.update(gpu_count=3, min_gpu_count=2, elastic_gpu_count=True, auto_scale_up=True,
                          target_global_batch_size=24, per_device_micro_batch_size=2,
                          checkpoint_capability='epoch-v1', restart_policy='on-preempt', yield_policy='save')
            return original(**fields)
        with patch.object(self, 'submit', batch):
            job, aid = self.ready(self.running((0, 1)))
            self.store.update_attempt(aid, state="RUNNING")
            return job, aid

    def test_release_is_not_a_scale_down_and_cannot_schedule_an_expansion(self):
        job, aid = self.elastic()
        self.assertTrue(self.release(aid))
        with patch.object(self.c, '_scale_up_in_cooldown', return_value=False):
            self.c._schedule_scale_ups()
        self.assertEqual(self.store.list_scale_up_plans(), [])
        self.assertEqual(self.store.list_scale_up_reservations(), [])
        self.assertEqual(self.store.list_actions(), [])
        self.assertEqual((job['min_gpu_count'], job['gpu_count']), (2, 3))
        self.assertEqual(self.store.get_job(job['id']), job)
        self.assertEqual(self.store.get_attempt(aid)['gpu_uuids'], [])

    def test_live_scale_up_and_its_reservation_win_the_race(self):
        job, aid = self.elastic()
        self.c._plan_scale_up(job, self.store.get_attempt(aid), [self.device('GPU-2')])
        reservations = self.store.list_scale_up_reservations()
        self.assertEqual(len(reservations), 1)
        self.assertFalse(self.release(aid))
        self.assertEqual(self.store.list_scale_up_reservations(), reservations)
        self.assertEqual(len(self.store.list_leases()), 2)
        self.assertEqual(self.events(aid), [])

    def test_cancel_wins_and_the_original_drain_path_keeps_the_fence(self):
        job, aid = self.ready(self.running())
        self.c._api_cancel({'job_id': job['id']})
        self.assertFalse(self.release(aid))
        self.assertEqual(self.events(aid), [])
        self.assertEqual(len(self.store.list_leases()), 1)
        self.audit()

    def test_preemption_in_progress_wins_the_race(self):
        _, aid = self.ready(self.running(priority=0, yield_policy='now', restart_policy='on-preempt'))
        requester = self.submit(priority=4, placement='pinned', requested_gpu_uuids=['GPU-0'])
        self.c._plan_preemption(requester, self.c._running_candidates())
        self.assertNotEqual(self.store.get_attempt(aid)['state'], 'RUNNING')
        self.assertFalse(self.release(aid))
        self.assertEqual(self.events(aid), [])
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_handoff_preserves_other_timer_and_never_fakes_free_observations(self):
        _, first = self.ready(self.running())
        _, second = self.running((1,))
        self.unit((None, second))
        self.c.gpu_idle.record(self.now, {first: False, second['id']: False})
        initial = self.store.get_setting(gpu_idle.SETTING)['windows'][second['id']]
        self.c._idle_counts.clear()
        self.assertTrue(self.release(first))
        self.c.gpu_idle.flush()
        self.assertEqual(self.store.get_setting(gpu_idle.SETTING)['windows'], {second['id']: initial})
        cards = {d.uuid: d for d in self.c._snapshot}
        for i in range(self.config.idle_confirmations):
            self.assertNotIn('GPU-0', {d.uuid for d in self.c._free_devices()})
            self.c._update_idle_counts(cards, self.store.list_leases())
        self.assertIn('GPU-0', {d.uuid for d in self.c._free_devices()})
        self.assertNotIn('GPU-1', {d.uuid for d in self.c._free_devices()})

    def test_full_tick_excludes_released_attempt_without_renewing_its_timer(self):
        job, aid = self.ready(self.running())
        self.whole(F.procs())
        self.assertTrue(self.release(aid))
        self.restart()
        self.c._observe_only = False
        self.tick()
        self.tick()
        self.assertEqual(self.c.health_name, 'ok')
        self.assertEqual(self.store.get_job(job['id'])['state'], 'RUNNING')
        self.assertNotIn(aid, self.c.gpu_idle.windows)
        self.assertEqual(self.store.list_leases(), [])
        self.assertFalse(self.release(aid))

    def test_default_is_observation_only_even_at_the_deadline(self):
        aid = self.unit(self.running())
        self.whole(F.procs())
        self.before_deadline(aid)
        self.assertFalse(self.release(aid))
        with patch('gpuq.gpu_release.release_due') as release:
            self.assertTrue(self.tick()[aid].due)
            release.assert_not_called()
        self.assertEqual(len(self.store.list_leases()), 1)
        self.assertEqual(self.events(aid), [])
        self.assertFalse(self.release(aid))
        self.assertTrue(self.tick()[aid].due)
        self.assertEqual(self.store.get_attempt(aid)['state'], 'RUNNING')
        self.assertEqual(len(self.store.list_leases()), 1)
        self.assertEqual(self.events(aid), [])

    def test_failed_flush_invalidates_an_already_due_window(self):
        _, aid = self.ready(self.running())
        self.now += 5
        with patch.object(self.store, 'set_setting', side_effect=OSError('synthetic')), \
                self.assertLogs(gpu_idle.LOGGER, level='ERROR'):
            self.c.gpu_idle.record(self.now, {aid: False})
        self.assertFalse(self.release(aid))
        self.assertEqual(len(self.store.list_leases()), 1)
        self.assertEqual(self.events(aid), [])

    def switch(self, enabled=True):
        self.c.config = self.config = replace(self.config, release_idle_gpus=enabled)

    def reboot_daemon(self, enabled):
        self.switch(enabled)
        self.restart()
        # The observation fixture forces passive mode. Use the persisted daemon mode.
        self.c._observe_only = self.store.get_setting('observe_only')

    def before_deadline(self, *aids):
        self.c._observe_only = False
        self.tick()
        self.tick()
        for _ in range(179):
            self.tick(10)
        windows = self.tick(9)
        for aid in aids:
            self.assertEqual(windows[aid].seconds, 1799)
            self.assertEqual(self.events(aid), [])

    def test_only_explicit_json_true_opts_in(self):
        from gpuq.config import Config
        cfg = self.root / 'scheduler.json'
        raw = {name: str(getattr(self.config, name)) for name in ('root', 'db_path', 'log_dir', 'control_dir')}
        raw.update(archive_path=str(Path(__file__).resolve()), allowed_uid=self.config.allowed_uid,
                   socket_path=f'/run/user/{self.config.allowed_uid}/gpuq.sock', observe_only=False,
                   managed_gpu_uuids=['GPU-0'])
        cfg.write_text(json.dumps(raw))
        self.assertIs(Config.from_json(cfg).release_idle_gpus, False)
        for value in (True, False, 'true', 'false', 1, None):
            cfg.write_text(json.dumps(dict(raw, release_idle_gpus=value)))
            self.assertIs(Config.from_json(cfg).release_idle_gpus, value is True)

    def test_tick_automatically_returns_due_gangs_once_without_any_waiter(self):
        self.switch()
        a = self.unit(self.running((0, 1)))
        b = self.unit(self.running((2,)))
        self.whole(F.procs(), F.procs(), F.procs())
        self.before_deadline(a, b)
        self.assertEqual(len(self.store.list_leases()), 3)
        self.assertEqual(self.tick(), {})
        self.assertTrue(self.c._health_payload()['release_idle_gpus'])
        self.assertEqual(self.store.list_leases(), [])
        self.assertEqual(self.store.list_actions(), [])
        self.assertEqual(self.tick(), {})
        self.reboot_daemon(False)
        self.tick()
        self.tick()
        for aid in (a, b):
            self.assertEqual(len(self.events(aid)), 1)
            self.assertEqual(self.store.get_attempt(aid)['state'], 'RUNNING')
            self.assertEqual(self.store.get_attempt(aid)['gpu_uuids'], [])
        self.assertFalse(self.c._health_payload()['release_idle_gpus'])
        self.assertEqual(self.store.list_leases(), [])

    def test_enabling_starts_from_zero_even_after_old_observer_already_expired(self):
        aid = self.unit(self.running())
        self.whole(F.procs())
        self.before_deadline(aid)
        self.assertTrue(self.tick()[aid].due)
        self.assertFalse(self.release(aid))
        saved = self.store.get_setting(gpu_idle.SETTING)
        saved.pop('release_enabled', None)  # previous observation-only release
        self.store.set_setting(gpu_idle.SETTING, saved)
        self.reboot_daemon(True)
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.assertEqual(self.tick(5)[aid].seconds, 5)
        self.assertEqual(self.events(aid), [])
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_short_restart_preserves_only_the_enabled_interval(self):
        self.switch()
        aid = self.unit(self.running())
        self.whole(F.procs())
        self.before_deadline(aid)
        self.c.gpu_idle.flush()
        self.reboot_daemon(True)
        self.assertEqual(self.tick(3)[aid].seconds, 1799)
        self.assertEqual(self.tick()[aid].seconds, 1799)
        self.assertEqual(self.events(aid), [])
        self.assertNotIn(aid, self.tick())
        self.assertEqual(len(self.events(aid)), 1)

    def test_observe_only_and_reenabling_do_not_count_passive_time(self):
        _, aid = self.ready(self.running())
        self.whole(F.procs())
        self.c._api_set_observe({'observe_only': True})
        self.assertFalse(self.c._health_payload()['release_idle_gpus'])
        self.assertIsNone(self.store.get_setting(gpu_idle.SETTING))
        self.assertEqual(self.tick()[aid].seconds, 0)
        for _ in range(180):
            self.tick(10)
        self.assertTrue(self.c.gpu_idle.windows[aid].due)
        self.assertEqual(self.events(aid), [])
        self.reboot_daemon(True)
        self.assertTrue(self.c.observe_only)
        self.tick()
        self.tick()
        self.assertEqual(self.events(aid), [])
        self.c._api_set_observe({'observe_only': False})
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.tick(5)
        self.c._api_set_observe({'observe_only': False})
        self.assertEqual(self.tick(5)[aid].seconds, 10)
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_disabling_discards_the_pending_window_and_reenabling_starts_fresh(self):
        _, aid = self.ready(self.running())
        self.whole(F.procs())
        self.reboot_daemon(False)
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.tick()
        self.assertEqual(self.tick(10)[aid].seconds, 10)
        self.reboot_daemon(True)
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.tick()
        self.assertEqual(self.events(aid), [])
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_incomplete_table_or_new_usage_at_deadline_never_releases(self):
        self.switch()
        unknown = self.unit(self.running())
        busy = self.unit(self.running((1,)))
        self.whole(F.procs(), F.procs())
        self.before_deadline(unknown, busy)
        self.groups[12] = self.c._statuses[busy].control_group
        self.whole('', F.procs(12))
        windows = self.tick()
        self.assertNotIn(unknown, windows)
        self.assertTrue(windows[busy].used)
        self.assertEqual(windows[busy].seconds, 0)
        self.assertEqual(self.events(unknown) + self.events(busy), [])
        self.assertEqual(len(self.store.list_leases()), 2)

    def test_pending_background_query_cannot_use_a_previously_due_window(self):
        _, aid = self.ready(self.running())
        self.whole(F.procs())
        sampler = F.Observations.background(self)
        self.assertTrue(self.tick()[aid].due)
        self.assertEqual(self.events(aid), [])
        self.assertEqual(len(self.store.list_leases()), 1)
        sampler.future.set_result({})
        self.assertNotIn(aid, self.tick())
        self.assertNotIn(aid, self.tick())
        self.assertEqual(self.events(aid), [])

    def test_enabling_discards_the_table_requested_in_passive_mode(self):
        self.switch()
        self.c._api_set_observe({'observe_only': True})
        aid = self.unit(self.running())
        self.whole(F.procs())
        sampler = F.Observations.background(self)
        self.tick()
        self.c._api_set_observe({'observe_only': False})
        sampler.future.set_result({'GPU-0': []})
        self.assertNotIn(aid, self.tick())
        self.tick(4)
        sampler.future.set_result({'GPU-0': []})
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_slow_scheduling_invalidates_the_sample_before_release(self):
        _, aid = self.ready(self.running())
        self.whole(F.procs())
        def delay():
            self.now += self.c.gpu_idle.max_gap + 1
            return 0
        with patch.object(self.c, '_return_borrowed_cards', side_effect=delay):
            self.tick()
        self.assertEqual(self.events(aid), [])
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_team_recall_in_the_same_tick_remains_temporary(self):
        from gpuq import kept_terminals
        job, aid = self.ready(self.running(owner='guest:other', priority=0, yield_policy='now',
                                           restart_policy='on-preempt'))
        self.whole(F.procs())
        self.store.set_setting(kept_terminals.KEEPS + job['id'], True)
        self.submit(placement='pinned', requested_gpu_uuids=['GPU-0'])
        with patch.object(kept_terminals, '_terminal_pids', return_value=[]), \
                patch.object(kept_terminals, 'stop'), patch.object(kept_terminals, 'tell'):
            self.tick()
        self.assertEqual(self.events(aid), [])
        self.assertIn(aid, kept_terminals.returned(self.store))
        self.assertNotIn('gpu_release', self.store.get_attempt(aid))

    def test_transaction_failure_interrupts_the_window_without_losing_the_job(self):
        job, aid = self.ready(self.running())
        self.whole(F.procs())
        with patch.object(self.store, 'append_event', side_effect=OSError('synthetic')), \
                self.assertLogs('gpuq.coordinator', level='ERROR'):
            self.c.tick()
        self.assertEqual(self.c.health_name, 'degraded')
        self.assertEqual(self.events(aid), [])
        self.assertEqual(self.store.get_job(job['id'])['state'], 'RUNNING')
        self.assertEqual(self.tick()[aid].seconds, 0)
        self.tick()
        self.assertEqual(self.c.health_name, 'ok')
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_status_show_watch_and_probe_keep_release_after_exit_but_not_retry(self):
        from gpuq.cli import format_watch_line, _job_placement
        job, aid = self.ready(self.running((0, 1)))
        self.assertTrue(self.release(aid))
        args = {'job_id': job['id']}
        summary = dict(attempt_id=aid, ordinal=1, reason='idle', released_at=self.now, gpu_count=2)
        def check():
            status = self.c.handle_api('status', {'all': True})['jobs'][0]
            show = self.c.handle_api('show', args)
            watch = self.c.handle_api('job_watch', args)
            for row in (status, show['job'], watch['job']):
                self.assertEqual(row['gpu_release'], summary)
                self.assertEqual(row['assigned_gpu_count'], 0)
                self.assertEqual(row['assigned_gpu_indices'], [])
                self.assertEqual(row['assigned_gpu_uuids'], [])
                self.assertTrue(row['cpu_only'])
            self.assertEqual(status['gpu_count'], 2)
            self.assertIn('已释放显卡', _job_placement(status, {}))
            self.assertIn('已释放显卡', format_watch_line(watch))
            self.assertNotIn('gpu=0', format_watch_line(watch))
            return show
        show = check()
        self.assertEqual(show['attempts'][0]['gpu_indices'], [])
        spec = spec_from_file_location('probe', Path(__file__).parents[1] / 'node/node-probe.py')
        probe = module_from_spec(spec)
        spec.loader.exec_module(probe)
        with patch.object(probe, 'CONFIG', {'gpu': __file__}), \
                patch.object(probe, 'command', return_value=json.dumps(self.c.handle_api('status', {}))):
            self.assertEqual(probe.probe_gpuq()['jobs'][0]['gpu_release'], summary)
        self.c._finalize_attempt(self.store.update_attempt(aid, state='DRAINING', exit_code=23))
        self.assertEqual(check()['attempts'][0]['gpu_indices'], [0, 1])
        paged = self.c.handle_api('show', dict(args, history_before_id=1))
        self.assertEqual(paged['job']['gpu_release'], summary)
        self.c._api_retry(args)
        for row in (self.c.handle_api('status', {})['jobs'][0], self.c.handle_api('show', args)['job'],
                    self.c.handle_api('job_watch', args)['job']):
            self.assertNotIn('gpu_release', row)


if __name__ == "__main__":
    unittest.main()
