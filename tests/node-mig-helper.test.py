"""The root MIG helper and how the scheduler and `gpu mig` call it. No GPU and
no root: nvidia-smi is simulated with NVIDIA's documented output."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'gpuq'))
from gpuq import cli, mig, mig_auto  # noqa: E402

spec = importlib.util.spec_from_file_location('mig_helper', ROOT / 'node/mig-helper.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
CARD = 'GPU-00000000-0000-4000-8000-000000000003'
OTHER = 'GPU-00000000-0000-4000-8000-000000000001'


class Smi:
    """nvidia-smi on a 6000D whose card 3 is in MIG mode."""

    def __init__(self):
        self.calls, self.gis, self.ci_fails, self.busy = [], set(), False, False

    def __call__(self, argv, **kwargs):
        self.calls.append(argv)
        assert kwargs['timeout'] == 30 and kwargs['env']['PATH'] == '/usr/bin:/bin' and 'shell' not in kwargs
        args = argv[1:]
        out, code = '', 0
        if args == ['--query-gpu=index,uuid', '--format=csv,noheader']:
            out = f'0, GPU-00000000-0000-4000-8000-000000000000\n3, {CARD}\n'
        elif args[0].startswith('--query-gpu=mig.mode'):
            out = 'Enabled, Enabled\n'
        elif args[:3] == ['-i', '3', '-mig']:
            if self.busy:
                out, code = 'Unable to disable MIG Mode for GPU 00000000:89:00.0: In use by another client\n', 1
        elif args[:4] == ['mig', '-i', '3', '-cgi']:
            gi = min({1, 2} - self.gis)
            self.gis.add(gi)
            out = f'Successfully created GPU instance ID  {gi} on GPU  3 using profile MIG 1g.42gb (ID  9)\n'
            if self.ci_fails:
                code = 2
                out += 'Failed to create compute instances: Insufficient Resources\n'
            else:
                out += f'Successfully created compute instance ID  0 on GPU  3 GPU instance ID  {gi} using profile MIG 1g.42gb (ID  0)\n'
        elif args[:3] == ['mig', '-i', '3'] and args[-1] == '-dci':
            out = 'Successfully destroyed compute instance\n' if int(args[4]) in self.gis else 'Not Found\n'
        elif args[:3] == ['mig', '-i', '3'] and args[-1] == '-dgi':
            gi = int(args[4])
            if gi in self.gis:
                self.gis.discard(gi)
                out = f'Successfully destroyed GPU instance ID  {gi} from GPU  3\n'
            else:
                out, code = 'Failed to destroy GPU instance ID: Not Found\n', 6
        elif args == ['mig', '-i', '3', '-lgi']:
            if not self.gis:
                out, code = 'No GPU instances found: Not Found\n', 6
            else:
                out = ''.join(f'|   3  MIG 1g.42gb          9        {gi}          {0 if gi == 1 else 6}:6     |\n' for gi in sorted(self.gis))
        else:
            raise AssertionError(argv)
        return subprocess.CompletedProcess(argv, code, out, '')


class Helper(unittest.TestCase):
    def setUp(self):
        self.smi = Smi()
        for mock in (patch.object(helper, 'managed', return_value=[CARD]),
                     patch.object(helper.subprocess, 'run', side_effect=self.smi),
                     patch.object(helper, 'access_nodes')):
            mock.start()
            self.addCleanup(mock.stop)

    def test_create_and_destroy_one_half_card_with_fixed_argv(self):
        self.assertEqual(helper.run(['create', CARD, '9']), {'gi': 1, 'ci': 0})
        self.assertIn(['/usr/bin/nvidia-smi', 'mig', '-i', '3', '-cgi', '9', '-C'], self.smi.calls)
        helper.access_nodes.assert_called_once_with(CARD, '1', '0')
        self.assertEqual(helper.run(['destroy', CARD, '1']), {'destroyed': 1})
        # Already gone counts as done.
        self.assertEqual(helper.run(['destroy', CARD, '1']), {'destroyed': 1})
        self.assertEqual(helper.run(['enable', CARD]), {'current': 'Enabled', 'pending': 'Enabled'})

    def test_status_lists_each_cards_gpu_instances(self):
        self.assertEqual(helper.run(['status'])['cards'][0]['gis'], [])
        helper.run(['create', CARD, '9'])
        self.assertEqual(helper.run(['status'])['cards'][0]['gis'], [1])

    def test_a_create_cut_short_leaves_no_instance_behind(self):
        self.smi.ci_fails = True
        with self.assertRaisesRegex(helper.Refused, '没有空位'):
            helper.run(['create', CARD, '9'])
        self.assertEqual(self.smi.gis, set())

    def test_only_listed_cards_numbers_and_known_operations(self):
        for argv, reason in ((['enable', OTHER], '不归平台切分'), (['create', CARD, '9;id'], '只能是数字'),
                             (['create', CARD, '100'], '只能是数字'), (['reset', CARD], '不认识'),
                             (['enable', CARD, '1'], '不认识'), ([], '用法')):
            with self.subTest(argv=argv), self.assertRaisesRegex(helper.Refused, reason):
                helper.run(argv)
        self.assertFalse(any('-cgi' in call or '-mig' in call for call in self.smi.calls))

    def test_refusals_are_plain_words_and_one_json_line(self):
        self.smi.busy = True
        output = io.StringIO()
        with patch.object(sys, 'argv', ['stargate-mig', 'disable', CARD]), patch('sys.stdout', output), \
                self.assertRaises(SystemExit) as stopped:
            helper.main()
        self.assertEqual(stopped.exception.code, 1)
        self.assertEqual(json.loads(output.getvalue()), {'error': '卡上还有程序在用，等它结束后再切换'})


class GraySimulation(unittest.TestCase):
    """The helper against the gray stack's fake nvidia-smi, which keeps state."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name) / 'gpus.json'
        self.state.write_text(json.dumps([{'index': 3, 'uuid': CARD, 'name': 'Sim', 'pci': '0000:89:00.0', 'minor': 3}]))
        for mock in (patch.object(helper, 'managed', return_value=[CARD]),
                     patch.object(helper.subprocess, 'run', side_effect=self.fake),
                     patch.object(helper, 'access_nodes')):
            mock.start()
            self.addCleanup(mock.stop)

    def fake(self, argv, **kwargs):
        real_open, output, code = open, io.StringIO(), 0

        def fake_open(path, *rest, **options):
            return real_open(self.state if path == '/etc/gray-sim/gpus.json' else path, *rest, **options)
        with patch('builtins.open', fake_open), patch('os.path.exists', return_value=True), \
                patch.object(sys, 'argv', argv), redirect_stdout(output):
            try:
                runpy.run_path(str(ROOT / 'deploy/gray-local/fake-nvidia-smi.py'), run_name='__main__')
            except SystemExit as stopped:
                code = stopped.code or 0
        return subprocess.CompletedProcess(argv, code, output.getvalue(), '')

    def test_split_a_card_in_two_and_back(self):
        self.assertEqual(helper.run(['enable', CARD]), {'current': 'Enabled', 'pending': 'Enabled'})
        self.assertEqual([helper.run(['create', CARD, '9']) for _ in range(2)], [{'gi': 1, 'ci': 0}, {'gi': 2, 'ci': 0}])
        with self.assertRaisesRegex(helper.Refused, '没有空位'):
            helper.run(['create', CARD, '9'])
        self.assertEqual(helper.instances('3'), {1, 2})
        listed = mig.parse_list(self.fake(['nvidia-smi', '-L']).stdout)[CARD]
        self.assertEqual([row[1] for row in listed], ['1g.42gb', '1g.42gb'])
        with self.assertRaisesRegex(helper.Refused, '还有程序在用'):
            helper.run(['disable', CARD])
        for gi in (1, 2, 2):
            self.assertEqual(helper.run(['destroy', CARD, str(gi)]), {'destroyed': gi})
        self.assertEqual(helper.instances('3'), set())
        self.assertEqual(helper.run(['disable', CARD])['current'], '[N/A]')
        self.assertNotIn('mig', json.loads(self.state.read_text())[0])


class CardList(unittest.TestCase):
    def test_the_list_must_be_root_owned_and_not_writable_by_others(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'mig-cards.json'
            path.write_text(json.dumps({'cards': [CARD]}))
            owner = {'uid': 0, 'mode': 0o644}

            def lstat(self):
                return SimpleNamespace(st_mode=stat.S_IFREG | owner['mode'], st_uid=owner['uid'])
            with patch.object(helper, 'CARDS', path), patch.object(Path, 'lstat', lstat):
                self.assertEqual(helper.managed(), [CARD])
                owner['uid'] = os.getuid() or 1000
                with self.assertRaisesRegex(helper.Refused, '权限不对'):
                    helper.managed()
                owner.update(uid=0, mode=0o666)
                with self.assertRaisesRegex(helper.Refused, '权限不对'):
                    helper.managed()
                owner['mode'] = 0o644
                path.write_text('{"cards": ["GPU-x;rm"]}')
                with self.assertRaisesRegex(helper.Refused, '格式不对'):
                    helper.managed()


class SchedulerSide(unittest.TestCase):
    def test_the_scheduler_runs_sudo_without_a_password_and_reads_one_json_line(self):
        coordinator = SimpleNamespace()
        with patch.object(mig_auto.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '{"gi": 2, "ci": 0}\n', '')) as run:
            self.assertEqual(mig_auto._helper(coordinator, 'create', CARD, '9'), {'gi': 2, 'ci': 0})
        self.assertEqual(run.call_args.args[0], ['/usr/bin/sudo', '-n', '/usr/local/sbin/stargate-mig', 'create', CARD, '9'])
        for result, words in ((subprocess.CompletedProcess([], 1, '', 'sudo: a password is required\n'), '没有权限或没有装好'),
                              (subprocess.CompletedProcess([], 1, '{"error": "这张卡不支持切分"}\n', ''), '这张卡不支持切分'),
                              (subprocess.TimeoutExpired('sudo', 40), '没有响应')):
            with self.subTest(words=words), patch.object(mig_auto.subprocess, 'run', side_effect=[result]):
                self.assertIn(words, mig_auto._helper(coordinator, 'enable', CARD)['error'])

    def test_gpu_mig_commands(self):
        args = cli.build_parser().parse_args(['mig', 'off', '3'])
        with patch.object(cli, 'get_client') as get, patch('sys.stdout', new=io.StringIO()):
            get.return_value.call.return_value = {'index': 3, 'mode': 'auto'}
            self.assertEqual(args.func(args), 0)
        self.assertEqual(get.return_value.call.call_args.args, ('mig', {'index': 3, 'mode': 'off'}))
        args = cli.build_parser().parse_args(['mig', 'status'])
        output = io.StringIO()
        with patch.object(cli, 'get_client') as get, patch('sys.stdout', new=output):
            get.return_value.call.return_value = {'daemon': {
                'mig_cards': [{'index': 3, 'mode': 'auto', 'state': 'split'}, {'index': 2, 'mode': 'error', 'state': 'whole', 'problem': '切分出错，需要管理员看一下：没有权限'}],
                'mig_slices': [{'card': 3, 'gi': 1, 'profile': '1g.42gb', 'memory_total_mb': 42375, 'state': 'busy', 'job_id': 'J1'}]}}
            args.func(args)
        self.assertEqual(output.getvalue().splitlines(), [
            'GPU 3: 按需切分（平台管理），现在已切分',
            '  切片 GI 1 · 1g.42gb · 42375 MiB · 在用 J1',
            'GPU 2: 切分出错，现在是整卡；切分出错，需要管理员看一下：没有权限'])
        with self.assertRaises(ValueError):
            args = cli.build_parser().parse_args(['mig', 'auto'])
            with patch.object(cli, 'get_client'):
                args.func(args)


if __name__ == '__main__':
    unittest.main()
