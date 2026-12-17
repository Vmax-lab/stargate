"""Idle notices use actual terminal output only, with a synthetic PTY and clock."""
from dataclasses import replace
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import stat
import unittest
from unittest.mock import patch

spec = spec_from_file_location('terminal_fixture', Path(__file__).with_name('gpuq-idle-release.test.py'))
R = module_from_spec(spec)
spec.loader.exec_module(R)
from gpuq import gpu_idle, kept_terminals as terminals


class TerminalIdle(unittest.TestCase):
    def setUp(self):
        self.r = r = R.Release()
        self.addCleanup(r.doCleanups)
        r.setUp()
        def fake(name, **kwargs):
            mock = patch.object(terminals, name, **kwargs)
            self.addCleanup(mock.stop)
            return mock.start()
        self.pids = fake('_terminal_pids', return_value=[41, 42])
        self.os = fake('os')
        self.os.readlink.return_value = '/dev/pts/3'
        self.os.fstat.return_value.st_mode = stat.S_IFCHR
        self.os.fstat.return_value.st_rdev = 3
        self.stop = fake('stop')

    def start(self, *, borrowed=False, enabled=True):
        r = self.r
        r.switch(enabled)
        r.c._observe_only = False
        pair = r.running(owner='guest:other', priority=0, yield_policy='now') if borrowed else r.running()
        if borrowed:
            r.store.set_setting(terminals.KEEPS + pair[0]['id'], True)
        self.aid = r.unit(pair)
        r.whole(R.F.procs())
        r.tick()
        r.tick()
        self.seed(1499)

    def seed(self, seconds):
        windows = self.r.c.gpu_idle.windows
        windows[self.aid] = replace(windows[self.aid], seconds=seconds)

    def messages(self):
        return [call.args[1].decode().strip() for call in self.os.write.call_args_list]

    def test_one_line_for_two_processes_and_no_duplicate_after_restart(self):
        self.start()
        r = self.r
        self.assertEqual(self.messages(), [])
        self.assertEqual(r.tick()[self.aid].seconds, 1500)
        self.assertTrue(r.store.get_setting(gpu_idle.SETTING)['windows'][self.aid]['warned'])
        r.tick()
        r.reboot_daemon(True)
        r.tick()
        r.tick()
        r.tick(5)
        self.assertEqual(self.messages(), ['[STARGATE] 这个终端 25 分钟没用显卡，再过 5 分钟会释放显卡，终端保留'])
        self.seed(1799)
        r.tick()
        self.assertEqual(self.messages()[-1], '[STARGATE] ' + terminals.IDLE_RELEASE)
        self.assertEqual(r.store.get_attempt(self.aid)['state'], 'RUNNING')
        self.assertFalse(r.store.list_leases())
        self.stop.assert_not_called()

    def test_new_usage_or_unknown_ends_the_warned_window(self):
        self.start()
        r = self.r
        r.tick()
        r.groups[41] = next(iter(r.units.values())).control_group
        r.whole(R.F.procs(41))
        self.assertFalse(r.tick()[self.aid].warned)
        r.whole(R.F.procs())
        r.tick()
        self.seed(1499)
        r.tick()
        r.whole('<missing/>')
        self.assertNotIn(self.aid, r.tick())
        r.whole(R.F.procs())
        self.assertFalse(r.tick()[self.aid].warned)
        self.seed(1499)
        r.tick()
        self.assertEqual(self.messages(), ['[STARGATE] ' + terminals.IDLE_WARNING] * 3)

    def test_wait_or_failed_write_cannot_publish_a_warning(self):
        self.start()
        r = self.r
        with patch.object(r.c.gpu_idle.whole, 'poll', return_value={}):
            r.tick()
        self.pids.assert_not_called()
        with patch.object(r.store, 'set_setting', side_effect=OSError('synthetic')), \
                self.assertLogs(gpu_idle.LOGGER, level='ERROR'):
            r.tick()
        self.pids.assert_not_called()
        self.assertEqual(r.tick()[self.aid].seconds, 0)

    def test_disabled_never_looks_for_a_terminal(self):
        self.start(enabled=False)
        self.r.tick()
        self.seed(1799)
        self.r.tick()
        self.pids.assert_not_called()
        self.assertTrue(self.r.store.list_leases())

    def test_batch_job_without_a_pty_gets_no_terminal_messages(self):
        self.os.readlink.return_value = 'pipe:[99]'
        self.start()
        self.r.tick()
        self.seed(1799)
        self.r.tick()
        self.os.open.assert_not_called()
        self.assertFalse(self.messages())
        self.assertEqual(len(self.r.events(self.aid)), 1)

    def test_idle_borrower_never_reattaches(self):
        self.start(borrowed=True)
        r = self.r
        r.tick()
        self.seed(1799)
        r.tick()
        r.tick()
        r.tick()
        self.assertEqual(self.messages(), ['[STARGATE] ' + text for text in
                                           (terminals.IDLE_WARNING, terminals.IDLE_RELEASE)])
        self.assertFalse(terminals.returned(r.store))
        self.assertFalse(r.store.list_leases())
        self.stop.assert_not_called()

    def test_temporary_recall_wins_then_reattachment_starts_over(self):
        self.start(borrowed=True)
        r = self.r
        requester = r.submit(placement='pinned', requested_gpu_uuids=['GPU-0'])
        r.tick()
        self.assertIn(self.aid, terminals.returned(r.store))
        self.assertEqual(self.messages(), [terminals.RETURNED_NOTE.strip()])
        r.c._api_cancel({'job_id': requester['id']})
        for _ in range(r.config.idle_confirmations):
            r.tick()
        self.assertFalse(terminals.returned(r.store))
        self.assertEqual(self.messages()[-1], terminals.BACK_NOTE.strip())
        self.assertLess(r.tick()[self.aid].seconds, 5)
        self.assertFalse(r.events(self.aid))


if __name__ == '__main__':
    unittest.main()
