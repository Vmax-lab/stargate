"""Run from either checkout with Python 3.10 and TMPDIR on the same volume.

Time the file loop over loopback TLS. Only the filesystem boundary and available
space use the existing test fixture. Each counted sync still calls real fsync.
"""
import importlib.util
import json
import os
import time
import tracemalloc
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

MIB = 1024**2


def fixture(name):
    spec = importlib.util.spec_from_file_location(name, Path('tests') / (name + '.test.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


files = fixture('node-friction')
tls = fixture('transfer-peer-reconnect')


def measure(delay, count, size):
    disk, lane = files.DirectoryContract(), tls.PeerReconnect()
    try:
        disk.setUp()
        lane.setUp()
        source = disk.base / 'datasets' / 'source'
        target = source.with_name('target')
        source.mkdir()
        target.mkdir()
        for index in range(count):
            with (source / str(index)).open('wb') as out:
                for offset in range(0, size, MIB):
                    out.write(bytes([(index + offset // MIB) % 251]) * min(MIB, size - offset))
        jobs = files.module('transfer-jobs').TransferJobs(SimpleNamespace(CONFIG=disk.config))
        key = disk.key()
        lane.jobs = jobs
        lane.client.ticket = jobs.prepare({'id': key, 'source': {'dataset': 'source'}})
        lane.start()
        page = lane.client.call('list', offset=0)
        assert page['nextOffset'] is None and len(page['entries']) == count
        jobs.s.atomic_json(jobs.path(key), dict(id=key, bytes=0, state='RUNNING', phase='传输文件',
                                               target={'dataset': 'target'}, actor={'userId': 'tester'}))
        uploads = files.module('data-uploads').Uploads(disk.config, 'tester', root=target)
        fsync, process = os.fsync, uploads.process
        hits = Counter()
        phase = 'body'

        def sync(fd):
            hits[phase] += 1
            if delay:
                time.sleep(delay / 1000)
            fsync(fd)

        def trace(action, args, **kwargs):
            nonlocal phase
            phase = action if action in ('begin', 'finish') else 'body'
            try:
                return process(action, args, **kwargs)
            finally:
                phase = 'body'

        with patch.object(os, 'fsync', sync), patch.object(uploads, 'process', trace):
            tracemalloc.start()
            start = time.perf_counter()
            done = jobs.receive(key, target, lane.client, page['entries'], 0, uploads)
            elapsed = time.perf_counter() - start
            peak = tracemalloc.get_traced_memory()[1]
            tracemalloc.stop()
        assert done == size * count == jobs.s.read_json(jobs.path(key))['bytes']
        for path in source.iterdir():
            with path.open('rb') as a, (target / path.name).open('rb') as b:
                for data in iter(lambda: a.read(MIB), b''):
                    assert data == b.read(MIB)
                assert not b.read(1)
        print(json.dumps(dict(delay_ms=delay, files=count, size=size, seconds=round(elapsed, 3),
                              MiB_s=round(done / MIB / elapsed, 3), fsync=dict(hits),
                              total_sync=sum(hits.values()), connections=len(lane.open),
                              both_peers_python_peak_MiB=round(peak / MIB, 2))), flush=True)
    finally:
        lane.doCleanups()
        disk.doCleanups()


if __name__ == '__main__':
    for latency in (20, 60):
        measure(latency, 1, 32 * MIB)
        measure(latency, 8, 4096)
