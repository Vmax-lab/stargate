"""Node side of half cards (MIG slices): submission arguments, device nodes,
this task's CDI entry, monitoring and the gray stack's simulated nvidia-smi.
No GPU, root or container engine; device nodes are simulated."""
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from contextlib import redirect_stdout

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'gpuq'))
from gpuq import mig  # noqa: E402


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


policy = load('slice_policy', 'node/scheduling-policy.py')
devices = load('slice_devices', 'node/gpu-devices.py')
probe = load('slice_probe', 'node/node-probe.py')
oci = load('slice_oci', 'node/personal-oci.py')
rootfs = load('slice_rootfs', 'node/workspace-rootfs.py')
CARD = 'GPU-00000000-0000-4000-8000-000000000003'
SLICE = 'MIG-00000000-0000-4000-8000-0000000000a0'


class Submission(unittest.TestCase):
    def job(self, **overrides):
        return {'cards': 1, 'slice': True, 'minVramGiB': 0, **overrides}

    def test_a_slice_job_asks_the_scheduler_for_one_slice(self):
        self.assertEqual(policy.allocation_arguments(self.job(minVramGiB=40)), ['-g', '1', '--slice', '--slice-min-mib', '40448'])
        self.assertEqual(policy.allocation_arguments({'cards': 2}), ['-g', '2'])
        self.assertIsNone(policy.slice_request({'cards': 1}))

    def test_one_slice_only_and_borrowed_gpu_terminals_keep_whole_cards(self):
        for job in (self.job(cards=2), self.job(elastic={}), self.job(placement={'gpuIndices': [0], 'shared': False})):
            with self.subTest(job=job), self.assertRaisesRegex(ValueError, '切片任务只能用一个切片'):
                policy.slice_request(job)
        with self.assertRaisesRegex(ValueError, '借用的带显卡终端只能用整卡'):
            policy.slice_request(self.job(interactive=True), True)
        policy.slice_request(self.job(interactive=True), False)
        with self.assertRaises(ValueError):
            policy.slice_request(self.job(slice={'min': 1}))

    def test_the_runner_accepts_a_slice_only_for_a_slice_job(self):
        self.assertEqual(policy.allocated_spec(self.job(), ['3'], [SLICE])['cards'], 1)
        with self.assertRaises(ValueError):
            policy.allocated_spec({'cards': 1}, ['3'], [SLICE])


class DeviceNodes(unittest.TestCase):
    """The slice's card node plus its GI/CI access nodes from mig-minors (sample 13 format)."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        info = self.base / 'gpus' / '0000:89:00.0'
        info.mkdir(parents=True)
        (info / 'information').write_text(f'Model: NVIDIA RTX 6000D\nDevice Minor: 3\nGPU UUID: {CARD}\n')
        (self.base / 'mig-minors').write_text('config 1\nmonitor 2\ngpu3/gi1/access 30\ngpu3/gi1/ci0/access 31\n'
                                              'gpu3/gi2/access 39\ngpu3/gi2/ci0/access 40\n')
        self.nodes = {'nvidia3': (195, 3), 'nvidia-caps/nvidia-cap30': (506, 30), 'nvidia-caps/nvidia-cap31': (506, 31)}
        self.created = []

    def lstat(self, path):
        name = str(path).removeprefix(str(self.base / 'dev') + '/')
        if name not in self.nodes:
            raise FileNotFoundError(path)
        major, minor = self.nodes[name]
        return SimpleNamespace(st_mode=stat.S_IFCHR | 0o444, st_uid=0, st_rdev=os.makedev(major, minor))

    def paths(self, gi=1, ci=0):
        with patch.object(Path, 'lstat', lambda path: self.lstat(path)), \
                patch.object(devices.os.path, 'lexists', lambda path: str(path).removeprefix(str(self.base / 'dev') + '/') in self.nodes):
            return devices.slice_paths(CARD, gi, ci, proc_root=self.base / 'gpus', dev_root=self.base / 'dev',
                                       minors=self.base / 'mig-minors', caps=Path('/proc/driver/nvidia/capabilities'),
                                       create=self.created.append)

    def test_card_node_and_both_access_nodes(self):
        dev = self.base / 'dev'
        self.assertEqual(self.paths(), [str(dev / 'nvidia3'), str(dev / 'nvidia-caps/nvidia-cap30'), str(dev / 'nvidia-caps/nvidia-cap31')])
        self.assertEqual(self.created, [])

    def test_a_missing_access_node_is_made_by_nvidia_modprobe_then_checked(self):
        with self.assertRaisesRegex(ValueError, '切片的设备节点还没建好'):
            self.paths(gi=2)
        self.assertEqual([str(path) for path in self.created],
                         ['/proc/driver/nvidia/capabilities/gpu3/mig/gi2/access'])
        self.nodes['nvidia-caps/nvidia-cap31'] = (506, 99)
        with self.assertRaisesRegex(ValueError, '切片的设备节点不对'):
            self.paths()
        with self.assertRaisesRegex(ValueError, '读不到切片的设备编号'):
            self.paths(gi=5)
        with self.assertRaisesRegex(ValueError, '切片编号无效'):
            self.paths(gi='1;x')


class ContainerDevice(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.card = {'name': CARD, 'containerEdits': {
            'deviceNodes': [{'path': '/dev/nvidia3'}, {'path': '/dev/dri/card4'}],
            'hooks': [{'hookName': 'createContainer', 'path': '/usr/bin/nvidia-cdi-hook', 'args': ['nvidia-cdi-hook', 'create-symlinks']}]}}
        self.spec = self.base / 'cdi.json'
        self.spec.write_text(json.dumps({'cdiVersion': '0.5.0', 'kind': 'nvidia.com/gpu', 'devices': [self.card]}))
        self.config = {'machine': 'test', 'personalOci': {'cdiSpec': str(self.spec)}}
        self.environ = {'GPUQ_MIG_PARENT_UUID': CARD, 'GPUQ_MIG_GI': '1', 'GPUQ_MIG_CI': '0'}
        nodes = ['/dev/nvidia3', '/dev/nvidia-caps/nvidia-cap30', '/dev/nvidia-caps/nvidia-cap31']
        self.modules = patch.object(oci, 'module', lambda name: SimpleNamespace(slice_paths=lambda *args: nodes))
        self.modules.start()
        self.addCleanup(self.modules.stop)

    def test_this_task_gets_its_own_entry_copied_from_its_card(self):
        (entry,) = oci.slice_cdi(self.config, [SLICE], self.environ)
        self.assertEqual(entry['name'], SLICE)
        self.assertEqual([node['path'] for node in entry['containerEdits']['deviceNodes']],
                         ['/dev/nvidia3', '/dev/dri/card4', '/dev/nvidia-caps/nvidia-cap30', '/dev/nvidia-caps/nvidia-cap31'])
        self.assertEqual(entry['containerEdits']['hooks'], self.card['containerEdits']['hooks'])
        self.assertEqual(json.loads(self.spec.read_text())['devices'], [self.card])
        self.assertEqual(oci.slice_cdi(self.config, [CARD], self.environ), [])
        with self.assertRaisesRegex(ValueError, 'CDI尚未配置'):
            oci.slice_cdi(self.config, [SLICE], {**self.environ, 'GPUQ_MIG_PARENT_UUID': 'GPU-other'})

    def test_the_container_sees_the_slice_by_its_uuid(self):
        engine = oci.PersonalOCI.__new__(oci.PersonalOCI)
        engine.owner, engine._mount_sources, engine.config = 'alice', {}, self.config
        with patch.dict(os.environ, self.environ):
            args = engine.arguments({'project': 'demo', 'argv': ['python']}, {'environmentMode': 'oci'}, False, [SLICE], [])
        self.assertEqual([args[i + 1] for i, a in enumerate(args[:-1]) if a == '--device'], ['nvidia.com/gpu=' + SLICE])
        self.assertIn('--env=CUDA_VISIBLE_DEVICES=' + SLICE, args)
        self.assertNotIn('--unsetenv=CUDA_VISIBLE_DEVICES', args)
        self.assertEqual(engine.cdi_devices[0]['name'], SLICE)
        whole = engine.arguments({'project': 'demo', 'argv': ['python']}, {'environmentMode': 'oci'}, False, [CARD], [])
        self.assertIn('--unsetenv=CUDA_VISIBLE_DEVICES', whole)

    def test_the_private_spec_carries_the_slice_entry(self):
        (entry,) = oci.slice_cdi(self.config, [SLICE], self.environ)
        request = {'cdiSpec': str(self.spec), 'workspaceLock': str(self.base / 'use.lock'), 'cdiDevices': [entry]}
        folder = self.base / 'tmp'
        folder.mkdir()
        with rootfs.cdi_hooks(request, ['/usr/bin/podman', '--cdi-spec-dir=' + str(self.base)], folder) as command:
            directory = Path(next(a.split('=', 1)[1] for a in command if a.startswith('--cdi-spec-dir=')))
            prepared = json.loads((directory / 'nvidia.json').read_text())
        self.assertEqual([device['name'] for device in prepared['devices']], [CARD, SLICE])
        self.assertEqual(prepared['devices'][1]['containerEdits']['hooks'][0]['path'], sys.executable)


class Monitoring(unittest.TestCase):
    def test_a_process_reported_on_a_slice_shows_on_its_card(self):
        listing = f'GPU 3: NVIDIA RTX 6000D (UUID: {CARD})\n  MIG 1g.42gb     Device  0: (UUID: {SLICE})\n'

        def command(argv, timeout):
            if argv[1].startswith('--query-gpu=index,'):
                return f'3, {CARD}, NVIDIA RTX 6000D, 85651, 900, [N/A], Enabled\n'
            if argv[1:] == ['-L']:
                return listing
            if argv[1].startswith('--query-compute-apps'):
                return f'{SLICE}, 4242, python, 900\n'
            return ''
        with patch.object(probe, 'command', side_effect=command), patch.object(probe, 'process_metadata', return_value={}):
            (gpu,) = probe.probe_gpus()['gpus']
        self.assertEqual((gpu['processesAvailable'], [p['pid'] for p in gpu['processes']], gpu['mig']['instances']), (True, [4242], 1))

    def test_slices_pass_through_as_plain_numbers(self):
        rows = [{'card': 3, 'uuid': SLICE, 'gi': 1, 'memory_total_mb': 42375, 'memory_used_mb': 10, 'job_id': 'J1', 'state': 'busy'},
                {'card': 99, 'state': 'free'}, {'card': 3, 'memory_total_mb': None, 'state': 'weird', 'job_id': 7}, 'x']
        self.assertEqual(probe.mig_slices(rows), [
            {'card': 3, 'memoryTotalMiB': 42375, 'memoryUsedMiB': 10, 'jobId': 'J1', 'state': 'busy'},
            {'card': 3, 'memoryTotalMiB': None, 'memoryUsedMiB': None, 'jobId': None, 'state': 'other'}])
        self.assertEqual(probe.mig_slices(None), [])

    def test_split_cards_pass_through_with_their_problem_in_plain_words(self):
        rows = [{'index': 3, 'mode': 'error', 'state': 'whole', 'problem': '切分出错，需要管理员看一下：没有权限'},
                {'index': 2, 'mode': 'auto', 'state': 'split'}, {'index': 99, 'mode': 'auto'}, {'index': 1, 'mode': 'odd', 'state': 'odd'}, 'x']
        self.assertEqual(probe.mig_cards(rows), [
            {'card': 3, 'mode': 'error', 'state': 'whole', 'problem': '切分出错，需要管理员看一下：没有权限'},
            {'card': 2, 'mode': 'auto', 'state': 'split', 'problem': None},
            {'card': 1, 'mode': 'off', 'state': None, 'problem': None}])
        self.assertEqual(probe.mig_cards(None), [])


class GraySimulation(unittest.TestCase):
    """The gray stack's fake nvidia-smi shows slices the scheduler can read."""

    def run_fake(self, *args):
        gpus = [{'index': 0, 'uuid': 'GPU-sim-0', 'name': 'Sim', 'pci': '0000:01:00.0', 'minor': 0},
                {'index': 1, 'uuid': 'GPU-sim-1', 'name': 'Sim', 'pci': '0000:02:00.0', 'minor': 1,
                 'mig': [{'uuid': 'MIG-sim-a', 'gi': 1, 'ci': 0, 'memory': 4096}, {'uuid': 'MIG-sim-b', 'gi': 2, 'ci': 0, 'memory': 4096}]}]
        real_open = open

        def fake_open(path, *rest, **kwargs):
            return io.StringIO(json.dumps(gpus)) if path == '/etc/gray-sim/gpus.json' else real_open(path, *rest, **kwargs)
        output = io.StringIO()
        with patch('builtins.open', fake_open), patch('os.path.exists', return_value=True), \
                patch.object(sys, 'argv', ['nvidia-smi', *args]), redirect_stdout(output):
            try:
                runpy.run_path(str(ROOT / 'deploy/gray-local/fake-nvidia-smi.py'), run_name='__main__')
            except SystemExit as exit:
                self.assertEqual(exit.code, 0)
        return output.getvalue()

    def test_listing_and_query_match_the_scheduler_parsers(self):
        self.assertEqual(mig.parse_list(self.run_fake('-L'))['GPU-sim-1'],
                         [(0, '1g.42gb', 'MIG-sim-a', None, None), (1, '1g.42gb', 'MIG-sim-b', None, None)])
        self.assertEqual(mig.parse_query(self.run_fake('-q', '-x', '-i', '1'))['GPU-sim-1']['devices'],
                         {0: (1, 0, 4096, 0), 1: (2, 0, 4096, 0)})
        rows = self.run_fake('--query-gpu=index,uuid,utilization.gpu,mig.mode.current', '--format=csv,noheader,nounits')
        self.assertEqual(rows.splitlines(), ['0, GPU-sim-0, 0, [N/A]', '1, GPU-sim-1, [N/A], Enabled'])


if __name__ == '__main__':
    unittest.main()
