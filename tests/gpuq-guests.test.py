"""Borrowed cards return at once; real SQLite, no GPU or training processes."""
import importlib.util
from pathlib import Path
import unittest

loader = importlib.util.spec_from_file_location('guest_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
from gpuq.constants import ActionType, AttemptState


class Guests(unittest.TestCase):
    setUp = F.SchedulerPriorityTests.setUp
    submit = F.SchedulerPriorityTests.submit
    running = F.SchedulerPriorityTests.running
    snapshot = F.SchedulerPriorityTests.snapshot
    state = F.SchedulerPriorityTests.state

    def guest(self, *indices):
        return self.running(indices, owner='guest:ours', priority=0, yield_policy='now', restart_policy='on-preempt')

    def tick(self):
        self.coordinator._schedule()
        self.coordinator._schedule_shared()
        self.coordinator._return_borrowed_cards()

    def states(self, guests):
        return [self.state(job) for job, _ in guests]

    def test_borrowed_work_keeps_the_lowest_terms_whatever_was_sent(self):
        from gpuq.rpc import ApiError
        sent = {'submit_key': str(F.uuid.uuid4()), 'name': 'x', 'owner': 'guest:ours', 'priority': 4,
                'dispatch_mode': 'queue', 'yield_policy': 'never', 'checkpoint_capability': 'none',
                'restart_policy': 'on-preempt', 'gpu_count': 1, 'placement': 'any', 'requested_gpu_uuids': [],
                'argv': [F.sys.executable, '-c', 'pass'], 'cwd': str(self.root), 'env': {}}
        job = self.store.get_job(self.coordinator._api_submit(sent)['job_id'])
        self.assertEqual((job['priority'], job['yield_policy'], job['preempt_idle_only']), (0, 'now', True))
        shared = self.store.get_job(self.coordinator._api_submit({**sent, 'submit_key': str(F.uuid.uuid4()), 'share_gpu': True,
                                     'vram_mb': 1024, 'placement': 'pinned', 'requested_gpu_uuids': ['GPU-0']})['job_id'])
        self.assertEqual((shared['priority'], shared['preempt_idle_only'], shared['share_gpu']), (0, True, True))
        for operation, field, value in (('set_priority', 'priority_class', 'high'), ('set_priority_rank', 'priority', 4)):
            with self.assertRaises(ApiError):
                self.coordinator.handle_api(operation, {'job_id': job['id'], field: value})
        self.assertEqual(self.store.get_job(job['id'])['priority'], 0)

    def shared(self, owner, index=0):
        job = self.submit(owner=owner, share_gpu=True, vram_mb=4000, placement='pinned', requested_gpu_uuids=[f'GPU-{index}'],
                          **({'priority': 0, 'restart_policy': 'on-preempt'} if owner.startswith('guest:') else {}))
        attempt_id = 'A' + F.uuid.uuid4().hex
        control, log = self.coordinator._create_attempt_paths(job['id'], attempt_id)
        attempt = self.store.create_attempt(
            job['id'], attempt_id=attempt_id, state=AttemptState.RUNNING, gpu_uuids=[f'GPU-{index}'], gpu_indices=[index],
            unit_name='gpuq-' + attempt_id.lower(), unit_token='attempt:' + attempt_id, boot_id='test-boot',
            invocation_id='a' * 32, control_dir=str(control), log_path=str(log))
        self.store.acquire_leases(job['id'], attempt['id'], {f'GPU-{index}': index}, memory_capacity_mb=23000)
        self.store.update_job(job['id'], state=F.JobState.RUNNING)
        self.coordinator._statuses[attempt['id']] = F.SimpleNamespace(control_group='/' + attempt['id'], main_pid=1,
                                                                      is_cleanup_ready=False)
        return self.store.get_job(job['id']), self.store.get_attempt(attempt['id'])

    def place(self, owner, index=0):
        job = self.submit(owner=owner, share_gpu=True, vram_mb=4000, placement='pinned', requested_gpu_uuids=[f'GPU-{index}'],
                          **({'priority': 0} if owner.startswith('guest:') else {}))
        return [device.uuid for device in self.coordinator._shared_devices_for_job(job)]

    def test_borrowed_work_shares_a_card_only_with_borrowed_work(self):
        self.shared('guest:ours', 0)
        self.shared('portal:team', 1)
        self.assertEqual(self.place('guest:other', 0), ['GPU-0'])
        self.assertEqual(self.place('portal:team', 0), [])
        self.assertEqual(self.place('guest:ours', 1), [])
        self.coordinator._external = {'GPU-2': {4242}}
        self.assertEqual(self.place('guest:ours', 2), [])
        self.assertEqual(self.place('portal:team', 2), ['GPU-2'])

    def test_a_shared_card_is_returned_with_all_borrowed_work_on_it(self):
        guests = [self.shared('guest:a', 0), self.shared('guest:b', 0)]
        self.running((1, 2, 3), owner='portal:team')
        self.snapshot(occupied=range(4))
        self.submit(owner='portal:team')
        self.tick()
        self.tick()
        self.assertEqual(self.states(guests), ['PREEMPTING', 'PREEMPTING'])

    def test_work_whose_leaving_frees_a_card_goes_first(self):
        alone = self.guest(1)
        shared = [self.shared('guest:a', 0), self.shared('guest:b', 0)]
        with F.sqlite3.connect(self.config.db_path) as db:  # the shared work started last
            for order, (_, attempt) in enumerate([alone, *shared]):
                db.execute('UPDATE attempts SET started_at=? WHERE id=?', (1000 + order, attempt['id']))
        self.running((2, 3), owner='portal:team')
        self.snapshot(occupied=range(4))
        self.submit(owner='portal:team')
        self.tick()
        self.assertEqual((self.states(shared), self.state(alone[0])), (['RUNNING', 'RUNNING'], 'PREEMPTING'))

    def test_guests_start_only_when_the_owning_team_has_nothing_waiting(self):
        self.running((0, 1, 2))
        head = self.submit(gpu_count=2, owner='portal:team')
        guest = self.submit(owner='guest:ours', priority=4, yield_policy='now')
        self.tick()
        self.assertEqual([self.state(head), self.state(guest)], ['PENDING', 'PENDING'])
        self.coordinator._api_cancel({'job_id': head['id']})
        self.tick()
        self.assertEqual(self.state(guest), 'STARTING')

    def test_the_lowest_team_job_takes_exactly_the_cards_it_needs(self):
        guests = [self.guest(i) for i in range(4)]
        self.snapshot(occupied=range(4))
        self.submit(gpu_count=2, priority=0, owner='portal:team')
        self.tick()
        self.tick()
        self.assertEqual(sorted(self.states(guests)), ['PREEMPTING', 'PREEMPTING', 'RUNNING', 'RUNNING'])

    def test_raising_the_priority_of_a_guest_does_not_keep_its_card(self):
        job, _ = self.guest(0)
        self.running((1, 2, 3), owner='portal:team')
        self.snapshot(occupied=range(4))
        self.store.update_job(job['id'], priority=4)
        self.submit(priority=0, owner='portal:team')
        self.tick()
        self.assertEqual(self.state(job), 'PREEMPTING')

    def test_small_jobs_behind_a_large_one_are_not_held_up_by_guests(self):
        self.running((0, 1), owner='portal:team')
        guests = [self.guest(2), self.guest(3)]
        self.snapshot(occupied=range(4))
        self.submit(gpu_count=4, owner='portal:team')
        self.submit(gpu_count=1, owner='portal:team')
        self.tick()
        self.assertEqual(self.states(guests), ['PREEMPTING', 'PREEMPTING'])

    def test_a_shared_job_gets_its_own_card_back(self):
        guests = [self.guest(0), self.guest(1)]
        self.snapshot(occupied=(0, 1))
        self.submit(owner='portal:team', placement='pinned', requested_gpu_uuids=['GPU-1'], share_gpu=True, vram_mb=4000)
        self.tick()
        self.assertEqual(self.states(guests), ['RUNNING', 'PREEMPTING'])

    def test_a_program_started_outside_the_platform_also_gets_the_card(self):
        guests = [self.guest(0), self.guest(1)]
        self.snapshot(occupied=(0, 1))
        self.coordinator._external = {'GPU-0': {4242}}
        self.tick()
        self.assertEqual(self.states(guests), ['PREEMPTING', 'RUNNING'])
        job, attempt = guests[0]
        self.assertTrue(self.coordinator._preemption_is_still_needed(self.store.get_attempt(attempt['id'])))
        self.store.update_attempt(attempt['id'], state=AttemptState.DRAINING, exit_code=-15)
        self.coordinator._finalize_attempt(self.store.get_attempt(attempt['id']))
        self.assertEqual(self.state(job), 'PENDING', 'our task queues again by itself')

    def test_the_card_is_free_as_soon_as_the_killed_guest_is_gone(self):
        job, attempt = self.guest(0)
        self.running((1, 2, 3), owner='portal:team')
        self.snapshot(occupied=range(4))
        waiting = self.submit(owner='portal:team')
        self.tick()
        action = next(row for row in self.store.list_actions(attempt_id=attempt['id'])
                      if row['action_type'] == ActionType.TERM_UNIT.value)
        self.coordinator._verified_status = lambda value: F.Mock(is_cleanup_ready=False)
        self.coordinator._execute_signal(action, kill=False)
        self.systemd.kill.assert_called_once()
        self.systemd.terminate.assert_not_called()
        self.store.update_attempt(attempt['id'], state=AttemptState.DRAINING, exit_code=-9)
        self.snapshot(occupied=(1, 2, 3))
        self.coordinator._idle_counts['GPU-0'] = 0
        self.coordinator._finalize_draining_attempts()
        self.coordinator._schedule()
        self.assertEqual([self.state(job), self.state(waiting)], ['PENDING', 'STARTING'])


if __name__ == '__main__':
    unittest.main()
