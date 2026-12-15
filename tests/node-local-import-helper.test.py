"""Unit tests for node/local-import-helper.py (no root required)."""
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('local_import_helper', ROOT / 'node/local-import-helper.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

ACCOUNT_UID = 2001
ACCOUNT_GID = 2001
CONSOLE_UID = 1000
OTHER_UID = 9999


def stat_with(info, *, uid=None, dev=None, mode=None):
    return os.stat_result([
        info.st_mode if mode is None else mode,
        info.st_ino,
        info.st_dev if dev is None else dev,
        info.st_nlink,
        info.st_uid if uid is None else uid,
        info.st_gid,
        info.st_size,
        info.st_atime,
        info.st_mtime,
        info.st_ctime,
    ])


class FakeOwnershipFS:
    """In-memory UID/dev overlay on real temp files to test adopt without root."""

    def __init__(self, config_path, inbox_path):
        self.config_key = self._key(config_path)
        self.inbox_key = self._key(inbox_path)
        self.owners = {self.config_key: 0, self.inbox_key: ACCOUNT_UID}
        self.devs = {}
        self.config_mode = stat.S_IFREG | 0o644
        self.chown_calls = []
        self.fchown_calls = []

    @staticmethod
    def _key(path):
        st = os.lstat(path)
        return (st.st_dev, st.st_ino)

    def set_owner(self, path, uid):
        self.owners[self._key(path)] = uid

    def set_dev(self, path, dev):
        self.devs[self._key(path)] = dev

    def _transform(self, info):
        key = (info.st_dev, info.st_ino)
        mode = self.config_mode if key == self.config_key else None
        uid = self.owners.get(key, CONSOLE_UID)
        dev = self.devs.get(key, info.st_dev)
        return stat_with(info, uid=uid, dev=dev, mode=mode)

    def fstat(self, fd):
        return self._transform(os.fstat(fd))

    def stat(self, path, *, dir_fd=None, follow_symlinks=True):
        return self._transform(os.stat(path, dir_fd=dir_fd, follow_symlinks=follow_symlinks))

    def fchown(self, fd, uid, gid):
        assert isinstance(fd, int) and fd >= 0, 'fchown must operate on an open fd'
        st = os.fstat(fd)
        key = (st.st_dev, st.st_ino)
        self.fchown_calls.append((fd, uid, gid, key))
        self.owners[key] = uid

    def chown(self, path, uid, gid, *, dir_fd=None, follow_symlinks=True):
        assert follow_symlinks is False, 'chown must always pass follow_symlinks=False'
        assert dir_fd is not None, 'chown must always operate relative to dir_fd'
        st = os.stat(path, dir_fd=dir_fd, follow_symlinks=False)
        assert stat.S_ISLNK(st.st_mode), 'path-based lchown is only allowed for symlinks'
        key = (st.st_dev, st.st_ino)
        self.chown_calls.append((path, uid, gid, key))
        self.owners[key] = uid


class LocalImportHelperTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.inbox = self.base / '数据集入口'
        self.inbox.mkdir(mode=0o700)
        self.config_path = self.base / 'local-import.json'
        self.inbox_dev = os.stat(self.inbox).st_dev
        self.cfg_data = {
            'inboxPath': str(self.inbox),
            'inboxDevice': self.inbox_dev,
            'inboxAvailable': True,
            'inboxUnavailableReason': None,
            'consoleUser': 'amax',
            'consoleUid': CONSOLE_UID,
            'account': 'stargate',
            'accountUid': ACCOUNT_UID,
            'accountGid': ACCOUNT_GID,
        }
        self.config_path.write_text(json.dumps(self.cfg_data))
        self.fs = FakeOwnershipFS(self.config_path, self.inbox)

    def run_helper(self, argv, **extra):
        defaults = dict(
            config_path=self.config_path,
            chown_fn=self.fs.chown,
            fchown_fn=self.fs.fchown,
            stat_fn=self.fs.stat,
            fstat_fn=self.fs.fstat,
        )
        defaults.update(extra)
        return helper.run(argv, **defaults)

    def test_folder_name_validation_and_unknown_arguments_are_refused(self):
        bad_names = ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'bad\nname', 'bad\x00name', 'x' * 256, '中' * 86]
        for bad in bad_names:
            with self.subTest(bad=bad), self.assertRaises(helper.Refused):
                self.run_helper(['adopt', bad])
        bad_argvs = [
            [],
            ['adopt'],
            ['adopt', 'one', 'two'],
            ['usb-access', 'extra'],
            ['status'],
            ['chown', 'one'],
            ['--config', str(self.config_path), 'adopt', 'one'],
        ]
        for argv in bad_argvs:
            with self.subTest(argv=argv), self.assertRaises(helper.Refused):
                self.run_helper(argv)
        self.assertEqual(self.fs.chown_calls, [])
        self.assertEqual(self.fs.fchown_calls, [])

    def test_config_must_be_root_owned_regular_file_not_writable_by_others(self):
        self.fs.owners[self.fs.config_key] = CONSOLE_UID
        with self.assertRaisesRegex(helper.Refused, '权限不对'):
            self.run_helper(['adopt', 'demo'])

        self.fs.owners[self.fs.config_key] = 0
        self.fs.config_mode = stat.S_IFREG | 0o664
        with self.assertRaisesRegex(helper.Refused, '权限不对'):
            self.run_helper(['adopt', 'demo'])

        link_cfg = self.base / 'link-config.json'
        link_cfg.symlink_to(self.config_path)
        with self.assertRaisesRegex(helper.Refused, '读不到'):
            helper.run(['adopt', 'demo'], config_path=link_cfg, fstat_fn=self.fs.fstat)

    def test_adopt_refuses_top_level_symlink_or_non_directory_and_wrong_inbox_owner_or_device(self):
        outside = self.base / 'outside'
        outside.mkdir()
        (outside / 'secret.txt').write_text('keep')
        (self.inbox / 'link_dir').symlink_to(outside, target_is_directory=True)
        (self.inbox / 'plain_file').write_text('not a dir')

        with self.assertRaisesRegex(helper.Refused, '软链接|真实目录'):
            self.run_helper(['adopt', 'link_dir'])
        with self.assertRaisesRegex(helper.Refused, '真实目录'):
            self.run_helper(['adopt', 'plain_file'])
        self.assertEqual(self.fs.chown_calls, [])
        self.assertEqual(self.fs.fchown_calls, [])

        # Inbox with wrong owner uid is refused.
        (self.inbox / 'valid').mkdir()
        self.fs.set_owner(self.inbox, OTHER_UID)
        with self.assertRaisesRegex(helper.Refused, '属主'):
            self.run_helper(['adopt', 'valid'])

        # Inbox on wrong device is refused.
        self.fs.set_owner(self.inbox, ACCOUNT_UID)
        self.fs.set_dev(self.inbox, self.inbox_dev + 99)
        with self.assertRaisesRegex(helper.Refused, '设备'):
            self.run_helper(['adopt', 'valid'])
        self.assertEqual(self.fs.chown_calls, [])
        self.assertEqual(self.fs.fchown_calls, [])

    def test_adopt_chowns_only_console_entries_preserves_modes_ignores_symlink_targets_and_cross_device(self):
        outside = self.base / 'outside_target'
        outside.mkdir()
        outside_file = outside / 'untouched.txt'
        outside_file.write_text('outside')
        self.fs.set_owner(outside, CONSOLE_UID)
        self.fs.set_owner(outside_file, CONSOLE_UID)

        folder = self.inbox / 'dataset_a'
        sub = folder / 'sub'
        sub.mkdir(parents=True)
        f_console = sub / 'console.bin'
        f_console.write_bytes(b'abc')
        os.chmod(f_console, 0o640)
        f_owned = sub / 'already_stargate.bin'
        f_owned.write_bytes(b'def')
        link_inside = sub / 'sym_to_outside'
        link_inside.symlink_to(outside)
        cross_dir = folder / 'submount'
        cross_dir.mkdir()
        cross_file = cross_dir / 'nested.bin'
        cross_file.write_bytes(b'xyz')

        self.fs.set_owner(folder, CONSOLE_UID)
        self.fs.set_owner(sub, CONSOLE_UID)
        self.fs.set_owner(f_console, CONSOLE_UID)
        self.fs.set_owner(f_owned, ACCOUNT_UID)
        self.fs.set_owner(link_inside, CONSOLE_UID)
        self.fs.set_owner(cross_dir, CONSOLE_UID)
        self.fs.set_owner(cross_file, CONSOLE_UID)
        self.fs.set_dev(cross_dir, self.inbox_dev + 7)
        self.fs.set_dev(cross_file, self.inbox_dev + 7)

        summary, code = self.run_helper(['adopt', 'dataset_a'])
        self.assertEqual(code, 0)
        self.assertTrue(summary['ok'])
        # Adopted: folder, sub, f_console (via fchown), link_inside (via lchown) = 4 items.
        self.assertEqual(summary['adopted'], 4)
        self.assertEqual(summary['alreadyOwned'], 1)
        self.assertEqual(summary['otherOwnerCount'], 0)
        self.assertEqual(summary['otherOwnerPaths'], [])
        self.assertEqual(summary['hardlinkedCount'], 0)
        self.assertEqual(summary['hardlinkedPaths'], [])
        self.assertEqual(summary['skippedCrossDevice'], 1)
        self.assertEqual(summary['skippedSpecial'], 0)
        # Directories & regular file used fchown on open fds; only symlink used path lchown.
        self.assertEqual(len(self.fs.fchown_calls), 3)
        self.assertEqual(len(self.fs.chown_calls), 1)
        self.assertEqual(self.fs.chown_calls[0][0], 'sym_to_outside')

        # Target of symlink and cross-device entries were NEVER touched.
        self.assertEqual(self.fs.owners[self.fs._key(outside)], CONSOLE_UID)
        self.assertEqual(self.fs.owners[self.fs._key(outside_file)], CONSOLE_UID)
        self.assertEqual(self.fs.owners[self.fs._key(cross_dir)], CONSOLE_UID)
        self.assertEqual(self.fs.owners[self.fs._key(cross_file)], CONSOLE_UID)
        # Symlink itself WAS adopted without following.
        self.assertEqual(self.fs.owners[self.fs._key(link_inside)], ACCOUNT_UID)
        # Mode bits untouched, files not moved or deleted.
        self.assertEqual(stat.S_IMODE(os.lstat(f_console).st_mode), 0o640)
        self.assertEqual(f_console.read_bytes(), b'abc')

        # Second run is completely idempotent and issues zero chown/fchown calls.
        self.fs.chown_calls.clear()
        self.fs.fchown_calls.clear()
        again, code2 = self.run_helper(['adopt', 'dataset_a'])
        self.assertEqual(code2, 0)
        self.assertEqual(again['adopted'], 0)
        self.assertEqual(again['alreadyOwned'], 5)
        self.assertEqual(self.fs.chown_calls, [])
        self.assertEqual(self.fs.fchown_calls, [])

    def test_adopt_uses_fchown_on_open_fd_and_never_chowns_swapped_inode(self):
        outside = self.base / 'outside_secret'
        outside.write_text('secret')
        self.fs.set_owner(outside, CONSOLE_UID)

        folder = self.inbox / 'race_ds'
        folder.mkdir()
        self.fs.set_owner(folder, ACCOUNT_UID)

        # Case 1: entry swapped from console-owned file to root-owned file between stat and open.
        swap_to_root = folder / 'swap_root.bin'
        swap_to_root.write_bytes(b'orig-console')
        self.fs.set_owner(swap_to_root, CONSOLE_UID)
        root_replacement = self.base / 'root_replacement.bin'
        root_replacement.write_bytes(b'owned-by-root')
        root_key = self.fs._key(root_replacement)
        self.fs.owners[root_key] = 0

        # Case 2: entry swapped from regular file to symlink between stat and open.
        swap_to_link = folder / 'swap_link.bin'
        swap_to_link.write_bytes(b'orig-regular')
        self.fs.set_owner(swap_to_link, CONSOLE_UID)

        # Case 3: entry swapped to a brand-new imposter inode AFTER open, before fchown.
        swap_after_open = folder / 'swap_after_open.bin'
        swap_after_open.write_bytes(b'original-opened')
        orig_opened_key = self.fs._key(swap_after_open)
        self.fs.set_owner(swap_after_open, CONSOLE_UID)
        imposter = self.base / 'imposter.bin'
        imposter.write_bytes(b'imposter-root')
        imposter_key = self.fs._key(imposter)
        self.fs.owners[imposter_key] = 0

        # Case 4: subdirectory renamed and replaced AFTER open, before fchown.
        raced_dir = folder / 'raced_dir'
        raced_dir.mkdir()
        raced_dir_key = self.fs._key(raced_dir)
        self.fs.set_owner(raced_dir, CONSOLE_UID)
        imposter_dir = self.base / 'imposter_dir'
        imposter_dir.mkdir()
        imposter_dir_key = self.fs._key(imposter_dir)
        self.fs.owners[imposter_dir_key] = 0

        def racing_open(path, flags, *args, **kwargs):
            if path == 'swap_root.bin':
                os.replace(root_replacement, swap_to_root)
            elif path == 'swap_link.bin':
                swap_to_link.unlink()
                swap_to_link.symlink_to(outside)
            fd = os.open(path, flags, *args, **kwargs)
            if path == 'swap_after_open.bin':
                os.replace(imposter, swap_after_open)
            elif path == 'raced_dir':
                os.rename(raced_dir, self.base / 'raced_dir_moved')
                os.rename(imposter_dir, raced_dir)
            return fd

        summary, code = self.run_helper(['adopt', 'race_ds'], open_fn=racing_open)
        # swap_root.bin was seen as root-owned after open -> refused and counted in otherOwnerCount.
        self.assertEqual(code, 1)
        self.assertFalse(summary['ok'])
        self.assertEqual(summary['otherOwnerCount'], 1)
        self.assertEqual(summary['otherOwnerPaths'], ['race_ds/swap_root.bin'])
        # None of the swapped-in / symlink-target inodes were ever chowned!
        self.assertEqual(self.fs.owners[root_key], 0)
        self.assertEqual(self.fs.owners[self.fs._key(outside)], CONSOLE_UID)
        self.assertEqual(self.fs.owners[imposter_key], 0)
        self.assertEqual(self.fs.owners[imposter_dir_key], 0)
        # Only the originally opened fds were fchowned!
        fchowned_keys = {key for _, _, _, key in self.fs.fchown_calls}
        self.assertEqual(fchowned_keys, {orig_opened_key, raced_dir_key})

    def test_adopt_refuses_hardlinked_regular_files_and_skips_special_files(self):
        # Simulate a file owned by console user outside inbox, hardlinked into inbox (st_nlink == 2).
        outside_bashrc = self.base / 'console_bashrc'
        outside_bashrc.write_text('export SAFE=1\n')
        self.fs.set_owner(outside_bashrc, CONSOLE_UID)

        folder = self.inbox / 'hardlink_ds'
        folder.mkdir()
        self.fs.set_owner(folder, CONSOLE_UID)
        linked = folder / 'bashrc_link'
        os.link(outside_bashrc, linked)
        normal = folder / 'normal.bin'
        normal.write_bytes(b'ok')
        self.fs.set_owner(normal, CONSOLE_UID)
        pipe = folder / 'event.fifo'
        os.mkfifo(pipe)
        self.fs.set_owner(pipe, CONSOLE_UID)

        summary, code = self.run_helper(['adopt', 'hardlink_ds'])
        self.assertEqual(code, 1)
        self.assertFalse(summary['ok'])
        self.assertEqual(summary['hardlinkedCount'], 1)
        self.assertEqual(summary['hardlinkedPaths'], ['hardlink_ds/bashrc_link'])
        self.assertEqual(summary['skippedSpecial'], 1)
        self.assertIn('硬链接', summary['error'])
        # Neither the hardlinked file nor the FIFO was chowned!
        self.assertEqual(self.fs.owners[self.fs._key(outside_bashrc)], CONSOLE_UID)
        self.assertEqual(self.fs.owners[self.fs._key(pipe)], CONSOLE_UID)
        # Normal file and folder were adopted via fchown.
        self.assertEqual(self.fs.owners[self.fs._key(normal)], ACCOUNT_UID)
        self.assertEqual(self.fs.owners[self.fs._key(folder)], ACCOUNT_UID)

        # Removing the hardlink leaves only the FIFO + already-owned files -> succeeds and reports skippedSpecial!
        linked.unlink()
        self.fs.fchown_calls.clear()
        self.fs.chown_calls.clear()
        summary2, code2 = self.run_helper(['adopt', 'hardlink_ds'])
        self.assertEqual(code2, 0)
        self.assertTrue(summary2['ok'])
        self.assertEqual(summary2['hardlinkedCount'], 0)
        self.assertEqual(summary2['skippedSpecial'], 1)
        self.assertEqual(self.fs.fchown_calls, [])
        self.assertEqual(self.fs.chown_calls, [])

    def test_adopt_reports_other_owner_entries_capped_at_20_and_exits_nonzero(self):
        folder = self.inbox / 'mixed'
        folder.mkdir()
        self.fs.set_owner(folder, CONSOLE_UID)
        console_file = folder / 'ok.bin'
        console_file.write_bytes(b'ok')
        self.fs.set_owner(console_file, CONSOLE_UID)
        foreign_files = []
        for idx in range(25):
            path = folder / f'foreign_{idx:02d}.bin'
            path.write_bytes(b'x')
            self.fs.set_owner(path, OTHER_UID if idx % 2 else 0)
            foreign_files.append(path)

        summary, code = self.run_helper(['adopt', 'mixed'])
        self.assertEqual(code, 1)
        self.assertFalse(summary['ok'])
        self.assertEqual(summary['adopted'], 2)
        self.assertEqual(summary['otherOwnerCount'], 25)
        self.assertEqual(len(summary['otherOwnerPaths']), 20)
        self.assertEqual(summary['otherOwnerPaths'][0], 'mixed/foreign_00.bin')
        self.assertEqual(summary['otherOwnerPaths'][-1], 'mixed/foreign_19.bin')
        self.assertIn('不属于桌面用户 amax', summary['error'])
        # None of the foreign files were chowned!
        for idx, path in enumerate(foreign_files):
            self.assertEqual(self.fs.owners[self.fs._key(path)], OTHER_UID if idx % 2 else 0)

    def test_usb_access_only_touches_existing_root_owned_real_console_media_dirs(self):
        media = self.base / 'media'
        run_media = self.base / 'run_media'
        media.mkdir(mode=0o755)
        run_media.mkdir(mode=0o755)
        media_amax = media / 'amax'
        media_amax.mkdir(mode=0o750)
        media_other = media / 'other'
        media_other.mkdir(mode=0o750)
        run_amax_link = run_media / 'amax'
        run_amax_link.symlink_to(media_amax)

        fake_uids = {
            media: (0, stat.S_IFDIR | 0o755),
            run_media: (0, stat.S_IFDIR | 0o755),
            media_amax: (0, stat.S_IFDIR | 0o750),
            media_other: (0, stat.S_IFDIR | 0o750),
        }
        calls = []

        def fake_lstat(path):
            p = Path(path)
            st = os.lstat(p)
            if p in fake_uids:
                uid, mode = fake_uids[p]
                return stat_with(st, uid=uid, mode=mode)
            return st

        def fake_setfacl(argv):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 0, '', '')

        payload, code = self.run_helper(
            ['usb-access'],
            setfacl_fn=fake_setfacl,
            lstat_fn=fake_lstat,
            media_bases=(media, run_media),
        )
        self.assertEqual(code, 0)
        self.assertTrue(payload['ok'])
        # Only /media/amax was updated; /run/media/amax was a symlink and skipped; /media/other was untouched.
        self.assertEqual(calls, [['/usr/bin/setfacl', '-m', 'u:stargate:r-x', str(media_amax)]])
        self.assertEqual(payload['updated'], [str(media_amax)])
        self.assertIn(str(run_amax_link), payload['skipped'])

        # Non-root owned /media/amax must be skipped without calling setfacl.
        calls.clear()
        fake_uids[media_amax] = (CONSOLE_UID, stat.S_IFDIR | 0o750)
        payload2, code2 = self.run_helper(
            ['usb-access'],
            setfacl_fn=fake_setfacl,
            lstat_fn=fake_lstat,
            media_bases=(media, run_media),
        )
        self.assertEqual(code2, 0)
        self.assertEqual(calls, [])
        self.assertEqual(payload2['updated'], [])

        # Missing /media/amax and /run/media/amax succeeds cleanly with zero setfacl calls.
        empty_media = self.base / 'empty_media'
        empty_media.mkdir(mode=0o755)
        fake_uids[empty_media] = (0, stat.S_IFDIR | 0o755)
        payload3, code3 = self.run_helper(
            ['usb-access'],
            setfacl_fn=fake_setfacl,
            lstat_fn=fake_lstat,
            media_bases=(empty_media, self.base / 'does_not_exist'),
        )
        self.assertEqual(code3, 0)
        self.assertEqual(payload3['updated'], [])
        self.assertEqual(calls, [])

    def test_main_outputs_single_json_line_on_refusal(self):
        output = io.StringIO()
        with patch.object(sys, 'argv', ['stargate-local-import', 'unknown-op']), \
                patch('sys.stdout', output), self.assertRaises(SystemExit) as stopped:
            helper.main()
        self.assertEqual(stopped.exception.code, 1)
        lines = output.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        parsed = json.loads(lines[0])
        self.assertFalse(parsed['ok'])
        self.assertIn('不认识的操作', parsed['error'])


if __name__ == '__main__':
    unittest.main()
