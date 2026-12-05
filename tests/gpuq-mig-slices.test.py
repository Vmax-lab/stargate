"""Half cards (MIG slices) on cards an administrator split: dispatch, leases,
process attribution, priority and borrowing. Real SQLite; no GPU or systemd."""
import dataclasses
import importlib.util
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest import mock
import uuid

loader = importlib.util.spec_from_file_location('slices_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
from gpuq import mig
from gpuq.backends import NvidiaSmiProvider
from gpuq.constants import AttemptState, JobState
from gpuq.mig import MigSettings
from gpuq.rpc import ApiError
from gpuq.store import StoreConflictError
from gpuq.submission import validate_submission

A, B = 'MIG-00000000-0000-4000-8000-0000000000a0', 'MIG-00000000-0000-4000-8000-0000000000a1'
# `nvidia-smi -L` and `-q -x` built from NVIDIA's documented formats; not yet
# checked on a real card with instances (see the PR's go-live checklist).
LISTING = ''.join(f'GPU {i}: NVIDIA RTX 6000D (UUID: GPU-{i})\n' for i in range(3)) + (
    'GPU 3: NVIDIA RTX 6000D (UUID: GPU-3)\n'
    f'  MIG 1g.42gb     Device  0: (UUID: {A})\n'
    f'  MIG 1g.42gb     Device  1: (UUID: {B})\n')


def query_xml(card='GPU-3', devices=((0, 1, 0, 42375, 0), (1, 2, 0, 42375, 0)), processes=()):
    rows = ''.join(
        f'<mig_device><index>{i}</index><gpu_instance_id>{gi}</gpu_instance_id>'
        f'<compute_instance_id>{ci}</compute_instance_id><fb_memory_usage><total>{total} MiB</total>'
        f'<reserved>0 MiB</reserved><used>{used} MiB</used><free>{total - used} MiB</free></fb_memory_usage></mig_device>'
        for i, gi, ci, total, used in devices)
    found = ''.join(
        f'<process_info><gpu_instance_id>{gi}</gpu_instance_id><compute_instance_id>{ci}</compute_instance_id>'
        f'<pid>{pid}</pid><type>C</type><process_name>python</process_name><used_memory>{memory} MiB</used_memory></process_info>'
        for gi, ci, pid, memory in processes)
    return ('<?xml version="1.0" ?>\n<!DOCTYPE nvidia_smi_log SYSTEM "nvsmi_device_v12.dtd">\n'
            f'<nvidia_smi_log><gpu id="00000000:89:00.0"><uuid>{card}</uuid><mig_mode><current_mig>Enabled</current_mig>'
            f'</mig_mode><mig_devices>{rows}</mig_devices><processes>{found}</processes></gpu></nvidia_smi_log>')


class Provider:
    def __init__(self, listing=LISTING, xml=None, processes=None):
        self.listing, self.xml, self.mig_processes, self.calls = listing, xml or query_xml(), processes or {}, []

    def read_text(self, arguments, operation):
        self.calls.append(arguments)
        if isinstance(self.xml, Exception) and arguments[0] == '-q':
            raise self.xml
        return self.listing if arguments == ['-L'] else self.xml


class Slices(unittest.TestCase):
    submit = F.SchedulerPriorityTests.submit
    running = F.SchedulerPriorityTests.running
    snapshot = F.SchedulerPriorityTests.snapshot
    state = F.SchedulerPriorityTests.state

    def setUp(self):
        F.SchedulerPriorityTests.setUp(self)
        self.config = dataclasses.replace(self.config, mig=MigSettings(manual_gpu_uuids=('GPU-3',)))
        self.coordinator.config = self.config
        self.provider = Provider()
        self.coordinator.gpu_provider = self.provider
        self.refresh()

    def refresh(self, occupied=(), card_pids=None, statuses=None):
        """Card 3 is split by an administrator; idle confirmations are met."""
        self.snapshot(occupied=occupied)
        devices = tuple(
            dataclasses.replace(d, mig_enabled=True, utilization_percent=None,
                                compute_pids=tuple(card_pids or ()), compute_memory_mib=dict(card_pids or {}))
            if d.index == 3 else d for d in self.coordinator._snapshot)
        self.coordinator._snapshot = mig.expand(self.coordinator, devices, statuses, self.store.list_leases())
        self.coordinator._idle_counts.update({d.uuid: 2 for d in self.coordinator._snapshot if d.mig_parent})
        return self.coordinator._snapshot

    def device(self, uuid_value):
        return next(d for d in self.coordinator._snapshot if d.uuid == uuid_value)

    def on_slice(self, uuid_value, **overrides):
        """A running job holding one slice, exactly as the scheduler records it."""
        job = self.submit(slice={'min_memory_mib': 0}, **overrides)
        device = self.device(uuid_value)
        attempt_id = 'A' + uuid.uuid4().hex
        control, log = self.coordinator._create_attempt_paths(job['id'], attempt_id)
        attempt = self.store.create_attempt(
            job['id'], attempt_id=attempt_id, state=AttemptState.RUNNING,
            gpu_uuids=[uuid_value], gpu_indices=[device.index],
            unit_name='gpuq-' + attempt_id.lower(), unit_token='attempt:' + attempt_id,
            boot_id='test-boot', invocation_id='a' * 32, control_dir=str(control), log_path=str(log))
        self.store.acquire_leases(job['id'], attempt_id, {uuid_value: device.index})
        self.store.update_job(job['id'], state=JobState.RUNNING)
        return self.store.get_job(job['id']), attempt

    def slices(self, job):
        return [lease['gpu_uuid'] for lease in self.store.list_leases(job_id=job['id'])]

    def reason(self, job):
        return self.store.get_job(job['id'])['state_reason'] or ''

    def terminated(self):
        return sorted(action['attempt_id'] for action in self.store.list_actions() if action['action_type'] == 'TERM_UNIT')

    # ------------------------------------------------------------ discovery

    def test_each_slice_is_a_device_and_shows_as_its_card_outside(self):
        a, b = self.device(A), self.device(B)
        self.assertEqual((a.index, b.index, a.mig_parent, a.memory_total_mib), (4016, 4032, 'GPU-3', 42375))
        self.assertEqual([d.index for d in self.coordinator._free_devices()], [0, 1, 2])
        status = self.coordinator.handle_api('status', {})
        self.assertIn('mig-slice-v1', status['daemon']['capabilities'])
        self.assertEqual([(row['card'], row['state'], row['memory_total_mb']) for row in status['daemon']['mig_slices']],
                         [(3, 'free', 42375), (3, 'free', 42375)])
        self.assertEqual(status['daemon']['mig_cards'], [{'index': 3, 'mode': 'manual'}])
        self.assertEqual([row['index'] for row in status['gpu_usage']], [0, 1, 2, 3])

    def test_without_a_mig_section_nothing_changes(self):
        self.coordinator.config = dataclasses.replace(self.config, mig=None)
        self.snapshot()
        devices = tuple(dataclasses.replace(d, mig_enabled=d.index == 3) for d in self.coordinator._snapshot)
        self.provider.calls.clear()
        self.assertIs(mig.expand(self.coordinator, devices, {}, []), devices)
        self.assertEqual(self.provider.calls, [])
        self.assertNotIn('mig-slice-v1', self.coordinator.handle_api('status', {})['daemon']['capabilities'])
        with self.assertRaises(ApiError) as caught:
            self.coordinator.handle_api('submit', dict(self.raw(slice={'min_memory_mib': 0})))
        self.assertIn('这台服务器没有开放半张卡', str(caught.exception))

    def raw(self, **overrides):
        return {'submit_key': str(uuid.uuid4()), 'name': 'test', 'owner': 'test-user', 'priority': 2,
                'dispatch_mode': 'queue', 'yield_policy': 'never', 'checkpoint_capability': 'none',
                'restart_policy': 'never', 'gpu_count': 1, 'placement': 'any', 'requested_gpu_uuids': [],
                'argv': [F.sys.executable, '-c', 'pass'], 'cwd': str(self.root), 'env': {}, **overrides}

    def test_unknown_slice_memory_or_numbers_are_never_free(self):
        self.provider.xml = RuntimeError('nvidia-smi -q failed')
        self.refresh()
        self.assertEqual([d for d in self.coordinator._snapshot if d.mig_parent], [])
        self.assertIn('读不到切片的显存和编号', self.coordinator.handle_api('status', {})['daemon']['mig_cards'][0]['problem'])
        # Old drivers name the slice MIG-GPU-<card>/<GI>/<CI>: numbers known, memory unknown.
        self.provider.listing = LISTING.replace(A, 'MIG-GPU-3/1/0').replace(B, 'MIG-GPU-3/2/0')
        self.refresh()
        old = self.device('MIG-GPU-3/1/0')
        self.assertEqual((old.index, old.memory_total_mib, old.memory_used_mib), (4016, 42373, 42373))
        self.assertEqual(mig.free_slices(self.coordinator), [])

    def test_a_card_process_of_a_slice_job_counts_on_its_slice_and_others_stay_external(self):
        job, attempt = self.on_slice(A)
        group = '/user.slice/user-1001.slice/user@1001.service/app.slice/gpuq-x.service'
        self.coordinator.cgroup_for_pid = lambda pid: group + '/payload' if pid == 4242 else None
        devices = self.refresh(card_pids={4242: 900, 5555: 100},
                               statuses={attempt['id']: SimpleNamespace(control_group=group)})
        card = next(d for d in devices if d.uuid == 'GPU-3')
        self.assertEqual((self.device(A).compute_pids, card.compute_pids), ((4242,), (5555,)))
        # nvidia-smi may also name the slice itself, by GI/CI or by MIG UUID.
        self.provider.xml = query_xml(processes=((2, 0, 7000, 300),))
        self.provider.mig_processes = {A: {7100: 50}}
        self.refresh()
        self.assertEqual((self.device(A).compute_pids, self.device(B).compute_pids), ((7100,), (7000,)))
        # A process on the card that no slice claims could be on either slice.
        self.provider.xml, self.provider.mig_processes = query_xml(), {}
        self.refresh()
        self.coordinator._external = {'GPU-3': {5555}}
        self.assertEqual(mig.free_slices(self.coordinator), [])

    def test_the_backend_accepts_compute_rows_that_name_a_slice(self):
        def runner(argv, **kwargs):
            out = ('3, GPU-3, 85651, 900, 84751, [N/A], Enabled\n' if argv[1].startswith('--query-gpu=')
                   else f'{A}, 4242, 900\nGPU-3, 5555, [N/A]\n')
            return subprocess.CompletedProcess(argv, 0, out, '')
        source = NvidiaSmiProvider(runner=runner)
        (card,) = source.snapshot()
        self.assertEqual((card.compute_pids, source.mig_processes), ((5555,), {A: {4242: 900}}))

    def test_a_leased_slice_that_vanished_keeps_the_audit_healthy(self):
        job, attempt = self.on_slice(A)
        self.provider.listing = LISTING.replace(f'  MIG 1g.42gb     Device  0: (UUID: {A})\n', '')
        devices = self.refresh()
        ghost = self.device(A)
        self.assertEqual((ghost.index, ghost.compute_pids, ghost.memory_used_mib), (4016, (), 0))
        self.coordinator._audit_gpu_fences(self.store.list_attempts(states=[AttemptState.RUNNING]),
                                           self.store.list_leases(), [], devices, {})

    def test_parsers_tolerate_known_formats(self):
        self.assertEqual(mig.parse_list(LISTING)['GPU-3'], [(0, '1g.42gb', A, None, None), (1, '1g.42gb', B, None, None)])
        old = 'GPU 0: A100 (UUID: GPU-0)\n  MIG 1g.5gb Device 0: (UUID: MIG-GPU-0/7/0)\n'
        self.assertEqual(mig.parse_list(old)['GPU-0'], [(0, '1g.5gb', 'MIG-GPU-0/7/0', 7, 0)])
        parsed = mig.parse_query(query_xml(processes=((1, 0, 42, 10),)))['GPU-3']
        self.assertEqual((parsed['devices'][1], parsed['processes']), ((2, 0, 42375, 0), [(1, 0, 42, 10)]))
        self.assertEqual(mig.parse_query('<nvidia_smi_log><gpu><uuid>GPU-0</uuid></gpu></nvidia_smi_log>'),
                         {'GPU-0': {'devices': {}, 'processes': []}})

    # ------------------------------------------------------------ dispatch

    def test_a_slice_job_starts_on_a_slice_with_its_own_environment(self):
        first, second, third = (self.submit(slice={'min_memory_mib': 0}) for _ in range(3))
        whole = self.submit()
        mig.schedule(self.coordinator)
        self.coordinator._schedule()
        self.assertEqual([self.state(job) for job in (first, second, third, whole)], ['STARTING', 'STARTING', 'PENDING', 'STARTING'])
        self.assertEqual((self.slices(first), self.slices(second), self.slices(whole)), ([A], [B], ['GPU-0']))
        self.assertIn('半张卡都在用（共 2 个）', self.reason(third))
        start = next(a for a in self.store.list_actions() if a['job_id'] == first['id'])
        env = start['payload']['env']
        self.assertEqual({key: env[key] for key in ('CUDA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_DEVICES', 'GPUQ_ASSIGNED_GPU_UUIDS',
                                                    'GPUQ_ASSIGNED_GPU_INDICES', 'GPUQ_MIG_PARENT_UUID', 'GPUQ_MIG_GI',
                                                    'GPUQ_MIG_CI', 'GPUQ_MIG_MEMORY_MIB')},
                         {'CUDA_VISIBLE_DEVICES': A, 'NVIDIA_VISIBLE_DEVICES': A, 'GPUQ_ASSIGNED_GPU_UUIDS': A,
                          'GPUQ_ASSIGNED_GPU_INDICES': '3', 'GPUQ_MIG_PARENT_UUID': 'GPU-3', 'GPUQ_MIG_GI': '1',
                          'GPUQ_MIG_CI': '0', 'GPUQ_MIG_MEMORY_MIB': '42375'})
        jobs = {job['id']: job for job in self.coordinator.handle_api('status', {})['jobs']}
        self.assertEqual((jobs[first['id']]['assigned_gpu_indices'], jobs[first['id']]['slice']), ([3], {'min_memory_mib': 0}))
        shown = self.coordinator.handle_api('show', {'job_id': first['id']})
        self.assertEqual((shown['attempts'][0]['gpu_indices'], shown['leases'][0]['gpu_index']), ([3], 3))

    def test_a_slice_too_small_for_the_request_is_not_used(self):
        job = self.submit(slice={'min_memory_mib': 60 * 1024})
        mig.schedule(self.coordinator)
        self.assertEqual(self.state(job), 'PENDING')
        self.assertIn('现有的半张卡显存不够 60 GiB；请改用整卡', self.reason(job))

    def test_whole_card_work_never_takes_or_preempts_a_slice(self):
        for i in range(3):
            self.running((i,), priority=2, yield_policy='never')
        low = [self.on_slice(uuid_value, priority=0, yield_policy='now', restart_policy='on-preempt')
               for uuid_value in (A, B)]
        self.refresh(occupied=(0, 1, 2))
        urgent = self.submit(priority=4)
        self.coordinator._schedule()
        self.assertEqual((self.state(urgent), self.terminated()), ('PENDING', []))
        self.assertEqual([self.state(job) for job, _ in low], ['RUNNING', 'RUNNING'])

    def test_a_slice_job_never_preempts_whole_card_work_only_a_lower_slice(self):
        idle = [self.running((i,), priority=0, yield_policy='now', restart_policy='on-preempt') for i in range(3)]
        protected, _ = self.on_slice(A, priority=2, yield_policy='never')
        volunteer, attempt = self.on_slice(B, priority=0, yield_policy='now', restart_policy='on-preempt')
        self.refresh(occupied=(0, 1, 2))
        urgent = self.submit(slice={'min_memory_mib': 0}, priority=4)
        mig.schedule(self.coordinator)
        self.assertEqual(self.terminated(), [attempt['id']])
        self.assertEqual([self.state(job) for job, _ in idle], ['RUNNING'] * 3)
        self.assertEqual((self.state(protected), self.state(urgent)), ('RUNNING', 'PENDING'))
        self.assertIn('等待被让出的半张卡空出来', self.reason(urgent))
        # The victim is still leaving: no second victim for the same job.
        mig.schedule(self.coordinator)
        self.assertEqual(self.terminated(), [attempt['id']])

    def test_equal_priority_slices_never_preempt_each_other(self):
        self.on_slice(A, priority=2, yield_policy='now', restart_policy='on-preempt')
        self.on_slice(B, priority=2, yield_policy='now', restart_policy='on-preempt')
        self.refresh()
        waiting = self.submit(slice={'min_memory_mib': 0}, priority=2)
        mig.schedule(self.coordinator)
        self.assertEqual((self.state(waiting), self.terminated()), ('PENDING', []))

    # ------------------------------------------------------------ borrowing

    def test_borrowed_work_waits_while_the_team_waits_and_leaves_a_slice_for_the_team(self):
        team_whole = self.submit(gpu_count=4)
        guest = self.submit(slice={'min_memory_mib': 0}, owner='guest:ours', priority=0,
                            yield_policy='now', restart_policy='on-preempt')
        mig.schedule(self.coordinator)
        self.assertEqual(self.state(guest), 'PENDING')
        self.coordinator._api_cancel({'job_id': team_whole['id']})
        mig.schedule(self.coordinator)
        self.assertEqual((self.state(guest), self.slices(guest)), ('STARTING', [A]))
        borrowed, attempt = self.on_slice(B, owner='guest:ours', priority=0, yield_policy='now', restart_policy='on-preempt')
        self.store.update_job(guest['id'], state=JobState.RUNNING)
        first = self.store.list_attempts(job_id=guest['id'])[0]
        self.store.update_attempt(first['id'], state=AttemptState.RUNNING)
        with F.sqlite3.connect(self.config.db_path) as db:  # the slice on B started last
            for order, attempt_id in enumerate([first['id'], attempt['id']]):
                db.execute('UPDATE attempts SET started_at=? WHERE id=?', (1000 + order, attempt_id))
        team = self.submit(slice={'min_memory_mib': 0}, priority=0, yield_policy='now', restart_policy='on-preempt')
        mig.schedule(self.coordinator)
        # Only the latest borrowed slice leaves, for one waiting team job; the
        # whole-card return never moves a guest off a slice.
        self.assertEqual(self.coordinator._return_borrowed_cards(), 0)
        self.assertEqual(mig.return_borrowed(self.coordinator), 1)
        self.assertEqual(self.terminated(), [attempt['id']])
        self.assertEqual(mig.return_borrowed(self.coordinator), 0)
        self.assertEqual(self.state(team), 'PENDING')

    def test_a_borrowed_gpu_terminal_only_gets_whole_cards(self):
        with self.assertRaises(ApiError) as caught:
            self.coordinator.handle_api('submit', {**self.raw(slice={'min_memory_mib': 0}, owner='guest:ours'),
                                                   'keep_terminal': True})
        self.assertIn('借用的带显卡终端只能用整卡', str(caught.exception))

    # ------------------------------------------------------------ submission

    def test_a_slice_job_is_one_slice_and_keeps_its_request_across_restart(self):
        for overrides, message in [({'gpu_count': 2}, '切片任务只能用一个切片；要多卡请用整卡'),
                                   ({'placement': 'pinned', 'requested_gpu_uuids': ['GPU-1']}, '不能指定显卡'),
                                   ({'placement': 'pinned', 'requested_gpu_uuids': ['GPU-1'], 'share_gpu': True,
                                     'vram_mb': 1000}, '不能指定显卡')]:
            with self.subTest(overrides=overrides), self.assertRaisesRegex(ValueError, message):
                validate_submission(self.raw(slice={'min_memory_mib': 0}, **overrides), 4)
        raw = validate_submission(self.raw(slice={'min_memory_mib': 1024}), 4)
        job = self.store.submit_job(raw)
        self.store.close()
        self.store.open()
        self.assertEqual(self.store.get_job(job['id'])['slice'], {'min_memory_mib': 1024})
        self.assertEqual(self.store.submit_job(raw)['id'], job['id'])
        with self.assertRaises(StoreConflictError):
            self.store.submit_job({**raw, 'slice': {'min_memory_mib': 0}})
        self.assertNotIn('slice', self.submit())

    # ------------------------------------------------------------ full tick

    def test_a_full_tick_on_a_split_card_dispatches_a_slice_job(self):
        def runner(argv, **kwargs):
            if argv[1].startswith('--query-gpu='):
                out = ''.join(f'{i}, GPU-{i}, 85651, 0, 85651, 0, Disabled\n' for i in range(3)) + \
                    '3, GPU-3, 85651, 0, 85041, [N/A], Enabled\n'
            elif argv[1].startswith('--query-compute-apps='):
                out = ''
            else:
                out = LISTING if argv[1:] == ['-L'] else query_xml()
            return subprocess.CompletedProcess(argv, 0, out, '')
        self.coordinator.gpu_provider = NvidiaSmiProvider(runner=runner)
        job = self.submit(slice={'min_memory_mib': 0})
        self.coordinator.tick()  # the first pass only observes
        self.assertEqual(self.state(job), 'PENDING')
        self.coordinator.tick()
        self.assertEqual((self.coordinator.health_name, self.state(job), self.slices(job)), ('ok', 'STARTING', [A]))


if __name__ == '__main__':
    unittest.main()
