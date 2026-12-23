"""The platform CDI file follows the loaded NVIDIA driver after a reboot."""
import importlib.util, json, os, sys, tempfile, unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('cdi_refresh', Path(__file__).resolve().parents[1]/'node/cdi-refresh.py')
cdi = importlib.util.module_from_spec(spec); spec.loader.exec_module(cdi)


def card_spec(version, names):
    libraries = [f'/usr/lib/x86_64-linux-gnu/{name}.so.{version}' for name in ('libcuda', 'libnvidia-ml', 'libEGL_nvidia')]
    libraries.append('/usr/lib/x86_64-linux-gnu/libnvidia-egl-wayland.so.1.1.13')
    return {'cdiVersion': '0.5.0', 'kind': 'nvidia.com/gpu',
            'devices': [{'name': name, 'containerEdits': {'deviceNodes': [{'path': '/dev/nvidia0'}]}} for name in names],
            'containerEdits': {'mounts': [{'hostPath': path, 'containerPath': path, 'options': ['ro', 'bind']} for path in libraries]}}


class CdiRefresh(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); root = Path(self.temp.name)
        (root/'cdi').mkdir()
        self.path, self.version, self.calls = root/'cdi/gpuq-nvidia.json', root/'version', root/'calls'
        self.ctk = root/'nvidia-ctk'
        self.generated = card_spec('595.112.07', ['GPU-aaaa', 'GPU-bbbb', 'all'])
        (root/'generated.json').write_text(json.dumps(self.generated))
        self.ctk.write_text(f'''#!{sys.executable}
import sys
open({str(self.calls)!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')
output = next(a.split('=', 1)[1] for a in sys.argv if a.startswith('--output='))
open(output, 'w').write(open({str(root/'generated.json')!r}).read())
''')
        self.ctk.chmod(0o755)

    def tearDown(self):
        self.temp.cleanup()

    def run_refresh(self, loaded):
        self.version.write_text(loaded + '\n')
        return cdi.refresh(self.path, ctk=str(self.ctk), version_file=str(self.version))

    def test_a_driver_upgrade_regenerates_whole_cards_by_uuid_keeping_the_mode(self):
        self.path.write_text(json.dumps(card_spec('595.99.02', ['GPU-aaaa', '0', 'all'])))
        self.path.chmod(0o644)
        message = self.run_refresh('595.112.07')
        value = json.loads(self.path.read_text())
        self.assertEqual([d['name'] for d in value['devices']], ['GPU-aaaa', 'GPU-bbbb'])
        self.assertEqual(cdi.driver_versions(value), {'595.112.07'})
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o644)
        self.assertIn('595.99.02', message); self.assertIn('595.112.07', message)
        self.assertIn('--device-name-strategy=uuid', self.calls.read_text())
        self.assertEqual(sorted(p.name for p in self.path.parent.iterdir()), ['gpuq-nvidia.json'])

    def test_a_file_already_on_the_loaded_driver_is_left_alone(self):
        self.path.write_text(json.dumps(card_spec('595.112.07', ['GPU-aaaa'])))
        before = self.path.stat()
        self.assertIn('不用更新', self.run_refresh('595.112.07'))
        self.assertFalse(self.calls.exists())
        self.assertEqual((self.path.stat().st_ino, self.path.stat().st_mtime_ns), (before.st_ino, before.st_mtime_ns))

    def test_generation_problems_keep_the_old_file(self):
        old = json.dumps(card_spec('595.99.02', ['GPU-aaaa']))
        for case in ('ctk fails', 'wrong version', 'no cards'):
            with self.subTest(case):
                self.path.write_text(old)
                if case == 'ctk fails':
                    self.ctk.write_text('#!/bin/sh\nexit 1\n')
                elif case == 'wrong version':
                    self.generated = card_spec('595.99.02', ['GPU-aaaa'])
                else:
                    self.generated = card_spec('595.112.07', ['all'])
                if case != 'ctk fails':
                    self.setUp_generated()
                message = self.run_refresh('595.112.07')
                self.assertIn('原文件保留', message)
                self.assertEqual(self.path.read_text(), old)

    def setUp_generated(self):
        (Path(self.temp.name)/'generated.json').write_text(json.dumps(self.generated))
        self.ctk.write_text(f'''#!{sys.executable}
import sys
output = next(a.split('=', 1)[1] for a in sys.argv if a.startswith('--output='))
open(output, 'w').write(open({str(Path(self.temp.name)/'generated.json')!r}).read())
''')

    def test_main_never_fails_a_boot_or_install(self):
        self.version.write_text('595.112.07\n')
        missing = Path(self.temp.name)/'absent/gpuq-nvidia.json'
        self.assertEqual(cdi.main(['--spec', str(missing), '--nvidia-ctk', str(self.ctk),
                                   '--driver-version-file', str(self.version)]), 0)
        self.assertEqual(cdi.main(['--spec', str(self.path), '--nvidia-ctk', '/nonexistent/nvidia-ctk',
                                   '--driver-version-file', str(self.version)]), 0)


if __name__ == '__main__':
    unittest.main()
