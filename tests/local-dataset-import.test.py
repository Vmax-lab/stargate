"""Local dataset imports: inbox move/merge, USB copy/resume/cancel, quota, and boundaries."""
import errno
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


f = load('local_import_fixture', Path(__file__).with_name('node-friction.test.py'))
qtest = load('local_import_quota_fixture', Path(__file__).with_name('quota-ids.test.py'))
migrate_mod = load('local_import_quota_migrate', ROOT / 'deploy/node/quota-migrate.py')


class LocalDatasetImportTests(unittest.TestCase):
    upload = f.DirectoryContract.upload

    def setUp(self):
        f.DirectoryContract.setUp(self)
        self.inbox = Path(self.config['datasetsRoot']).parent / '数据集入口'
        self.inbox.mkdir(mode=0o700)
        self.usb_media = self.base / 'fake-media'
        self.usb_run = self.base / 'fake-run-media'
        self.usb_media.mkdir()
        self.usb_run.mkdir()
        self.usb_drive = self.usb_media / 'KINGSTON'
        self.usb_drive.mkdir()
        self.launches = []
        self.executor = SimpleNamespace(CONFIG=self.config, run=lambda *a, **k: self.launches.append(a))
        self.imports_mod = f.module('data-import')
        self.local_mod = f.module('local-import')
        self.jobs = self.imports_mod.DataImports(self.executor)
        self.console_config_path = self.base / 'no-local-import.json'
        for mod in (self.data, self.local_mod.module('local-data'), self.jobs.d):
            p = patch.object(mod, 'LOCAL_IMPORT_CONFIG', self.console_config_path)
            p.start()
            self.addCleanup(p.stop)
        self.patch_usb(mounts={self.usb_drive.resolve()})

    def patch_usb(self, *, mounts=None, usb_dev=999999):
        mounts = set() if mounts is None else set(mounts)
        orig_lstat = os.lstat
        orig_stat = os.stat
        orig_fstat = os.fstat

        def fake_dev(path, info):
            try:
                p = Path(path).resolve()
            except OSError:
                return info
            for m in mounts:
                if p == m or m in p.parents:
                    return os.stat_result([info.st_mode, info.st_ino, usb_dev, info.st_nlink,
                                           info.st_uid, info.st_gid, info.st_size,
                                           info.st_atime, info.st_mtime, info.st_ctime])
            return info

        def patched_lstat(path, *args, **kwargs):
            info = orig_lstat(path, *args, **kwargs)
            return info if isinstance(path, int) or kwargs.get('dir_fd') is not None else fake_dev(path, info)

        def patched_stat(path, *args, **kwargs):
            info = orig_stat(path, *args, **kwargs)
            return info if isinstance(path, int) or kwargs.get('dir_fd') is not None else fake_dev(path, info)

        self.usb_patches = [
            patch.object(self.local_mod, 'usb_mount_roots', return_value=[('media', self.usb_media), ('run', self.usb_run)]),
            patch.object(self.local_mod, 'mountinfo_points', return_value=mounts),
            patch.object(self.local_mod, 'is_valid_usb_mount', side_effect=lambda p, root_dev, ms: Path(p).exists() and not Path(p).is_symlink() and Path(p).is_dir() and Path(p).resolve() in ms),
        ]
        for p in self.usb_patches:
            p.start()
            self.addCleanup(p.stop)

    def key(self):
        return str(uuid.uuid4())

    def _module_loader(self):
        local_mod = self.local_mod
        original = self.imports_mod.module
        return patch.object(self.imports_mod, 'module', side_effect=lambda name: local_mod if name == 'local-import' else original(name))

    def test_inbox_sources_marks_recent_changes_without_blocking_and_skips_links(self):
        recent = self.inbox / 'copying_now'
        recent.mkdir()
        (recent / 'part.bin').write_bytes(b'12345')
        old = self.inbox / 'settled'
        old.mkdir()
        (old / 'done.bin').write_bytes(b'abcdef')
        past = time.time() - 300
        os.utime(old / 'done.bin', (past, past))
        os.utime(old, (past, past))
        (self.inbox / '.hidden').mkdir()
        (self.inbox / 'escape_link').symlink_to('/etc', target_is_directory=True)
        # Unmounted directory under /media/<user> is NOT in mountinfo and must be excluded.
        (self.usb_media / 'unmounted_leftover').mkdir()

        with self._module_loader():
            result = self.jobs.process('datasets.import.sources', {})
        self.assertTrue(result['inbox']['available'])
        items = {row['name']: row for row in result['inbox']['items']}
        self.assertEqual(set(items), {'copying_now', 'settled'})
        self.assertTrue(items['copying_now']['possiblyCopying'])
        self.assertEqual(items['copying_now']['size'], 5)
        self.assertFalse(items['settled']['possiblyCopying'])
        self.assertEqual(items['settled']['size'], 6)
        self.assertEqual([d['mountId'] for d in result['usb']], ['media:KINGSTON'])

        # Possibly copying folder is warned but NOT blocked from importing.
        key = self.key()
        with self._module_loader():
            res = self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'inbox', 'mode': 'new',
                'sourceName': 'copying_now', 'dataset': 'copying_now', 'userId': 'alice',
            })
        self.assertEqual(res['state'], 'SUCCEEDED')
        self.assertEqual((Path(self.config['datasetsRoot']) / 'copying_now' / 'part.bin').read_bytes(), b'12345')

    def test_inbox_new_dataset_moves_atomically_retags_tree_and_records_uploader(self):
        folder = self.inbox / 'tiles_uniform_full'
        (folder / 'sub').mkdir(parents=True)
        data_file = folder / 'sub' / 'sample.bin'
        data_file.write_bytes(b'dataset-bytes')
        original_inode = data_file.stat().st_ino
        q = f.module('quota-ids')
        key = self.key()

        with qtest.Kernel() as kernel, self._module_loader():
            # Tag inbox first so incoming files carry inbox ID before move.
            self.data.tag_inbox(self.config)
            inbox_id = q.read(q.folder(self.config))['ids'][q.INBOX]
            q.tag_tree(folder, inbox_id)
            self.assertEqual(kernel.of(data_file)[0], inbox_id)

            res = self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'inbox', 'mode': 'new',
                'sourceName': 'tiles_uniform_full', 'dataset': 'tiles_uniform_full', 'userId': 'lxp',
            })
            self.assertEqual(res['state'], 'SUCCEEDED')
            dest = Path(self.config['datasetsRoot']) / 'tiles_uniform_full'
            self.assertFalse(folder.exists())
            # Same inode proves same-disk rename, not copy.
            self.assertEqual((dest / 'sub' / 'sample.bin').stat().st_ino, original_inode)
            ids = q.read(q.folder(self.config))['ids']
            ds_id = ids[q.dataset_key('tiles_uniform_full')]
            self.assertNotEqual(ds_id, inbox_id)
            self.assertEqual(kernel.of(dest), (ds_id, True))
            self.assertEqual(kernel.of(dest / 'sub'), (ds_id, True))
            self.assertEqual(kernel.of(dest / 'sub' / 'sample.bin'), (ds_id, False))

        # Uploader recorded as confirming user.
        rows = self.files.datasets(self.config)['datasets']
        self.assertEqual(rows[0]['dataset'], 'tiles_uniform_full')
        self.assertEqual(rows[0]['uploadedBy'], 'lxp')

        # Idempotent retry with same key returns SUCCEEDED without failing.
        with self._module_loader():
            again = self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'inbox', 'mode': 'new',
                'sourceName': 'tiles_uniform_full', 'dataset': 'tiles_uniform_full', 'userId': 'lxp',
            })
        self.assertEqual(again['state'], 'SUCCEEDED')

        # Attempting new dataset with existing name is refused cleanly.
        (self.inbox / 'another').mkdir()
        with self._module_loader(), self.assertRaisesRegex(ValueError, '已存在.*并入'):
            self.jobs.process('datasets.import.start', {
                'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                'sourceName': 'another', 'dataset': 'tiles_uniform_full', 'userId': 'bob',
            })

    def test_inbox_merge_handles_duplicates_to_trash_conflicts_no_overwrite_and_empty_dirs(self):
        # Prepare existing dataset uploaded by alice.
        self.upload('keep.txt', b'original-keep', dataset='shared')
        self.upload('dup.bin', b'123456', dataset='shared')
        self.upload('diff.bin', b'old4', dataset='shared')
        self.upload('sub/same.txt', b'hello', dataset='shared')
        ds_root = Path(self.config['datasetsRoot']) / 'shared'

        # Prepare inbox folder to merge by bob.
        incoming = self.inbox / 'batch2'
        (incoming / 'sub').mkdir(parents=True)
        (incoming / 'dup.bin').write_bytes(b'abcdef')  # same size (6) -> duplicate!
        (incoming / 'diff.bin').write_bytes(b'incoming-new-size')  # different size -> conflict!
        (incoming / 'fresh.txt').write_bytes(b'brand-new')
        (incoming / 'sub' / 'same.txt').write_bytes(b'world')  # same size (5) -> duplicate!
        (incoming / 'sub' / 'added.txt').write_bytes(b'nested-add')
        fresh_inode = (incoming / 'fresh.txt').stat().st_ino
        dup_inode = (incoming / 'dup.bin').stat().st_ino

        q = f.module('quota-ids')
        key = self.key()
        with qtest.Kernel() as kernel, self._module_loader():
            self.data.tag_inbox(self.config)
            ds_id = q.assign(self.config, q.dataset_key('shared'), ds_root, tree=True)
            inbox_id = q.read(q.folder(self.config))['ids'][q.INBOX]
            q.tag_tree(incoming, inbox_id)

            res = self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'inbox', 'mode': 'merge',
                'sourceName': 'batch2', 'dataset': 'shared', 'userId': 'bob',
            })
            self.assertEqual(res['state'], 'SUCCEEDED')
            self.assertEqual(res['skippedDuplicates'], 2)
            self.assertEqual(res['movedFiles'], 3)
            self.assertEqual(res['mergedBy'], 'bob')
            self.assertEqual(len(res['conflicts']), 1)
            self.assertEqual(res['conflicts'][0]['sourcePath'], 'diff.bin')
            self.assertEqual(res['conflicts'][0]['savedAs'], 'diff.conflict-1.bin')
            self.assertEqual(res['conflicts'][0]['existingSize'], 4)
            self.assertEqual(res['conflicts'][0]['sourceSize'], len(b'incoming-new-size'))

            # Moved files retagged to dataset projid and kept same inode (atomic move).
            self.assertEqual((ds_root / 'fresh.txt').stat().st_ino, fresh_inode)
            self.assertEqual(kernel.of(ds_root / 'fresh.txt')[0], ds_id)
            self.assertEqual(kernel.of(ds_root / 'diff.conflict-1.bin')[0], ds_id)

        # Existing files NEVER overwritten.
        self.assertEqual((ds_root / 'keep.txt').read_bytes(), b'original-keep')
        self.assertEqual((ds_root / 'dup.bin').read_bytes(), b'123456')
        self.assertEqual((ds_root / 'diff.bin').read_bytes(), b'old4')
        self.assertEqual((ds_root / 'sub' / 'same.txt').read_bytes(), b'hello')
        # New and conflict files placed properly.
        self.assertEqual((ds_root / 'fresh.txt').read_bytes(), b'brand-new')
        self.assertEqual((ds_root / 'sub' / 'added.txt').read_bytes(), b'nested-add')
        self.assertEqual((ds_root / 'diff.conflict-1.bin').read_bytes(), b'incoming-new-size')

        # Uploader stays alice (NOT changed to bob!).
        rows = self.files.datasets(self.config)['datasets']
        self.assertEqual(rows[0]['uploadedBy'], 'alice')

        # Remaining empty directories in inbox deleted!
        self.assertFalse(incoming.exists())

        # Skipped duplicate files moved atomically to 7-day trash and restorable!
        trash = f.module('project-purge').Trash(self.config)
        trashed = trash.listing()['items']
        self.assertEqual(len(trashed), 2)
        self.assertTrue(all(item.get('inboxSource') is True for item in trashed))
        dup_entry = next(item for item in trashed if item['originalPath'].endswith('/dup.bin'))
        self.assertEqual((self.inbox / '.trash' / (dup_entry['key'] + '.data')).stat().st_ino, dup_inode)
        restored = trash.restore({'key': dup_entry['key'], 'actor': {'userId': 'bob'}})
        self.assertEqual(restored['state'], 'RESTORED')
        self.assertEqual((incoming / 'dup.bin').read_bytes(), b'abcdef')

        # Second conflict increments to .conflict-2.bin!
        incoming2 = self.inbox / 'batch3'
        incoming2.mkdir()
        (incoming2 / 'diff.bin').write_bytes(b'third-version-bytes')
        with self._module_loader():
            res2 = self.jobs.process('datasets.import.start', {
                'key': self.key(), 'sourceKind': 'inbox', 'mode': 'merge',
                'sourceName': 'batch3', 'dataset': 'shared', 'userId': 'bob',
            })
        self.assertEqual(res2['conflicts'][0]['savedAs'], 'diff.conflict-2.bin')
        self.assertEqual((ds_root / 'diff.conflict-2.bin').read_bytes(), b'third-version-bytes')

    def test_merge_conflict_names_fit_the_utf8_component_budget(self):
        target = self.base / 'conflict-names'
        target.mkdir()
        for name, saved_as in (
            ('样' * 84 + '.ab', '样' * 80 + '.conflict-1.ab'),
            ('字.' + '节' * 83 + 'ab', '字.' + '节' * 80 + '.conflict-1'),
            ('数' * 85, '数' * 81 + '.conflict-1'),
        ):
            with self.subTest(extension=name.endswith('.ab'), stem=name[:2]):
                self.assertEqual(len(name.encode('utf-8')), 255)
                (target / name).write_bytes(b'old')
                outcome, fd, leaf, rel, existing_size = self.local_mod.resolve_merge_destination(target, name, 4)
                try:
                    self.assertEqual((outcome, leaf, rel, existing_size), ('conflict', saved_as, saved_as, 3))
                    self.assertLessEqual(len(leaf.encode('utf-8')), 255)
                    self.assertEqual(self.data.relative(rel), rel)
                    (target / leaf).write_bytes(b'new!')
                finally:
                    os.close(fd)
                self.assertEqual((target / name).read_bytes(), b'old')
                self.assertEqual((target / saved_as).read_bytes(), b'new!')

    def test_inbox_on_different_disk_is_disabled_with_reason_while_usb_remains_available(self):
        other_inbox = self.base / 'other-disk-inbox'
        other_inbox.mkdir()
        other_prefix = str(other_inbox.resolve())
        self.config['datasetInboxRoot'] = str(other_inbox)
        orig_stat = os.stat

        def diff_dev(path, *args, **kwargs):
            info = orig_stat(path, *args, **kwargs)
            if not isinstance(path, int) and kwargs.get('dir_fd') is None:
                text = os.path.abspath(os.fspath(path))
                if text == other_prefix or text.startswith(other_prefix + os.sep):
                    return os.stat_result([info.st_mode, info.st_ino, info.st_dev + 99, info.st_nlink,
                                           info.st_uid, info.st_gid, info.st_size,
                                           info.st_atime, info.st_mtime, info.st_ctime])
            return info

        with patch('os.stat', side_effect=diff_dev), self._module_loader():
            sources = self.jobs.process('datasets.import.sources', {})
            self.assertFalse(sources['inbox']['available'])
            self.assertIn('同一块数据盘', sources['inbox']['reason'])
            self.assertEqual([d['mountId'] for d in sources['usb']], ['media:KINGSTON'])
            with self.assertRaisesRegex(ValueError, '同一块数据盘'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                    'sourceName': 'any', 'dataset': 'any', 'userId': 'alice',
                })
            # Even when the cross-disk inbox directory was never created, still report disk mismatch.
            self.config['datasetInboxRoot'] = str(other_inbox / 'not-created-yet')
            missing_cross = self.jobs.process('datasets.import.sources', {})
            self.assertFalse(missing_cross['inbox']['available'])
            self.assertIn('同一块数据盘', missing_cross['inbox']['reason'])

    def test_usb_browse_copy_new_and_merge_with_64gib_floor_and_size_check(self):
        (self.usb_drive / 'project_data' / 'imgs').mkdir(parents=True)
        (self.usb_drive / 'project_data' / 'imgs' / 'a.bin').write_bytes(b'0123456789')
        (self.usb_drive / 'project_data' / 'note.txt').write_bytes(b'hello-usb')
        (self.usb_drive / 'project_data' / 'escape').symlink_to('/etc/passwd')

        with self._module_loader():
            top = self.jobs.process('datasets.import.usb.list', {'usbMount': 'media:KINGSTON', 'path': ''})
            self.assertEqual([e['name'] for e in top['entries']], ['project_data'])
            sub = self.jobs.process('datasets.import.usb.list', {'usbMount': 'media:KINGSTON', 'path': 'project_data'})
            self.assertEqual([(e['name'], e['type']) for e in sub['entries']], [('imgs', 'directory'), ('note.txt', 'file')])
            with self.assertRaises(ValueError):
                self.jobs.process('datasets.import.usb.list', {'usbMount': 'media:KINGSTON', 'path': '../outside'})

        # Below 64 GiB floor -> refused before start!
        with patch('os.fstatvfs', return_value=SimpleNamespace(f_bavail=63 * 1024**3, f_frsize=1)), self._module_loader():
            with self.assertRaisesRegex(ValueError, '64 GiB'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'usb', 'mode': 'new',
                    'usbMount': 'media:KINGSTON', 'sourcePath': 'project_data',
                    'dataset': 'usb_ds', 'userId': 'carol',
                })

        # Normal USB copy -> new dataset.
        key = self.key()
        with self._module_loader():
            started = self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'usb', 'mode': 'new',
                'usbMount': 'media:KINGSTON', 'sourcePath': 'project_data',
                'dataset': 'usb_ds', 'userId': 'carol',
            })
            self.assertEqual(started['state'], 'PENDING')
            self.assertEqual(self.jobs.worker(key), 0)
            done = self.jobs.process('datasets.import.status', {'operationId': key})
        self.assertEqual(done['state'], 'SUCCEEDED')
        self.assertEqual(done['bytes'], 19)
        self.assertEqual(done['totalBytes'], 19)
        self.assertEqual(done['filesDone'], 2)
        ds = Path(self.config['datasetsRoot']) / 'usb_ds'
        self.assertEqual((ds / 'imgs' / 'a.bin').read_bytes(), b'0123456789')
        self.assertEqual((ds / 'note.txt').read_bytes(), b'hello-usb')
        self.assertFalse((ds / 'escape').exists())
        self.assertEqual(self.files.datasets(self.config)['datasets'][0]['uploadedBy'], 'carol')
        # USB source untouched (read-only).
        self.assertEqual((self.usb_drive / 'project_data' / 'note.txt').read_bytes(), b'hello-usb')

        # USB merge into existing dataset: duplicate skipped, conflict saved as .conflict-1, uploader unchanged!
        (self.usb_drive / 'merge_src').mkdir()
        (self.usb_drive / 'merge_src' / 'note.txt').write_bytes(b'same9byte')  # same 9 bytes -> duplicate
        (self.usb_drive / 'merge_src' / 'imgs').mkdir()
        (self.usb_drive / 'merge_src' / 'imgs' / 'a.bin').write_bytes(b'different-size-bytes')  # conflict
        mkey = self.key()
        with self._module_loader():
            self.jobs.process('datasets.import.start', {
                'key': mkey, 'sourceKind': 'usb', 'mode': 'merge',
                'usbMount': 'media:KINGSTON', 'sourcePath': 'merge_src',
                'dataset': 'usb_ds', 'userId': 'dave',
            })
            self.assertEqual(self.jobs.worker(mkey), 0)
            mres = self.jobs.process('datasets.import.status', {'operationId': mkey})
        self.assertEqual(mres['state'], 'SUCCEEDED')
        self.assertEqual(mres['skippedDuplicates'], 1)
        self.assertEqual(mres['conflicts'][0]['savedAs'], 'imgs/a.conflict-1.bin')
        self.assertEqual((ds / 'note.txt').read_bytes(), b'hello-usb')
        self.assertEqual((ds / 'imgs' / 'a.bin').read_bytes(), b'0123456789')
        self.assertEqual((ds / 'imgs' / 'a.conflict-1.bin').read_bytes(), b'different-size-bytes')
        self.assertEqual(self.files.datasets(self.config)['datasets'][0]['uploadedBy'], 'carol')
        self.assertTrue((self.usb_drive / 'merge_src' / 'note.txt').exists())

    def test_usb_copy_resume_and_cancel_preserve_partial_progress_without_duplicate_conflicts(self):
        # Existing file so we also verify resume does NOT turn .conflict-1 into .conflict-2!
        self.upload('big.bin', b'orig', dataset='target')
        (self.usb_drive / 'resumable').mkdir()
        payload = b'0123456789ABCDEF'
        (self.usb_drive / 'resumable' / 'big.bin').write_bytes(payload)

        key = self.key()
        orig_pread = os.pread
        calls = 0

        def flaky_pread(fd, size, offset):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError(errno.EIO, 'USB temporarily disconnected')
            return orig_pread(fd, size, offset)

        with patch.object(self.local_mod, 'COPY_BLOCK', 4), patch.object(self.local_mod, 'CHECKPOINT_BYTES', 4), self._module_loader():
            self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'usb', 'mode': 'merge',
                'usbMount': 'media:KINGSTON', 'sourcePath': 'resumable',
                'dataset': 'target', 'userId': 'alice',
            })
            with patch('os.pread', side_effect=flaky_pread):
                self.assertEqual(self.jobs.worker(key), 1)
            paused = self.jobs.process('datasets.import.status', {'operationId': key})
            self.assertEqual(paused['state'], 'PAUSED')
            self.assertEqual(paused['bytes'], 4)
            self.assertTrue(paused['canResume'])
            # Resume and cancel after one more chunk!
            self.jobs.process('datasets.import.resume', {'operationId': key})
            seen_offsets = []

            def cancel_on_second(fd, size, offset):
                seen_offsets.append(offset)
                data = orig_pread(fd, size, offset)
                if offset == 4:
                    self.jobs.process('datasets.import.cancel', {'operationId': key})
                return data

            with patch('os.pread', side_effect=cancel_on_second):
                self.assertEqual(self.jobs.worker(key), 0)
            self.assertEqual(seen_offsets, [4])  # Resumed right at offset 4!
            canceled = self.jobs.process('datasets.import.status', {'operationId': key})
            self.assertEqual(canceled['state'], 'CANCELED')
            self.assertFalse((Path(self.config['datasetsRoot']) / 'target' / 'big.conflict-1.bin').exists())

            # Resume from CANCELED -> completes cleanly at .conflict-1 (not .conflict-2!).
            self.jobs.process('datasets.import.resume', {'operationId': key})
            self.assertEqual(self.jobs.worker(key), 0)
            done = self.jobs.process('datasets.import.status', {'operationId': key})
            self.assertEqual(done['state'], 'SUCCEEDED')
            self.assertEqual(done['bytes'], len(payload))
            self.assertEqual(done['conflicts'][0]['savedAs'], 'big.conflict-1.bin')
            self.assertEqual((Path(self.config['datasetsRoot']) / 'target' / 'big.conflict-1.bin').read_bytes(), payload)
            self.assertFalse((Path(self.config['datasetsRoot']) / 'target' / 'big.conflict-2.bin').exists())
            self.assertEqual((Path(self.config['datasetsRoot']) / 'target' / 'big.bin').read_bytes(), b'orig')

            # Discard cleans up record while keeping committed dataset files.
            discarded = self.jobs.process('datasets.import.discard', {'operationId': key})
            self.assertTrue(discarded['discarded'])
            self.assertEqual((Path(self.config['datasetsRoot']) / 'target' / 'big.conflict-1.bin').read_bytes(), payload)

    def test_usb_launch_and_scan_failures_pause_and_resume_the_original_copy(self):
        source = self.usb_drive / 'train'
        source.mkdir()
        (source / 'a.bin').write_bytes(b'abc')
        (source / 'b.bin').write_bytes(b'def')
        key = self.key()
        args = {'operationId': key}
        original = os.stat

        def interrupted(path, *a, **kw):
            if path == 'b.bin' and kw.get('dir_fd') is not None:
                raise OSError(errno.EIO, 'disk disconnected')
            return original(path, *a, **kw)

        with self._module_loader():
            with patch.object(self.jobs, 'launch', side_effect=OSError('worker unavailable')):
                started = self.jobs.process('datasets.import.start', {
                    'key': key, 'sourceKind': 'usb', 'mode': 'new', 'dataset': 'scans',
                    'userId': 'carol', 'usbMount': 'media:KINGSTON', 'sourcePath': 'train',
                })
            self.assertEqual(started['state'], 'PAUSED')
            self.assertTrue(started['canResume'])
            self.jobs.process('datasets.import.resume', args)
            with patch('os.stat', side_effect=interrupted):
                self.assertEqual(self.jobs.worker(key), 1)
            self.assertEqual(self.jobs.process('datasets.import.status', args)['state'], 'PAUSED')
            self.assertFalse(self.local_mod.plan_path(self.jobs, key).exists())
            self.jobs.process('datasets.import.resume', args)
            self.assertEqual(self.jobs.worker(key), 0)
            done = self.jobs.process('datasets.import.status', args)
            self.assertEqual((done['state'], done['filesDone'], done['bytes']), ('SUCCEEDED', 2, 6))

    def test_usb_size_change_during_copy_never_publishes_a_short_file(self):
        source = self.usb_drive / 'data.bin'
        source.write_bytes(b'abcd')
        key = self.key()
        original = os.pread

        def grow(fd, size, offset):
            data = original(fd, size, offset)
            with source.open('ab') as out:
                out.write(b'e')
            return data

        with self._module_loader():
            self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'usb', 'mode': 'new', 'dataset': 'samples',
                'userId': 'carol', 'usbMount': 'media:KINGSTON', 'sourcePath': '',
            })
            with patch('os.pread', side_effect=grow):
                self.assertEqual(self.jobs.worker(key), 1)
            row = self.jobs.process('datasets.import.status', {'operationId': key})
            self.assertEqual(row['state'], 'PAUSED')
            self.assertIn('大小核对', row['error'])
            self.assertFalse((Path(self.config['datasetsRoot']) / 'samples/data.bin').exists())

    def test_unknown_status_and_project_rejection(self):
        with self._module_loader():
            unknown = self.jobs.process('datasets.import.status', {'operationId': self.key()})
            self.assertEqual(unknown['state'], 'UNKNOWN')
            self.assertIn('未知，请按原编号查询', unknown['message'])
            with self.assertRaisesRegex(ValueError, '数据集'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                    'sourceName': 'x', 'dataset': 'x', 'project': 'demo', 'userId': 'alice',
                })

    def test_inbox_usage_appears_as_dedicated_disk_item_and_quota_migrate_tags_inbox(self):
        q = f.module('quota-ids')
        self.assertEqual(q.describe(q.INBOX), ('inbox',))
        ops = f.module('project-ops').ProjectOperations(SimpleNamespace(CONFIG=self.config, ROOT=Path(self.config['root'])))
        ids = q.allocate(q.folder(self.config), [q.dataset_key('ds1'), q.INBOX, q.PLATFORM])
        samples = ops.store.root / 'samples'
        samples.mkdir(mode=0o700, exist_ok=True)
        (ops.store.root / 'quota' / 'migrated.json').write_text('{}')
        fs = {'mountPoints': [str(self.base)], 'device': '/dev/fixture', 'quota': True,
              'ids': {str(ids[q.dataset_key('ds1')]): {'bytes': 1000, 'inodes': 2},
                      str(ids[q.INBOX]): {'bytes': 500, 'inodes': 3},
                      str(ids[q.PLATFORM]): {'bytes': 100, 'inodes': 1}},
              'totalBytes': 10000, 'usedBytes': 1620, 'availableBytes': 8380}
        (samples / 'quota.json').write_text(json.dumps({'checkedAt': '2026-12-15T00:00:00+00:00', 'filesystems': [fs]}))
        result = ops.process('projects.list', {'includeUsage': True})
        items = result['disks'][0]['items']
        self.assertEqual(items, [
            {'kind': 'dataset', 'name': 'ds1', 'bytes': 1000},
            {'kind': 'inbox', 'bytes': 500},
            {'kind': 'platform', 'bytes': 100},
            {'kind': 'untracked', 'bytes': 0},
            {'kind': 'filesystem', 'bytes': 20},
        ])

        # Verify quota-migrate tags inbox under q.INBOX (NOT external) and clears inherit on inbox/.trash.
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        mount = Path(tmp.name).resolve()
        base = mount / 'stargate'
        paths = {k: base / v for k, v in dict(root='state', workspacesRoot='workspaces', datasetsRoot='datasets').items()}
        inbox = base / '数据集入口'
        for p in (*paths.values(), inbox, inbox / 'pending', base / 'releases', base / 'scheduler/state', base / 'scheduler/logs', base / 'control'):
            p.mkdir(parents=True)
        (base / 'scheduler/state/gpuq.db').touch()
        (inbox / 'pending' / 'data.bin').write_bytes(b'abc')
        trash_key = self.key()
        (inbox / '.trash').mkdir()
        (inbox / '.trash' / (trash_key + '.data')).write_bytes(b'dup')
        (inbox / '.trash' / (trash_key + '.json')).write_text(json.dumps({'kind': 'dataset', 'state': 'TRASHED', 'originalPath': str(inbox / 'old/dup')}))
        profile = {k: str(v) for k, v in paths.items()}
        cfg = dict(account='nodeops', releaseRoot=str(base / 'releases'), dataMountPoints=[str(mount)],
                   gpuq=dict(root=str(base / 'scheduler'), db_path=str(base / 'scheduler/state/gpuq.db'),
                             log_dir=str(base / 'scheduler/logs'), control_dir=str(base / 'control')),
                   profiles={'7IM': profile})
        account = SimpleNamespace(pw_name='nodeops', pw_uid=os.getuid(), pw_gid=os.getgid(), pw_dir='/home/nodeops')
        with patch.object(migrate_mod.pwd, 'getpwnam', return_value=account), patch.object(migrate_mod.os, 'chown'), qtest.Kernel() as kernel:
            tool = migrate_mod.Migration(cfg, ROOT / 'node', out=lambda *a: None)
            with patch.object(tool, 'active_overlays', return_value=[]), patch.object(tool, 'containers', return_value=[]), \
                    patch.object(tool.sampler, 'filesystems', return_value=[{'mountPoints': [str(mount)], 'quota': True, 'usedBytes': 1, 'ids': {'0': {'bytes': 1}}}]):
                tool.run(False)
            mids = q.read(paths['root'] / 'quota')['ids']
            self.assertIn(q.INBOX, mids)
            self.assertNotIn(q.external_key(inbox), mids)
            self.assertEqual(kernel.of(inbox), (mids[q.INBOX], True))
            self.assertEqual(kernel.of(inbox / 'pending' / 'data.bin'), (mids[q.INBOX], False))
            self.assertFalse(kernel.of(inbox / '.trash')[1])
            self.assertEqual(kernel.of(inbox / '.trash' / (trash_key + '.data'))[0], mids[q.INBOX])

    def _write_console_config(self, **overrides):
        data = {
            'inboxPath': str(self.inbox.resolve()),
            'inboxDevice': os.stat(self.inbox).st_dev,
            'inboxAvailable': True,
            'inboxUnavailableReason': None,
            'consoleUser': 'amax',
            'consoleUid': 1000,
            'account': 'stargate',
            'accountUid': 2001,
            'accountGid': 2001,
            **overrides,
        }
        self.console_config_path.write_text(json.dumps(data))
        return data

    def test_single_account_mode_never_calls_root_helper(self):
        folder = self.inbox / 'plain_ds'
        folder.mkdir()
        (folder / 'a.bin').write_bytes(b'hello')
        with patch.object(self.local_mod, 'run_local_import_helper') as helper_call, self._module_loader():
            self.jobs.process('datasets.import.sources', {})
            res = self.jobs.process('datasets.import.start', {
                'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                'sourceName': 'plain_ds', 'dataset': 'plain_ds', 'userId': 'alice',
            })
        self.assertEqual(res['state'], 'SUCCEEDED')
        helper_call.assert_not_called()

    def test_console_user_inbox_new_and_merge_run_adopt_and_abort_untouched_on_failure(self):
        self._write_console_config()
        # 1. Adopt failure on inbox new -> raises Chinese error listing foreign paths, folder stays untouched.
        bad = self.inbox / 'foreign_ds'
        bad.mkdir()
        (bad / 'root.bin').write_bytes(b'keep-me')
        foreign_reply = subprocess.CompletedProcess(
            [], 1,
            json.dumps({
                'ok': False, 'operation': 'adopt', 'folder': 'foreign_ds',
                'adopted': 0, 'alreadyOwned': 0, 'otherOwnerCount': 2,
                'otherOwnerPaths': ['foreign_ds/root.bin', 'foreign_ds/other.bin'],
            }),
            '',
        )
        with patch.object(self.local_mod, 'run_local_import_helper', return_value=foreign_reply) as helper_call, self._module_loader():
            with self.assertRaisesRegex(ValueError, r'不属于桌面用户 amax.*foreign_ds/root\.bin'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                    'sourceName': 'foreign_ds', 'dataset': 'foreign_ds', 'userId': 'alice',
                })
        helper_call.assert_called_once_with(['adopt', 'foreign_ds'], timeout=self.local_mod.ADOPT_TIMEOUT_SECONDS)
        self.assertTrue((bad / 'root.bin').exists())
        self.assertFalse((Path(self.config['datasetsRoot']) / 'foreign_ds').exists())

        # 1b. Adopt failure due to hardlinked regular file -> raises Chinese hardlink error and leaves data untouched.
        hardlink_reply = subprocess.CompletedProcess(
            [], 1,
            json.dumps({
                'ok': False, 'operation': 'adopt', 'folder': 'foreign_ds',
                'adopted': 0, 'alreadyOwned': 0, 'otherOwnerCount': 0, 'otherOwnerPaths': [],
                'hardlinkedCount': 1, 'hardlinkedPaths': ['foreign_ds/linked.bin'],
            }),
            '',
        )
        with patch.object(self.local_mod, 'run_local_import_helper', return_value=hardlink_reply), self._module_loader():
            with self.assertRaisesRegex(ValueError, r'硬链接.*foreign_ds/linked\.bin'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                    'sourceName': 'foreign_ds', 'dataset': 'foreign_ds', 'userId': 'alice',
                })
        self.assertTrue((bad / 'root.bin').exists())
        self.assertFalse((Path(self.config['datasetsRoot']) / 'foreign_ds').exists())

        # 2. Adopt success on inbox new -> adopts first, then moves cleanly.
        ok_reply = subprocess.CompletedProcess([], 0, json.dumps({'ok': True, 'operation': 'adopt', 'adopted': 2}), '')
        with patch.object(self.local_mod, 'run_local_import_helper', return_value=ok_reply) as helper_call, self._module_loader():
            res = self.jobs.process('datasets.import.start', {
                'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                'sourceName': 'foreign_ds', 'dataset': 'adopted_ds', 'userId': 'alice',
            })
        self.assertEqual(res['state'], 'SUCCEEDED')
        helper_call.assert_called_once_with(['adopt', 'foreign_ds'], timeout=self.local_mod.ADOPT_TIMEOUT_SECONDS)
        self.assertFalse(bad.exists())
        self.assertEqual((Path(self.config['datasetsRoot']) / 'adopted_ds' / 'root.bin').read_bytes(), b'keep-me')

        # 3. Adopt failure on inbox merge -> raises Chinese error, destination dataset and inbox untouched.
        merge_src = self.inbox / 'merge_batch'
        merge_src.mkdir()
        (merge_src / 'extra.bin').write_bytes(b'new-data')
        with patch.object(self.local_mod, 'run_local_import_helper', return_value=foreign_reply) as helper_call, self._module_loader():
            with self.assertRaisesRegex(ValueError, '不属于桌面用户 amax'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'inbox', 'mode': 'merge',
                    'sourceName': 'merge_batch', 'dataset': 'adopted_ds', 'userId': 'bob',
                })
        self.assertTrue((merge_src / 'extra.bin').exists())
        self.assertFalse((Path(self.config['datasetsRoot']) / 'adopted_ds' / 'extra.bin').exists())

        # 4. Adopt success on inbox merge AND safe re-run on resume.
        mkey = self.key()
        (merge_src / 'second.bin').write_bytes(b'more')
        orig_rename = os.rename
        fail_once = {'triggered': False}

        def fail_second_rename(*args, **kwargs):
            if not fail_once['triggered'] and args[0] == 'second.bin':
                fail_once['triggered'] = True
                raise OSError(errno.EIO, 'transient')
            return orig_rename(*args, **kwargs)

        with patch.object(self.local_mod, 'run_local_import_helper', return_value=ok_reply) as helper_call, self._module_loader():
            with patch('os.rename', side_effect=fail_second_rename):
                with self.assertRaises(OSError):
                    self.jobs.process('datasets.import.start', {
                        'key': mkey, 'sourceKind': 'inbox', 'mode': 'merge',
                        'sourceName': 'merge_batch', 'dataset': 'adopted_ds', 'userId': 'bob',
                    })
            resumed = self.jobs.process('datasets.import.resume', {'operationId': mkey})
        self.assertEqual(resumed['state'], 'SUCCEEDED')
        self.assertEqual(helper_call.call_count, 2)
        self.assertEqual((Path(self.config['datasetsRoot']) / 'adopted_ds' / 'extra.bin').read_bytes(), b'new-data')
        self.assertEqual((Path(self.config['datasetsRoot']) / 'adopted_ds' / 'second.bin').read_bytes(), b'more')

    def test_console_user_usb_runs_usb_access_scans_console_roots_and_tolerates_helper_failure(self):
        self._write_console_config()
        console_media = self.base / 'fake-media-amax'
        console_run = self.base / 'fake-run-amax'
        console_media.mkdir()
        console_run.mkdir()
        console_drive = console_media / 'SANDISK'
        console_drive.mkdir()
        (console_drive / 'clip').mkdir()
        (console_drive / 'clip' / 'sample.bin').write_bytes(b'usb-from-amax')
        # Same volume label under both node user and console user must have distinct mountIds!
        dup_drive = console_run / 'KINGSTON'
        dup_drive.mkdir()

        mounts = {self.usb_drive.resolve(), console_drive.resolve(), dup_drive.resolve()}
        roots = [
            ('media', self.usb_media),
            ('run', self.usb_run),
            ('media@amax', console_media),
            ('run@amax', console_run),
        ]
        # Verify real usb_mount_roots() includes console user's /media/<user> and /run/media/<user>.
        for p in self.usb_patches:
            p.stop()
        with patch.object(self.local_mod.pwd, 'getpwuid', return_value=SimpleNamespace(pw_name='stargate')):
            computed_roots = self.local_mod.usb_mount_roots()
        self.assertEqual(computed_roots, [
            ('media', Path('/media/stargate')),
            ('run', Path('/run/media/stargate')),
            ('media@amax', Path('/media/amax')),
            ('run@amax', Path('/run/media/amax')),
        ])

        ok_usb = subprocess.CompletedProcess([], 0, json.dumps({'ok': True, 'operation': 'usb-access', 'updated': ['/media/amax']}), '')
        with patch.object(self.local_mod, 'usb_mount_roots', return_value=roots), \
                patch.object(self.local_mod, 'mountinfo_points', return_value=mounts), \
                patch.object(self.local_mod, 'is_valid_usb_mount', side_effect=lambda p, _r, ms: Path(p).exists() and not Path(p).is_symlink() and Path(p).is_dir() and Path(p).resolve() in ms), \
                self._module_loader():
            with patch.object(self.local_mod, 'run_local_import_helper', return_value=ok_usb) as helper_call:
                sources = self.jobs.process('datasets.import.sources', {})
            helper_call.assert_called_once_with(['usb-access'], timeout=self.local_mod.USB_ACCESS_TIMEOUT_SECONDS)
            self.assertEqual([d['mountId'] for d in sources['usb']], [
                'media:KINGSTON', 'media@amax:SANDISK', 'run@amax:KINGSTON',
            ])

            # Unknown user mountId is rejected.
            with self.assertRaisesRegex(ValueError, 'U 盘标识无效'):
                self.jobs.process('datasets.import.usb.list', {'usbMount': 'media@someoneelse:SANDISK', 'path': ''})

            # Browse and copy from console user's USB drive succeed!
            listed = self.jobs.process('datasets.import.usb.list', {'usbMount': 'media@amax:SANDISK', 'path': ''})
            self.assertEqual([e['name'] for e in listed['entries']], ['clip'])
            key = self.key()
            self.jobs.process('datasets.import.start', {
                'key': key, 'sourceKind': 'usb', 'mode': 'new',
                'usbMount': 'media@amax:SANDISK', 'sourcePath': 'clip',
                'dataset': 'from_console_usb', 'userId': 'carol',
            })
            self.assertEqual(self.jobs.worker(key), 0)
            self.assertEqual((Path(self.config['datasetsRoot']) / 'from_console_usb' / 'sample.bin').read_bytes(), b'usb-from-amax')

            # usb-access helper failure must NOT break USB listing!
            with patch.object(self.local_mod, 'run_local_import_helper', side_effect=OSError('sudo failed')):
                sources_after_fail = self.jobs.process('datasets.import.sources', {})
            self.assertEqual([d['mountId'] for d in sources_after_fail['usb']], [
                'media:KINGSTON', 'media@amax:SANDISK', 'run@amax:KINGSTON',
            ])

    def test_console_user_inbox_unavailable_reason_shown_in_sources_and_blocks_inbox_import(self):
        self._write_console_config(
            inboxAvailable=False,
            inboxUnavailableReason='系统缺少 setfacl，机房桌面用户 amax 无法访问数据集入口；请安装 acl 工具后重新安装节点。',
        )
        with patch.object(self.local_mod, 'run_local_import_helper',
                          return_value=subprocess.CompletedProcess([], 0, '{"ok": true}', '')), self._module_loader():
            sources = self.jobs.process('datasets.import.sources', {})
            self.assertFalse(sources['inbox']['available'])
            self.assertIn('缺少 setfacl', sources['inbox']['reason'])
            self.assertEqual([d['mountId'] for d in sources['usb']], ['media:KINGSTON'])
            with self.assertRaisesRegex(ValueError, '缺少 setfacl'):
                self.jobs.process('datasets.import.start', {
                    'key': self.key(), 'sourceKind': 'inbox', 'mode': 'new',
                    'sourceName': 'any', 'dataset': 'any', 'userId': 'alice',
                })


if __name__ == '__main__':
    unittest.main()
