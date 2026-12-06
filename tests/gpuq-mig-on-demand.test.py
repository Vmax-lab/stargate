"""On-demand half cards: the scheduler splits an idle card for slice jobs and
makes it whole again for whole-card jobs, with priorities, yielding, borrowing,
backfill and the anti-flapping rules. Real SQLite; the cards and the root
helper are simulated (nvidia-smi formats from NVIDIA's documentation)."""
import dataclasses
import importlib.util
from pathlib import Path
import unittest

loader = importlib.util.spec_from_file_location('on_demand_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
from gpuq import mig, mig_auto
from gpuq.constants import AttemptState, JobState
from gpuq.mig import MigSettings
from gpuq.rpc import ApiError

SLICE = {'min_memory_mib': 0}


class Cards:
    """Four cards; any of them can be put in MIG mode and split in two."""

    def __init__(self):
        self.mig = {i: False for i in range(4)}
        self.instances = {i: {} for i in range(4)}   # GI -> MIG UUID (CI 0)
        self.orphans = {i: set() for i in range(4)}  # GPU instances without a compute instance
        self.calls, self.fail, self.pending_only = [], None, False

    @staticmethod
    def uuid(card, gi):
        return f'MIG-00000000-0000-4000-8000-0000000000{card}{gi}'

    def read_text(self, arguments, operation):
        if arguments == ['-L']:
            lines = []
            for card in range(4):
                lines.append(f'GPU {card}: NVIDIA RTX 6000D (UUID: GPU-{card})')
                for number, gi in enumerate(sorted(self.instances[card])):
                    lines.append(f'  MIG 1g.42gb     Device  {number}: (UUID: {self.instances[card][gi]})')
            return '\n'.join(lines) + '\n'
        if arguments[:2] == ['-q', '-x']:
            gpus = ''
            for card in map(int, arguments[3].split(',')):
                rows = ''.join(
                    f'<mig_device><index>{number}</index><gpu_instance_id>{gi}</gpu_instance_id>'
                    '<compute_instance_id>0</compute_instance_id><fb_memory_usage><total>42375 MiB</total>'
                    '<used>0 MiB</used></fb_memory_usage></mig_device>'
                    for number, gi in enumerate(sorted(self.instances[card])))
                gpus += f'<gpu id="0"><uuid>GPU-{card}</uuid><mig_devices>{rows}</mig_devices><processes></processes></gpu>'
            return f'<?xml version="1.0" ?>\n<nvidia_smi_log>{gpus}</nvidia_smi_log>'
        if arguments[:2] == ['mig', '-lgi']:
            # Like the real driver: the scheduler account may not list GPU instances.
            raise RuntimeError('Failed to display GPU instances: Insufficient Permissions')
        raise AssertionError(arguments)

    def helper(self, argv):
        self.calls.append(argv)
        if self.fail:
            return {'error': self.fail}
        if argv == ['status']:
            return {'cards': [{'uuid': f'GPU-{card}', 'current': 'Enabled' if self.mig[card] else 'Disabled',
                               'gis': sorted(set(self.instances[card]) | self.orphans[card])} for card in (2, 3)]}
        operation, card = argv[0], int(argv[1].split('-')[1])
        if operation == 'enable':
            if self.pending_only:
                return {'current': 'Disabled', 'pending': 'Enabled'}
            self.mig[card] = True
            return {'current': 'Enabled', 'pending': 'Enabled'}
        if operation == 'disable':
            if self.instances[card] or self.orphans[card]:
                return {'error': '卡上还有程序在用，等它结束后再切换'}
            self.mig[card] = False
            return {'current': 'Disabled', 'pending': 'Disabled'}
        if operation == 'create':
            assert argv[2] == '9'
            gi = min({1, 2} - set(self.instances[card]) - self.orphans[card])
            self.instances[card][gi] = self.uuid(card, gi)
            return {'gi': gi, 'ci': 0}
        if operation == 'destroy':
            gi = int(argv[2])
            self.instances[card].pop(gi, None)
            self.orphans[card].discard(gi)
            return {'destroyed': gi}
        raise AssertionError(argv)


class OnDemand(unittest.TestCase):
    submit = F.SchedulerPriorityTests.submit
    running = F.SchedulerPriorityTests.running
    snapshot = F.SchedulerPriorityTests.snapshot
    state = F.SchedulerPriorityTests.state

    def setUp(self):
        F.SchedulerPriorityTests.setUp(self)
        self.config = dataclasses.replace(self.config, mig=MigSettings(auto_gpu_uuids=('GPU-2', 'GPU-3')))
        self.coordinator.config = self.config
        self.cards = Cards()
        self.coordinator.gpu_provider = self.cards
        self.coordinator.mig_helper = self.cards.helper
        self.now = 1_000_000.0
        self.coordinator.clock = lambda: self.now
        self.refresh()
        mig.schedule(self.coordinator)  # the first tick after a start only reconciles
        self.assertEqual(self.cards.calls, [])

    def refresh(self, occupied=()):
        self.snapshot(occupied=occupied)
        devices = tuple(dataclasses.replace(d, mig_enabled=self.cards.mig[d.index],
                                            utilization_percent=None if self.cards.mig[d.index] else 0)
                        for d in self.coordinator._snapshot)
        self.coordinator._snapshot = mig.expand(self.coordinator, devices, None, self.store.list_leases())
        self.coordinator._idle_counts.update({d.uuid: 2 for d in self.coordinator._snapshot})

    def tick(self, seconds=5):
        """What one scheduler pass does, in order."""
        self.now += seconds
        self.refresh()
        self.coordinator._schedule()
        mig.schedule(self.coordinator)
        self.coordinator._return_borrowed_cards()
        mig.return_borrowed(self.coordinator)

    def record(self, card):
        return mig_auto.load(self.coordinator, f'GPU-{card}')

    def leases(self, job):
        return [lease['gpu_uuid'] for lease in self.store.list_leases(job_id=job['id'])]

    def reason(self, job):
        return self.store.get_job(job['id'])['state_reason'] or ''

    def terminated(self):
        return sorted(action['attempt_id'] for action in self.store.list_actions() if action['action_type'] == 'TERM_UNIT')

    def busy(self, *cards, **overrides):
        """Whole-card work on these cards that nobody may interrupt."""
        return [self.running((card,), **{'priority': 4, **overrides}) for card in cards]

    def on_slice(self, card, gi, **overrides):
        job = self.submit(slice=SLICE, **overrides)
        device = next(d for d in self.coordinator._snapshot if d.uuid == Cards.uuid(card, gi))
        attempt_id = 'A' + job['id']
        control, log = self.coordinator._create_attempt_paths(job['id'], attempt_id)
        attempt = self.store.create_attempt(
            job['id'], attempt_id=attempt_id, state=AttemptState.RUNNING, gpu_uuids=[device.uuid],
            gpu_indices=[device.index], unit_name='gpuq-' + attempt_id.lower(), unit_token='attempt:' + attempt_id,
            boot_id='test-boot', invocation_id='a' * 32, control_dir=str(control), log_path=str(log))
        self.store.acquire_leases(job['id'], attempt_id, {device.uuid: device.index})
        self.store.update_job(job['id'], state=JobState.RUNNING)
        return self.store.get_job(job['id']), attempt

    def split(self, card, slices=2):
        """A card the platform split earlier."""
        self.cards.mig[card] = True
        for _ in range(slices):
            self.cards.helper(['create', f'GPU-{card}', '9'])
        mig_auto.save(self.coordinator, f'GPU-{card}', {'mode': 'auto', 'gis': sorted(self.cards.instances[card]),
                                                       'failures': 0, 'switched_at': self.now - 600})
        self.cards.calls.clear()
        self.refresh()

    def end(self, attempt):
        self.store.update_attempt(attempt['id'], state=AttemptState.DRAINING, exit_code=-15)
        self.coordinator._finalize_attempt(self.store.get_attempt(attempt['id']))

    # ---------------------------------------------------------------- splitting

    def test_an_idle_card_is_split_for_a_slice_job_and_the_next_half_fills_it(self):
        first = self.submit(slice=SLICE)
        self.tick()
        # The highest free card of those allowed; low numbers stay whole.
        self.assertEqual(self.cards.calls, [['enable', 'GPU-3'], ['create', 'GPU-3', '9']])
        self.assertEqual((self.record(3)['gis'], self.record(3)['switched_at']), ([1], self.now))
        self.assertIn('正在切出半张卡', self.reason(first))
        self.tick()
        self.assertEqual((self.state(first), self.leases(first)), ('STARTING', [Cards.uuid(3, 1)]))
        second = self.submit(slice=SLICE)
        self.tick()
        self.assertEqual(self.cards.calls[-1], ['create', 'GPU-3', '9'])
        self.tick()
        self.assertEqual(self.leases(second), [Cards.uuid(3, 2)])
        self.assertFalse(self.cards.mig[2])
        events = [event['event_type'] for event in self.store.list_events(limit=1000)]
        self.assertEqual((events.count('MIG_MODE_CHANGED'), events.count('MIG_SLICE_CREATED')), (1, 2))

    def test_no_split_while_a_whole_job_of_equal_or_higher_priority_waits(self):
        self.busy(0, 1)
        whole = self.submit(gpu_count=3, priority=2)
        small = self.submit(slice=SLICE, priority=2)
        for _ in range(3):
            self.tick()
        self.assertEqual(self.cards.calls, [])
        self.assertIn('整卡任务在等', self.reason(small))
        self.assertEqual(self.state(whole), 'PENDING')
        urgent = self.submit(slice=SLICE, priority=4)
        self.tick()
        self.assertEqual(self.cards.calls[:1], [['enable', 'GPU-3']])
        self.tick()
        self.assertEqual(self.leases(urgent), [Cards.uuid(3, 1)])

    def test_a_card_waits_two_minutes_between_switches_and_one_card_changes_per_tick(self):
        mig_auto.save(self.coordinator, 'GPU-3', {'mode': 'auto', 'gis': [], 'switched_at': self.now})
        mig_auto.save(self.coordinator, 'GPU-2', {'mode': 'auto', 'gis': [], 'switched_at': self.now})
        job = self.submit(slice=SLICE)
        self.tick(60)
        self.assertEqual(self.cards.calls, [])
        self.assertIn('正在切出半张卡', self.reason(job))
        self.tick(61)
        self.assertEqual(self.cards.calls, [['enable', 'GPU-3'], ['create', 'GPU-3', '9']])

    def test_a_slice_job_never_preempts_whole_card_work(self):
        self.busy(0, 1, 2, 3, priority=0, yield_policy='now', preempt_idle_only=True)
        job = self.submit(slice=SLICE, priority=4)
        for _ in range(3):
            self.tick()
        self.assertEqual((self.cards.calls, self.terminated(), self.state(job)), ([], [], 'PENDING'))
        self.assertIn('没有空闲的卡可以切分', self.reason(job))

    # ---------------------------------------------------- back to a whole card

    def test_a_whole_job_gets_an_unused_split_card_back_without_preempting_others(self):
        self.split(3)
        low = self.busy(0, 1, 2, priority=0, yield_policy='now')
        whole = self.submit(priority=2)
        self.tick()
        # The split card is promised to it: nothing else is interrupted.
        self.assertEqual(self.terminated(), [])
        self.assertEqual(self.cards.calls, [['destroy', 'GPU-3', '1'], ['destroy', 'GPU-3', '2'], ['disable', 'GPU-3']])
        self.assertEqual(self.record(3)['whole_for'], whole['id'])
        self.tick()
        self.assertEqual((self.state(whole), self.leases(whole)), ('STARTING', ['GPU-3']))
        # Leased by it, the card is never split again under it.
        self.submit(slice=SLICE, priority=4)
        self.tick(300)
        self.assertNotIn(['enable', 'GPU-3'], self.cards.calls)
        self.assertEqual([self.state(job) for job, _ in low], ['RUNNING'] * 3)

    def test_a_one_card_job_empties_one_split_card_and_leaves_the_other_split(self):
        self.split(2)
        self.split(3)
        self.busy(0, 1)
        whole = self.submit(priority=2)
        for _ in range(3):
            self.tick(130)
        self.assertEqual(self.leases(whole), ['GPU-3'])
        self.assertEqual(self.cards.calls[:3], [['destroy', 'GPU-3', '1'], ['destroy', 'GPU-3', '2'], ['disable', 'GPU-3']])
        # The other card stays split (its unused halves go one by one, as usual).
        self.assertNotIn(['disable', 'GPU-2'], self.cards.calls)
        self.assertTrue(self.cards.mig[2])

    def test_a_whole_job_preempts_all_slices_of_one_card_as_a_group(self):
        self.split(3)
        self.busy(0, 1, 2)
        a, attempt_a = self.on_slice(3, 1, priority=0, yield_policy='now', restart_policy='on-preempt')
        b, attempt_b = self.on_slice(3, 2, priority=2, yield_policy='now', restart_policy='on-preempt')
        whole = self.submit(priority=4)
        self.tick()
        self.assertEqual(self.terminated(), sorted([attempt_a['id'], attempt_b['id']]))
        self.assertEqual(self.record(3)['whole_for'], whole['id'])
        # The halves it frees are not handed to slice work in between.
        newcomer = self.submit(slice=SLICE, priority=4)
        self.tick()
        self.assertEqual(self.leases(newcomer), [])
        self.end(attempt_a)
        self.end(attempt_b)
        self.tick()
        self.assertEqual(self.cards.calls[-1], ['disable', 'GPU-3'])
        self.tick()
        self.assertEqual(self.leases(whole), ['GPU-3'])
        # Requeued halves count again and wait; the card stays whole under the job.
        self.assertEqual([self.state(a), self.state(b)], ['PENDING', 'PENDING'])

    def test_no_group_preemption_when_any_slice_may_not_be_interrupted(self):
        self.split(3)
        self.busy(0, 1, 2)
        self.on_slice(3, 1, priority=0, yield_policy='now')
        self.on_slice(3, 2, priority=0, yield_policy='never')
        whole = self.submit(priority=4)
        self.tick()
        self.assertEqual((self.terminated(), self.state(whole)), ([], 'PENDING'))
        same = self.submit(priority=0, yield_policy='now')
        self.assertEqual(mig_auto.card_candidates(self.coordinator, self.store.get_job(same['id'])), [])

    def test_an_empty_split_card_returns_after_30_minutes_only_without_slice_demand(self):
        self.cards.mig[3] = True
        self.refresh()
        self.tick()
        self.assertEqual(self.cards.calls, [])
        self.tick(29 * 60)
        self.assertEqual(self.cards.calls, [])
        self.tick(2 * 60)
        self.assertEqual(self.cards.calls, [['disable', 'GPU-3']])
        self.assertFalse(self.cards.mig[3])

    def test_a_free_slice_nobody_needs_is_removed_after_two_minutes(self):
        self.split(3)
        self.tick()
        self.assertEqual(self.cards.calls, [])
        self.tick(121)
        self.assertEqual(self.cards.calls, [['destroy', 'GPU-3', '2']])
        self.tick(121)
        self.assertEqual(self.cards.calls[-1], ['destroy', 'GPU-3', '1'])
        self.assertEqual(self.record(3)['gis'], [])

    def test_admin_turns_a_card_back_to_whole_or_keeps_it_by_hand(self):
        self.split(3, slices=1)
        result = self.coordinator.handle_api('mig', {'index': 3, 'mode': 'off'})
        self.assertEqual(result['mode'], 'auto')
        self.tick()
        self.assertEqual(self.cards.calls, [['destroy', 'GPU-3', '1'], ['disable', 'GPU-3']])
        self.coordinator.handle_api('mig', {'index': 3, 'mode': 'manual'})
        self.submit(slice=SLICE)
        self.tick(300)
        self.assertEqual(self.cards.calls[-2:], [['enable', 'GPU-2'], ['create', 'GPU-2', '9']])
        with self.assertRaises(ApiError) as caught:
            self.coordinator.handle_api('mig', {'index': 0, 'mode': 'auto'})
        self.assertIn('没有开放按需切分', caught.exception.message)
        with self.assertRaises(ApiError):
            self.coordinator.handle_api('mig', {'index': 3, 'mode': 'off'})
        self.refresh()
        rows = self.coordinator.handle_api('status', {})['daemon']['mig_cards']
        self.assertEqual([(row['index'], row['mode'], row['state']) for row in rows], [(2, 'auto', 'split'), (3, 'manual', 'whole')])

    # ------------------------------------------------- crashes and coexistence

    def test_instances_the_platform_did_not_make_turn_the_card_manual(self):
        self.split(3, slices=1)
        self.cards.helper(['create', 'GPU-3', '9'])  # an administrator's -cgi
        self.cards.calls.clear()
        self.tick()
        record = self.record(3)
        self.assertEqual((record['mode'], record['problem']), ('manual', '这张卡有平台外建的切片，平台暂不管理'))
        # Nothing is deleted; both slices carry slice jobs as on a hand-split card.
        self.tick(3600)
        self.assertEqual(self.cards.calls, [])
        job = self.submit(slice=SLICE)
        self.tick()
        self.assertEqual(len(self.leases(job)), 1)

    def test_a_crash_after_create_adopts_the_instance_and_cleans_a_half_made_one(self):
        self.cards.mig[3] = True
        self.cards.instances[3][1] = Cards.uuid(3, 1)
        mig_auto.save(self.coordinator, 'GPU-3', {'mode': 'auto', 'gis': [], 'creating': self.now})
        self.tick()
        self.assertEqual((self.record(3)['gis'], self.record(3).get('creating')), ([1], None))
        self.cards.orphans[3].add(2)
        mig_auto.save(self.coordinator, 'GPU-3', {**self.record(3), 'creating': self.now})
        self.tick(30)
        self.assertEqual(self.cards.calls, [])
        self.tick(121)
        self.assertEqual(self.cards.calls, [['status'], ['destroy', 'GPU-3', '2']])
        self.assertEqual((self.cards.orphans[3], self.record(3)['gis']), (set(), [1]))

    def test_an_unreadable_instance_list_is_looked_at_again_later(self):
        self.cards.mig[3] = True
        self.cards.orphans[3].add(1)
        mig_auto.save(self.coordinator, 'GPU-3', {'mode': 'auto', 'gis': [], 'creating': self.now})
        self.cards.fail = '切分小助手没有响应，稍后会再试'
        self.tick(121)
        self.assertEqual(self.cards.calls, [['status']])
        self.cards.fail = None
        self.tick(60)
        self.assertEqual(self.cards.calls, [['status']])
        self.tick(61)
        self.assertEqual(self.cards.calls[1:], [['status'], ['destroy', 'GPU-3', '1']])
        self.assertEqual(self.cards.orphans[3], set())

    def test_a_record_for_a_vanished_instance_is_dropped_and_a_restart_only_reconciles(self):
        self.split(3)
        self.cards.instances[3].pop(2)
        restarted = mig._state(self.coordinator)
        restarted.reconciled = False
        self.submit(slice=SLICE)
        self.tick()
        self.assertEqual((self.record(3)['gis'], self.cards.calls), ([1], []))

    def test_three_failures_stop_switching_until_an_administrator_hands_it_back(self):
        self.cards.fail = '切分没有完成：Insufficient Permissions'
        job = self.submit(slice=SLICE)
        for _ in range(3):
            self.tick(121)
        self.assertEqual(self.record(3)['mode'], 'error')
        self.assertIn('切分出错，需要管理员看一下', self.record(3)['problem'])
        self.assertEqual(self.cards.calls, [['enable', 'GPU-3']] * 3)
        self.cards.fail = None
        self.coordinator.handle_api('mig', {'index': 3, 'mode': 'auto'})
        self.assertEqual((self.record(3)['mode'], self.record(3)['failures']), ('auto', 0))
        self.tick(121)
        self.tick()
        self.assertEqual(len(self.leases(job)), 1)

    def test_a_mode_that_needs_a_reset_is_reported_and_never_retried(self):
        self.cards.pending_only = True
        self.submit(slice=SLICE)
        self.tick()
        self.assertEqual((self.record(3)['pending_reset'], self.record(3)['problem']),
                         (True, '切分模式要重启显卡后才生效，请联系管理员'))
        self.tick(300)
        self.assertNotIn(['enable', 'GPU-3'], self.cards.calls[1:])

    # ------------------------------------------------ borrowing and backfill

    def test_borrowed_halves_leave_when_the_team_needs_whole_cards(self):
        self.split(3)
        self.busy(0, 1, 2)
        guests = [self.on_slice(3, gi, owner='guest:ours', priority=0, yield_policy='now', preempt_idle_only=True)
                  for gi in (1, 2)]
        team = self.submit(priority=0, yield_policy='now')
        self.tick()
        self.assertEqual(self.terminated(), sorted(attempt['id'] for _, attempt in guests))
        self.assertEqual(self.record(3)['whole_for'], team['id'])
        for _, attempt in guests:
            self.end(attempt)
        self.tick()
        self.tick()
        self.assertEqual(self.leases(team), ['GPU-3'])

    def test_a_half_on_a_card_a_whole_job_waits_for_is_a_loan_or_one_batch(self):
        for card in (2, 3):
            self.split(card)
        self.busy(0, 1)
        for card in (2, 3):  # each card stays split under work nobody may interrupt
            self.on_slice(card, 1, priority=4, yield_policy='never')
        head = self.submit(priority=2)
        first = self.submit(slice=SLICE, priority=2)
        second = self.submit(slice=SLICE, priority=2)
        loan = self.submit(slice=SLICE, priority=2, yield_policy='now', restart_policy='on-preempt')
        self.tick()
        self.assertEqual([len(self.leases(job)) for job in (first, second, loan)], [1, 0, 1])
        self.assertTrue(self.store.get_setting('queue-backfill:' + head['id'], False))
        self.assertEqual(self.store.get_setting('borrowed-for:' + loan['id'])['head'], head['id'])
        self.assertIn('本轮不可打断补位已用完', self.reason(second))
        self.assertEqual((self.state(head), self.cards.calls), ('PENDING', []))
        # The loan goes back to the head as soon as its card could be whole.
        self.assertEqual([candidate.job_id for candidate in mig_auto.card_candidates(
            self.coordinator, self.store.get_job(head['id']))], [])


if __name__ == '__main__':
    unittest.main()
