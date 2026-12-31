"""Cross-node file loop with real upload journals, byte offsets and local TLS."""
import base64
import importlib.util
import os
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

MIB = 1024**2


def fixture(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.test.py'))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


f = fixture('node-friction')
tls = fixture('transfer-peer-reconnect')


class Receive(unittest.TestCase):
    def setUp(self):
        self.disk = f.DirectoryContract()
        self.addCleanup(self.disk.doCleanups)
        self.disk.setUp()
        self.module = f.module('transfer-jobs')
        self.jobs = self.module.TransferJobs(SimpleNamespace(CONFIG=self.disk.config))
        self.key = self.disk.key()
        self.root = self.disk.base / 'datasets' / 'target'
        self.root.mkdir()
        self.uploads = f.module('data-uploads').Uploads(self.disk.config, 'tester', root=self.root)
        self.file = self.jobs.path(self.key)
        self.jobs.s.atomic_json(self.file, dict(id=self.key, state='RUNNING', phase='传输文件', bytes=0,
                                                target={'dataset': 'target'}, actor={'userId': 'tester'}))
        self.entry = dict(type='file', path='sample', size=17*MIB+7)
        self.upload = self.jobs.file_key(self.key, self.entry['path'])
        self.record = self.uploads.record(self.upload)

    def receive(self, peer, entries=None):
        return self.jobs.receive(self.key, self.root, peer, entries or [self.entry], 0, self.uploads)

    def read(self, action, **request):
        self.assertEqual(action, 'file')
        self.assertLessEqual(request['length'], MIB)
        raw = bytes([request['offset']//MIB]) * request['length']
        return dict(data=base64.b64encode(raw).decode())

    def test_parallel_bounded_reads_ordered_durable_writes_and_tail(self):
        lane = tls.PeerReconnect()
        self.addCleanup(lane.doCleanups)
        lane.setUp()
        reached = threading.Event()
        calls, writes = [], []
        self.entry.update(remoteOffset=2*MIB, remotePath='source.tar')

        def read(request, token):
            self.assertEqual(request['path'], 'source.tar')
            calls.append(request['offset'])
            if request['offset'] == 2*MIB:
                self.assertTrue(reached.wait(2), 'no parallel prefetch')
            else:
                reached.set()
            return self.read(**request)

        lane.jobs = SimpleNamespace(read=read)
        lane.start()
        original = self.jobs.s.atomic_json

        def publish(path, row):
            if path == self.file:
                writes.append(row['bytes'])
                self.assertEqual(row['bytes'], self.jobs.s.read_json(self.record)['offset'])
            return original(path, row)

        with patch.object(self.jobs.s, 'atomic_json', publish):
            self.assertEqual(self.receive(lane.client), self.entry['size'])
        self.assertEqual(sorted(calls), list(range(2*MIB, 2*MIB+self.entry['size'], MIB)))
        self.assertEqual(len(lane.open), 4)
        self.assertEqual(writes, [16*MIB, self.entry['size']])
        with (self.root / 'sample').open('rb') as stream:
            for i in range(2, 20):
                self.assertEqual(stream.read(MIB), bytes([i]) * (7 if i == 19 else MIB))

    def test_source_busy_reduces_connections_and_retries_original_range(self):
        lane = tls.PeerReconnect()
        self.addCleanup(lane.doCleanups)
        lane.setUp()
        calls = []
        lock = threading.Lock()
        def read(request, token):
            with lock:
                calls.append((request['offset'], threading.get_ident()))
                if request['offset'] == 0 and sum(n == 0 for n, _ in calls) <= 2:
                    raise OSError('busy')
            return self.read(**request)
        lane.jobs = SimpleNamespace(read=read)
        lane.start()
        answer = lane.server.RequestHandlerClass.answer
        codes = [429, 503]
        def throttle(handler, status, result):
            if status == 503:
                status = codes.pop(0)
            answer(handler, status, result)
        with patch.object(lane.server.RequestHandlerClass, 'answer', throttle):
            self.assertEqual(self.receive(lane.client), self.entry['size'])
        self.assertFalse(codes)
        self.assertEqual(sum(n == 0 for n, _ in calls), 3)
        self.assertLessEqual(len({thread for offset, thread in calls if offset >= 8*MIB}), 2)
        self.assertEqual((self.root/'sample').stat().st_size, self.entry['size'])

    def test_simultaneously_busy_lanes_back_off_before_retrying(self):
        lane = tls.PeerReconnect()
        self.addCleanup(lane.doCleanups)
        lane.setUp()
        first = threading.Barrier(4, timeout=3)
        lock = threading.Lock()
        calls = set()
        retry_in_progress = threading.Event()
        overlaps = []

        def read(request, token):
            with lock:
                initial = len(calls) < 4
                calls.add(request['offset'])
            if initial:
                first.wait()
                raise OSError('busy')
            with lock:
                if retry_in_progress.is_set():
                    overlaps.append(request['offset'])
                retry_in_progress.set()
            try:
                # Keep the reply in flight long enough for synchronized retries.
                threading.Event().wait(.025)
                return self.read(**request)
            finally:
                retry_in_progress.clear()

        lane.jobs = SimpleNamespace(read=read)
        lane.start()
        self.assertEqual(self.receive(lane.client), self.entry['size'])
        self.assertFalse(overlaps)

    def test_small_files_recover_after_an_unacknowledged_group(self):
        entries = [dict(self.entry, path=str(i), size=16) for i in range(3)]
        def interrupted(action, **request):
            if request['path'] == '2':
                raise ConnectionError('disconnected')
            return self.read(action, **request)
        with self.assertRaises(ConnectionError):
            self.receive(SimpleNamespace(call=interrupted), entries)
        self.assertEqual(self.jobs.s.read_json(self.file)['bytes'], 0)
        calls = []
        def read(action, **request):
            calls.append(request['path'])
            return self.read(action, **request)
        self.jobs = type(self.jobs)(self.jobs.e)
        self.assertEqual(self.receive(SimpleNamespace(call=read), entries), 48)
        self.assertEqual(calls, ['2'])
        self.assertEqual(self.jobs.s.read_json(self.file)['bytes'], 48)

    def test_failure_before_data_sync_never_publishes_the_buffer(self):
        original = os.fsync
        def sync(fd):
            if os.fstat(fd).st_size == 16*MIB:
                raise OSError('crash during data sync')
            original(fd)
        with patch.object(os, 'fsync', sync), self.assertRaises(OSError):
            self.receive(SimpleNamespace(call=self.read))
        self.assertEqual(self.jobs.s.read_json(self.record)['offset'], 0)
        self.assertEqual(self.jobs.s.read_json(self.file)['bytes'], 0)
        self.jobs = type(self.jobs)(self.jobs.e)
        self.assertEqual(self.receive(SimpleNamespace(call=self.read)), self.entry['size'])
        self.assertEqual((self.root/'sample').stat().st_size, self.entry['size'])

    def test_loss_after_upload_sync_resumes_from_durable_offset_only(self):
        original = self.jobs.s.atomic_json
        def crash(path, row):
            if path == self.file:
                raise OSError('lost progress')
            original(path, row)
        with patch.object(self.jobs.s, 'atomic_json', crash), self.assertRaises(OSError):
            self.receive(SimpleNamespace(call=self.read))
        self.assertEqual(self.jobs.s.read_json(self.record)['offset'], 16*MIB)
        self.assertEqual(self.jobs.s.read_json(self.file)['bytes'], 0)
        self.jobs = type(self.jobs)(self.jobs.e)
        offsets = []
        def read(action, **request):
            offsets.append(request['offset'])
            return self.read(action, **request)
        self.assertEqual(self.receive(SimpleNamespace(call=read)), self.entry['size'])
        self.assertEqual(offsets, [16*MIB, 17*MIB])

    def test_cancel_during_prefetch_does_not_commit_pending_bytes(self):
        calls = []
        def read(action, **request):
            calls.append(request)
            if len(calls) == 2:
                self.jobs.cancel({'id': self.key})
            return self.read(action, **request)
        self.assertIsNone(self.receive(SimpleNamespace(call=read)))
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.jobs.s.read_json(self.record)['offset'], 0)
        self.assertEqual(self.jobs.s.read_json(self.file)['state'], 'CANCELED')

    def test_short_read_pauses_at_last_complete_range(self):
        def read(action, **request):
            if request['offset'] == MIB:
                return {'data': 'YQ=='}
            return self.read(action, **request)
        with self.assertRaises(ConnectionError):
            self.receive(SimpleNamespace(call=read))
        self.assertEqual(self.jobs.s.read_json(self.record)['offset'], MIB)
        self.assertEqual(self.jobs.s.read_json(self.file)['bytes'], MIB)

    def test_small_dataset_files_share_progress_but_keep_individual_replay(self):
        entries = [dict(self.entry, path=str(i), size=65536, executable=i == 0) for i in range(17)]
        writes = []
        original = self.jobs.s.atomic_json
        def checkpoint(path, row):
            if path == self.file:
                writes.append(row['bytes'])
                self.assertEqual(sum(p.stat().st_size for p in self.root.iterdir() if not p.name.startswith('.')),
                                 row['bytes'])
            original(path, row)
        with patch.object(self.jobs.s, 'atomic_json', checkpoint), patch.object(os, 'fsync', wraps=os.fsync) as sync:
            done = self.receive(SimpleNamespace(call=self.read), entries)
        self.assertEqual(writes, [MIB, MIB + 65536])
        self.assertLess(sync.call_count, len(entries)*14)
        self.assertTrue((self.root/'0').stat().st_mode & 0o100)
        self.assertEqual(self.receive(SimpleNamespace(call=lambda *a, **kw: self.fail('repeated file')), entries), done)

    def test_small_file_crash_during_finish_and_restart(self):
        self.entry['size'] = 4096
        original = os.replace
        def crash(src, dst, **kwargs):
            if dst == 'sample':
                raise OSError('interrupted before rename')
            original(src, dst, **kwargs)
        with patch.object(os, 'replace', crash), self.assertRaises(OSError):
            self.receive(SimpleNamespace(call=self.read))
        self.assertEqual(self.jobs.s.read_json(self.record)['state'], 'COMMITTING')
        self.assertEqual(self.jobs.s.read_json(self.file)['bytes'], 0)
        self.assertEqual(self.receive(SimpleNamespace(call=lambda *a, **kw: self.fail('repeated file'))), 4096)
        self.assertEqual((self.root/'sample').read_bytes(), bytes(4096))


if __name__ == '__main__':
    unittest.main()
