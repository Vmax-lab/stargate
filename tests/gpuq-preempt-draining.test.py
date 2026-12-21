"""Immediate preemption of exited launchers, real SQLite with simulated systemd and GPUs."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    'preempt_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
from gpuq.backends import UnitIdentityError, UserSystemdBackend
from gpuq.constants import JobState


class PreemptionDrainTests(unittest.TestCase):
    setUp = fixture.SchedulerPriorityTests.setUp
    submit = fixture.SchedulerPriorityTests.submit
    running = fixture.SchedulerPriorityTests.running
    snapshot = fixture.SchedulerPriorityTests.snapshot
    pinned = fixture.SchedulerPriorityTests.pinned
    state = fixture.SchedulerPriorityTests.state

    def preempt_exited_parent(self, *, restart='on-preempt', deliver=True, guest=False):
        self.now = 1000.0
        c = self.coordinator
        self.store._clock = c.clock = lambda: self.now
        job, attempt = self.running(priority=0, yield_policy='now', restart_policy=restart,
                                    owner='guest:ours' if guest else 'test-user')
        requester = self.pinned()
        c._schedule()
        if guest:
            c._return_borrowed_cards()
        self.assertEqual(self.state(job), 'PREEMPTING')
        status = SimpleNamespace(invocation_id=attempt['invocation_id'], main_pid=120,
                                 control_group='/fixture/' + attempt['unit_name'] + '.service',
                                 is_cleanup_ready=False, exec_main_status=15)
        self.systemd.status.return_value = status
        c._statuses[attempt['id']] = status
        if deliver:
            c._process_actions()
            if guest:
                self.assert_killed_original_once(attempt)
            else:
                self.systemd.terminate.assert_called_once_with(
                    unit_name=attempt['unit_name'], expected_invocation_id=attempt['invocation_id'])
        status.main_pid = 0
        status.is_cleanup_ready = True
        self.children = [456]
        reader = patch('gpuq.coordinator.read_cgroup_tree_processes',
                       side_effect=lambda group: list(self.children))
        self.addCleanup(reader.stop)
        self.child_reader = reader.start()
        return job, self.store.get_attempt(attempt['id']), requester

    def assert_killed_original_once(self, attempt):
        self.systemd.kill.assert_called_once_with(
            unit_name=attempt['unit_name'], expected_invocation_id=attempt['invocation_id'])

    def test_now_parent_exit_preserves_term_grace_and_requeues_only_after_drain(self):
        job, attempt, requester = self.preempt_exited_parent()
        c = self.coordinator
        self.now = attempt['term_deadline_at'] - 0.01
        c._reconcile_attempts()
        c._process_actions()
        self.systemd.kill.assert_not_called()
        self.systemd.cleanup.assert_not_called()
        self.assertEqual(len(self.store.list_leases()), 1)
        self.now += 0.01
        for _ in range(2):
            c._reconcile_attempts()
            c._process_actions()
        self.assert_killed_original_once(attempt)
        self.assertEqual(self.state(job), 'PREEMPTING')
        self.assertEqual(len(self.store.list_leases()), 1)
        self.children.clear()
        self.snapshot(occupied=(0,))
        c._reconcile_attempts()
        self.assertEqual(len(self.store.list_leases()), 1)
        self.snapshot()
        for _ in range(self.config.release_confirmations):
            c._reconcile_attempts()
        self.assertEqual(self.store.get_attempt(attempt['id'])['state'], 'PREEMPTED')
        self.assertEqual(self.state(job), 'PENDING')
        self.assertEqual(len(self.store.list_attempts(job_id=job['id'])), 1)
        self.assertFalse(self.store.list_leases())
        c._schedule()
        self.assertEqual(self.state(requester), 'STARTING')

    def test_old_preemption_draining_after_requester_finished(self):
        job, attempt, requester = self.preempt_exited_parent(restart='never')
        c = self.coordinator
        c._on_unit_exited(attempt, c._statuses[attempt['id']])
        self.store.update_job(requester['id'], state=JobState.SUCCEEDED)
        # On restart inside the grace period cleanup must also wait.
        c._reconcile_attempts()
        c._process_actions()
        self.systemd.cleanup.assert_not_called()
        self.systemd.kill.assert_not_called()
        self.now += 86400
        c._reconcile_attempts()
        # The previously queued cleanup will fail on populated cgroups.
        # It must not get ahead of the kill or delay other actions in that batch.
        c._process_actions()
        self.systemd.cleanup.assert_not_called()
        self.assert_killed_original_once(attempt)
        self.assertEqual(len(self.store.list_leases()), 1)
        self.children.clear()
        for _ in range(self.config.release_confirmations):
            c._reconcile_attempts()
            c._process_actions()
        self.systemd.cleanup.assert_called_once_with(unit_name=attempt['unit_name'])
        self.assertEqual(self.state(job), 'CANCELED')
        self.assertEqual(self.state(requester), 'SUCCEEDED')
        self.assertFalse(self.store.list_leases())

    def test_preemption_never_kills_or_releases_when_children_cannot_be_checked(self):
        job, attempt, _ = self.preempt_exited_parent()
        c = self.coordinator
        c._on_unit_exited(attempt, c._statuses.pop(attempt['id']))
        # The first scan missed the unit, but reconciliation finds it again
        # on the final idle sample. It must not count as an empty cgroup.
        c._release_counts[attempt['id']] = self.config.release_confirmations - 1
        self.child_reader.side_effect = RuntimeError('unreadable')
        self.now += 60
        c._reconcile_attempts()
        c._process_actions()
        self.systemd.kill.assert_not_called()
        self.systemd.cleanup.assert_not_called()
        self.assertEqual(self.state(job), 'PREEMPTING')
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_preemption_rechecks_children_when_kill_runs(self):
        job, attempt, _ = self.preempt_exited_parent()
        self.now += 60
        self.coordinator._reconcile_attempts()
        self.assertEqual(self.store.get_attempt(attempt['id'])['state'], 'KILL_REQUESTED')
        self.children.clear()
        self.coordinator._process_actions()
        self.systemd.kill.assert_not_called()
        self.assertEqual(self.state(job), 'PREEMPTING')

    def test_draining_preemption_does_not_signal_a_replaced_unit(self):
        job, attempt, _ = self.preempt_exited_parent()
        self.now += 60
        self.coordinator._reconcile_attempts()
        self.assertEqual(self.store.get_attempt(attempt['id'])['state'], 'KILL_REQUESTED')
        self.systemd.status.return_value.invocation_id = 'b' * 32
        self.coordinator._process_actions()
        self.coordinator._api_cancel({'job_id': job['id']})
        self.now += 60
        self.coordinator._process_actions()
        self.systemd.kill.assert_not_called()
        self.assertEqual(len(self.store.list_leases()), 1)

    def claim_preempt_kill(self, attempt):
        self.now += 60
        self.coordinator._enqueue_kill(attempt)
        action, = self.store.claim_actions('old-worker', lease_seconds=30)
        self.assertEqual(action['action_type'], 'KILL_UNIT')
        return action

    def test_recover_skipped_kill_after_launcher_exit(self):
        self.recover_skipped_kill({'already_exited': True})

    def test_recover_skipped_kill_after_unit_temporarily_missing(self):
        self.recover_skipped_kill({'already_exited': True, 'unit_missing': True})

    def test_recover_skipped_kill_after_drain_overtook_action(self):
        self.recover_skipped_kill({'stale': True, 'attempt_state': 'DRAINING'})

    def recover_skipped_kill(self, result):
        _, attempt, _ = self.preempt_exited_parent()
        action = self.claim_preempt_kill(attempt)
        self.store.complete_action(action['id'], claim_token=action['claim_token'], result=result)
        c = self.coordinator
        c._on_unit_exited(attempt, c._statuses[attempt['id']])
        for _ in range(3):
            c._reconcile_attempts()
            c._process_actions()
        self.assert_killed_original_once(attempt)
        self.assertEqual(self.store.get_action(action['id'])['result']['signal'], 'KILL')
        self.systemd.cleanup.assert_not_called()

    def test_reclaim_after_kill_delivery_does_not_repeat_signal(self):
        _, attempt, _ = self.preempt_exited_parent()
        action = self.claim_preempt_kill(attempt)
        result = self.coordinator._execute_signal(action, kill=True)
        # Daemon exited after the delivery transaction, before complete_action.
        self.now += 31
        self.coordinator._process_actions()
        self.assert_killed_original_once(attempt)
        self.assertEqual(self.store.get_action(action['id'])['result'], result)
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_replaced_unit_at_backend_check_never_receives_kill(self):
        _, attempt, _ = self.preempt_exited_parent()
        action = self.claim_preempt_kill(attempt)
        runner = Mock()
        backend = UserSystemdBackend(runner=runner)
        backend.status = Mock(side_effect=[self.systemd.status.return_value,
                                           SimpleNamespace(invocation_id='b' * 32)])
        self.coordinator.systemd = backend
        with self.assertRaises(UnitIdentityError):
            self.coordinator._execute_signal(action, kill=True)
        runner.assert_not_called()
        self.assertIsNone(self.store.get_attempt(attempt['id'])['kill_deadline_at'])

    def test_replaced_unit_at_backend_check_never_receives_initial_term(self):
        _, attempt, _ = self.preempt_exited_parent(deliver=False)
        action, = self.store.list_actions(attempt_id=attempt['id'])
        runner = Mock()
        backend = UserSystemdBackend(runner=runner)
        backend.status = Mock(side_effect=[
            SimpleNamespace(is_cleanup_ready=False, invocation_id=attempt['invocation_id']),
            SimpleNamespace(invocation_id='b' * 32)])
        self.coordinator.systemd = backend
        with self.assertRaises(UnitIdentityError):
            self.coordinator._execute_signal(action, kill=False)
        runner.assert_not_called()

    def test_no_preempt_kill_for_exit_before_term_delivery(self):
        job, attempt, _ = self.preempt_exited_parent(deliver=False)
        self.now += 60
        for _ in range(2):
            self.coordinator._reconcile_attempts()
            self.coordinator._process_actions()
        self.systemd.kill.assert_not_called()
        self.systemd.terminate.assert_not_called()
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_guest_already_received_kill_at_recall(self):
        _, attempt, _ = self.preempt_exited_parent(guest=True)
        action, = self.store.list_actions(attempt_id=attempt['id'])
        self.coordinator._execute_signal(action, kill=False)
        self.now += 60
        self.coordinator._reconcile_attempts()
        self.coordinator._process_actions()
        self.assert_killed_original_once(attempt)
        self.assertEqual(len(self.store.list_leases()), 1)

    def test_missing_original_invocation_cannot_be_inferred_after_term(self):
        _, attempt, _ = self.preempt_exited_parent()
        self.coordinator._on_unit_exited(attempt, self.systemd.status.return_value)
        self.store.update_attempt(attempt['id'], invocation_id=None)
        self.systemd.status.return_value.invocation_id = 'b' * 32
        self.now += 60
        self.coordinator._reconcile_attempts()
        self.coordinator._process_actions()
        self.systemd.kill.assert_not_called()
        self.assertIsNone(self.store.get_attempt(attempt['id'])['invocation_id'])
        self.assertEqual(len(self.store.list_leases()), 1)


if __name__ == '__main__':
    unittest.main()
