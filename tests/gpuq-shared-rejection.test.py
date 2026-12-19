"""A fixed shared-memory refusal is terminal. Lost replies and busy cards are not."""
from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


def fixture(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.test.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


S = fixture('gpuq-server-cap')
N = fixture('project-security')
from gpuq import cli
from gpuq.rpc import ApiError, _RequestHandler


def cli_submit(config, raw, error, **changes):
    request = Mock()
    _RequestHandler._response(SimpleNamespace(request=request), raw['submit_key'], error=error)
    response = json.loads(request.sendall.call_args.args[0])
    response.update(changes)
    output = io.StringIO()
    with patch.object(cli, 'prepare_submission', return_value=(config, raw)), \
            patch('gpuq.protocol.socket.socket') as socket, redirect_stdout(output):
        socket.return_value.recv.return_value = (json.dumps(response) + '\n').encode()
        code = cli.main(['--json', 'submit', '-g', '1', '--', 'true'])
    return SimpleNamespace(returncode=code, stdout=output.getvalue(), stderr='')


class SharedLimit(unittest.TestCase):
    setUp = S.ServerCap.setUp
    pool = S.ServerCap.pool
    raw = S.ServerCap.raw

    def snapshot(self, total=24576, used=0):
        self.c = self.coordinator
        self.c._snapshot = tuple(S.F.GpuDevice(i, uid, total, used, total-used, 0, ())
                                 for i, uid in enumerate(self.config.managed_gpu_uuids))
        self.c._idle_counts = {d.uuid: 2 for d in self.c._snapshot}

    def request(self, mib):
        return self.raw(placement='pinned', requested_gpu_uuids=['GPU-0'], share_gpu=True,
                        vram_mb=mib, preempt_idle_only=False)

    def test_hard_limit_and_json_refusal_before_insert(self):
        for mib in (24481, 24449):
            raw = self.request(mib)
            with self.assertRaises(ApiError) as caught:
                self.c.handle_api('submit', raw)
            self.assertEqual(caught.exception.code, 'BAD_SUBMISSION')
            reply = cli_submit(self.config, raw, caught.exception)
            self.assertEqual(reply.returncode, 2)
            self.assertEqual(json.loads(reply.stdout)['rejection'], {'code': 'SHARED_VRAM_LIMIT', 'limit_mib': 24448})
            self.assertNotIn('retry', reply.stdout)
            self.assertIsNone(self.store.get_job_by_submit_key(raw['submit_key']))
        self.assertEqual(self.store.list_attempts(), [])
        self.assertEqual(self.store.list_leases(), [])

    def test_busy_card_can_admit_boundary_and_existing_key_survives_lower_capacity(self):
        self.snapshot(used=24000)
        raw = self.request(24448)
        accepted = self.c.handle_api('submit', raw)
        self.assertEqual(accepted['state'], 'PENDING')
        self.snapshot(total=24000)
        self.assertEqual(self.c.handle_api('submit', raw)['job_id'], accepted['job_id'])
        with self.assertRaises(ApiError) as conflict:
            self.c.handle_api('submit', dict(raw, vram_mb=24481))
        self.assertIsNone(conflict.exception.rejection)

    def test_unrelated_errors_and_inconsistent_responses_cannot_confirm_refusal(self):
        raw = self.request(24481)
        refusal = {'code': 'SHARED_VRAM_LIMIT', 'limit_mib': 24448}
        for error, changed in [(ApiError('BAD_SUBMISSION', 'key conflict'), {}),
                               (ApiError('BUSY', 'busy', rejection=refusal), {}),
                               (ApiError('BAD_SUBMISSION', 'limit', rejection=refusal), {'ok': None}),
                               (ApiError('BAD_SUBMISSION', 'limit', rejection=refusal), {'request_id': 'other'}),
                               (ApiError('BAD_SUBMISSION', 'limit', rejection=refusal), {'result': {'job_id': 'existing'}})]:
            reply = cli_submit(self.config, raw, error, **changed)
            self.assertEqual(reply.returncode, 2)
            self.assertNotIn('rejection', json.loads(reply.stdout))


class NodeRefusal(unittest.TestCase):
    key = N.ProjectContract.key

    def setUp(self):
        N.ProjectContract.setUp(self)
        self.node = N.ProjectContract.node(self)
        affinity = patch('os.sched_getaffinity', return_value={0, 1}, create=True)
        affinity.start()
        self.addCleanup(affinity.stop)
        self.job = dict(id=self.key(), userId='member', project='demo', cards=1, argv=['true'],
                        placement=dict(gpuIndices=[0], vramMiB=24481, shared=True, hami=False))
        self.folder = self.node.module('project-store').private_dir(self.node.ROOT/'jobs', create=True)
        self.node.atomic_json(self.folder/(self.job['id']+'.json'), self.job)

    def response(self, limit=24448, **extra):
        value = {'ok': False, 'rejection': {'code': 'SHARED_VRAM_LIMIT', 'limit_mib': limit}, **extra}
        return SimpleNamespace(returncode=2, stdout=json.dumps(value), stderr='')

    def test_rejection_is_durable_after_lost_reply(self):
        with patch.object(self.node.subprocess, 'run', return_value=self.response()) as submit:
            first = self.node.job_operation('sync', {'job': self.job})
            self.assertEqual(first['state'], 'FAILED')
            self.assertTrue(first['notSubmitted'])
            self.assertEqual(first['failureCode'], 'SHARED_VRAM_LIMIT')
            self.assertRegex(first['error'], 'GPU 0.*24481 MiB.*24448 MiB.*调低')
            for op in ('watch', 'diagnostics', 'sync'):
                self.assertEqual(self.node.job_operation(op, {'job': self.job}), first)
            submit.assert_called_once()
            self.assertIsNone(self.node.native(self.job))

    def test_observed_native_run_wins_over_a_stale_refusal(self):
        self.node.atomic_json(self.folder/(self.job['id']+'.rejected.json'),
                              dict(state='FAILED', notSubmitted=True, failureCode='SHARED_VRAM_LIMIT'))
        native_id = 'J000000000001'
        with sqlite3.connect(self.node.CONFIG['database']) as db:
            db.execute('INSERT INTO jobs VALUES(?,?)', (native_id, self.job['id']))
        with patch.object(self.node, 'gpu', return_value={'job': {'state': 'RUNNING'}}) as gpu:
            value = self.node.job_operation('watch', {'job': self.job})
            gpu.assert_called_once_with('show', native_id)
        self.assertEqual(value['nodeJobId'], native_id)
        self.assertEqual(value['state'], 'RUNNING')
        self.assertNotIn('notSubmitted', value)

    def test_executor_arguments_through_cli_rpc_and_back_close_unstarted_terminal(self):
        server = SharedLimit()
        self.addCleanup(server.doCleanups)
        server.setUp()
        self.job['interactive'] = True
        self.node.atomic_json(self.folder/(self.job['id']+'.json'), self.job)
        self.node.CONFIG['database'] = str(server.config.db_path)

        def invoke(argv, **options):
            output = io.StringIO()
            with patch.object(cli.Config, 'from_json', return_value=server.config), \
                    patch('gpuq.backends.NvidiaSmiProvider.snapshot', return_value=server.c._snapshot), \
                    patch('gpuq.protocol.socket.socket') as client, redirect_stdout(output):
                def submit(wire):
                    request = json.loads(wire)
                    self.assertEqual(request['request_id'], self.job['id'])
                    self.assertEqual(request['args']['vram_mb'], 24481)
                    with self.assertRaises(ApiError) as caught:
                        server.c.handle_api(request['op'], request['args'])
                    peer = Mock()
                    _RequestHandler._response(SimpleNamespace(request=peer), request['request_id'], error=caught.exception)
                    client.return_value.recv.return_value = peer.sendall.call_args.args[0]
                client.return_value.sendall.side_effect = submit
                code = cli.main(argv[1:])
            return SimpleNamespace(returncode=code, stdout=output.getvalue(), stderr='')

        with patch.object(self.node.subprocess, 'run', side_effect=invoke) as submit:
            result = self.node.job_operation('sync', {'job': self.job})
            self.assertEqual(result['failureCode'], 'SHARED_VRAM_LIMIT')
            self.assertFalse(self.node.terminal_alive(self.node.ROOT/'terminals', self.job['id']))
            self.assertIsNone(self.node.native(self.job))
            self.assertEqual(server.store.list_leases(), [])
            submit.assert_called_once()

    def test_partial_output_or_unrelated_errors_never_create_a_refusal(self):
        for reply in [self.response(True), self.response(-1), self.response(24481), self.response(ok=True),
                      self.response(job_id='existing'), self.response(rejection=None),
                      SimpleNamespace(returncode=2, stdout='{', stderr='SHARED_VRAM_LIMIT')]:
            with patch.object(self.node.subprocess, 'run', return_value=reply), self.assertRaises(ValueError):
                self.node.job_operation('sync', {'job': self.job})
            self.assertEqual(self.node.job_operation('watch', {'job': self.job})['schedulerState'], 'NOT_SUBMITTED')
            self.assertFalse(list(self.folder.glob('*.rejected.json')))


if __name__ == '__main__':
    unittest.main()
