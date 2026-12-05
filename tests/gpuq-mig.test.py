"""Cards in MIG mode: collection keeps working and the card is never a whole card
to schedule, borrow, backfill or reattach. Real SQLite; no GPU or systemd."""
import dataclasses
import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest import mock

loader = importlib.util.spec_from_file_location('mig_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
from gpuq import kept_terminals
from gpuq.backends import NvidiaSmiError, NvidiaSmiProvider

# Real output of a 4-card server right after `nvidia-smi -mig 1`, UUIDs replaced.
SAMPLE = json.loads((Path(__file__).with_name('fixtures') / 'nvidia-smi-mig.json').read_text())
UUIDS = [line.split(', ')[1] for line in SAMPLE['gpuqQuery'].splitlines()]


def provider(rows, apps=''):
    calls = []

    def runner(argv, **kwargs):
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 0, rows if argv[1].startswith('--query-gpu=') else apps, '')
    result = NvidiaSmiProvider(runner=runner)
    result.calls = calls
    return result


class Collection(unittest.TestCase):
    def test_the_real_mig_sample_is_read_with_utilization_unknown(self):
        source = provider(SAMPLE['gpuqQuery'], SAMPLE['computeApps'])
        devices = source.snapshot()
        self.assertIn('mig.mode.current', source.calls[0][1])
        self.assertEqual([(d.index, d.uuid) for d in devices], list(enumerate(UUIDS)))
        self.assertTrue(all(d.mig_enabled for d in devices))
        self.assertEqual({d.utilization_percent for d in devices}, {None})
        self.assertEqual({(d.memory_total_mib, d.memory_used_mib, d.memory_free_mib) for d in devices}, {(85651, 0, 85041)})

    def test_whole_cards_keep_the_strict_reading(self):
        for mode in ('Disabled', '[N/A]', '[Not Supported]'):
            with self.subTest(mode=mode):
                device = provider(f'0, GPU-0, 24000, 10, 23990, 37, {mode}\n').snapshot()[0]
                self.assertEqual((device.utilization_percent, device.mig_enabled), (37, False))
                with self.assertRaisesRegex(NvidiaSmiError, 'utilization is not a non-negative integer'):
                    provider(f'0, GPU-0, 24000, 0, 24000, [N/A], {mode}\n').snapshot()

    def test_other_faults_still_fail_even_on_a_mig_card(self):
        for row in ('0, GPU-0, 24000, [N/A], 24000, [N/A], Enabled',
                    '0, not-a-uuid, 24000, 0, 24000, [N/A], Enabled',
                    '0, GPU-0, 24000, 0, 24000, 101, Enabled',
                    '0, GPU-0, 24000, 0, 24000, [N/A]'):
            with self.subTest(row=row), self.assertRaises(NvidiaSmiError):
                provider(row + '\n').snapshot()


class Scheduling(unittest.TestCase):
    setUp = F.SchedulerPriorityTests.setUp
    submit = F.SchedulerPriorityTests.submit
    running = F.SchedulerPriorityTests.running
    snapshot = F.SchedulerPriorityTests.snapshot
    state = F.SchedulerPriorityTests.state

    def split(self, *indices, occupied=()):
        """Cards `indices` are in MIG mode; idle confirmations are already met."""
        self.snapshot(occupied=occupied)
        self.coordinator._snapshot = tuple(
            dataclasses.replace(d, mig_enabled=True, utilization_percent=None) if d.index in indices else d
            for d in self.coordinator._snapshot)

    def guest(self, *indices):
        return self.running(indices, owner='guest:ours', priority=0, yield_policy='now', restart_policy='on-preempt')

    def cards(self, job):
        return sorted(lease['gpu_index'] for lease in self.store.list_leases(job_id=job['id']))

    def reason(self, job):
        return self.store.get_job(job['id'])['state_reason'] or ''

    def test_a_whole_tick_on_the_real_sample_stays_healthy_and_schedules_nothing(self):
        self.config = dataclasses.replace(self.config, managed_gpu_uuids=tuple(UUIDS))
        self.coordinator.config = self.config
        self.coordinator.gpu_provider = provider(SAMPLE['gpuqQuery'])
        job = self.submit()
        self.coordinator.tick()
        self.coordinator.tick()
        self.assertEqual(self.coordinator.health_name, 'ok')
        self.assertEqual(self.state(job), 'PENDING')
        self.assertIn('另有 4 张已切分（MIG），暂不参与整卡调度', self.reason(job))
        daemon = self.coordinator.handle_api('status', {})['daemon']
        self.assertEqual((daemon['health'], daemon['schedulable_gpu_indices']), ('ok', []))
        self.assertEqual([row['index'] for row in daemon['mig_gpus']], [0, 1, 2, 3])
        self.assertEqual({self.coordinator._idle_counts[uuid] for uuid in UUIDS}, {0})

    def test_the_other_cards_of_the_server_schedule_as_before(self):
        rows = SAMPLE['gpuqQuery'].splitlines()
        rows[2:] = [row.replace('[N/A], Enabled', '0, Disabled') for row in rows[2:]]
        self.config = dataclasses.replace(self.config, managed_gpu_uuids=tuple(UUIDS))
        self.coordinator.config = self.config
        self.coordinator.gpu_provider = provider('\n'.join(rows) + '\n')
        job = self.submit(gpu_count=2)
        self.coordinator.tick()
        self.coordinator.tick()
        self.assertEqual((self.coordinator.health_name, self.state(job), self.cards(job)), ('ok', 'STARTING', [2, 3]))

    def test_idle_counts_never_confirm_a_mig_card(self):
        self.split(1)
        self.coordinator._update_idle_counts({d.uuid: d for d in self.coordinator._snapshot}, [])
        self.assertEqual(self.coordinator._idle_counts, {'GPU-0': 3, 'GPU-1': 0, 'GPU-2': 3, 'GPU-3': 3})

    def test_mig_cards_are_never_free_and_waiting_says_why(self):
        self.split(0, 1)
        self.assertEqual([d.index for d in self.coordinator._free_devices()], [2, 3])
        pair, third = self.submit(gpu_count=2), self.submit()
        self.coordinator._schedule()
        self.assertEqual((self.cards(pair), self.state(third)), ([2, 3], 'PENDING'))
        self.assertIn('另有 2 张已切分（MIG），暂不参与整卡调度', self.reason(third))
        pinned = self.submit(placement='pinned', requested_gpu_uuids=['GPU-1'])
        shared = self.submit(placement='pinned', requested_gpu_uuids=['GPU-0'], share_gpu=True, vram_mb=4000)
        self.coordinator._schedule()
        self.coordinator._schedule_shared()
        self.assertEqual((self.state(pinned), self.state(shared)), ('PENDING', 'PENDING'))
        self.assertIn('指定的 GPU 1 已切分（MIG）', self.reason(pinned))
        self.assertIn('指定的 GPU 0 已切分（MIG）', self.reason(shared))

    def test_no_running_job_is_interrupted_for_a_mig_card(self):
        low = [self.running((i,), priority=0, yield_policy='now') for i in range(3)]
        self.split(3, occupied=(0, 1, 2))
        whole = self.submit(gpu_count=4, priority=4)
        pinned = self.submit(placement='pinned', requested_gpu_uuids=['GPU-3'], priority=4)
        with mock.patch.object(self.coordinator, '_plan_preemption', wraps=self.coordinator._plan_preemption) as plan:
            self.coordinator._schedule()
            plan.assert_not_called()
        self.assertEqual([self.state(job) for job, _ in low], ['RUNNING'] * 3)
        self.assertEqual((self.state(whole), self.state(pinned), self.store.list_actions()), ('PENDING', 'PENDING', []))
        # The same job asking for cards that exist still interrupts as before.
        self.coordinator._api_cancel({'job_id': whole['id']})
        self.coordinator._api_cancel({'job_id': pinned['id']})
        self.submit(gpu_count=3, priority=4)
        self.coordinator._schedule()
        self.assertEqual([self.state(job) for job, _ in low], ['PREEMPTING'] * 3)

    def test_guests_never_get_a_mig_card_and_are_not_kept_because_of_one(self):
        guests = [self.guest(0), self.guest(1)]
        self.split(2, 3, occupied=(0, 1))
        borrower = self.submit(owner='guest:ours', priority=0, yield_policy='now', restart_policy='on-preempt')
        self.coordinator._schedule()
        self.assertEqual(self.state(borrower), 'PENDING')
        # Two idle MIG cards are no room for the team: one guest still makes way.
        self.submit(owner='portal:team')
        self.assertEqual(self.coordinator._return_borrowed_cards(), 1)
        self.assertEqual(sorted(self.state(job) for job, _ in guests), ['PREEMPTING', 'RUNNING'])

    def test_backfill_never_uses_a_mig_card(self):
        self.running((0,))
        self.split(2, 3, occupied=(0,))
        head = self.submit(gpu_count=2)
        first, second = self.submit(), self.submit()
        self.coordinator._schedule()
        self.assertEqual([self.state(job) for job in (head, first, second)], ['PENDING', 'STARTING', 'PENDING'])
        self.assertEqual(self.cards(first), [1])
        self.assertIn('另有 2 张已切分（MIG）', self.reason(head))

    def test_a_kept_terminal_never_reattaches_to_a_card_now_in_mig_mode(self):
        job, attempt = self.guest(0)
        self.store.set_setting(kept_terminals.KEEPS + job['id'], True)
        with mock.patch.object(kept_terminals, 'stop'), mock.patch.object(kept_terminals, 'tell'):
            kept_terminals.give_back(self.coordinator, attempt, job)
            self.split(0)
            kept_terminals.reattach(self.coordinator)
            self.assertEqual(self.store.list_leases(job_id=job['id']), [])
            self.snapshot()
            kept_terminals.reattach(self.coordinator)
        self.assertEqual(self.cards(job), [0])


if __name__ == '__main__':
    unittest.main()
