"""灰度样本与 Portal 共用节点上传记录，不需要启动 Docker。"""
import runpy
import unittest
from pathlib import Path

TESTS = Path(__file__).resolve().parent
directory = runpy.run_path(str(TESTS / 'node-friction.test.py'))
process = runpy.run_path(str(TESTS / 'gray/lib/dataset-fixture.py'))['process']


class GrayDataset(unittest.TestCase):
    setUp = directory['DirectoryContract'].setUp
    key = directory['DirectoryContract'].key

    def fixture(self, action, **args):
        return process(TESTS.parent / 'node', self.config, dict(action=action, **args))

    def test_import_is_limited_to_local_gray_without_direct(self):
        with self.assertRaises(ValueError):
            self.fixture('probe')
        self.config.update(machine='gray-node-1', directUpload={'endpoint': 'https://campus.example'})
        self.assertTrue(self.fixture('probe'))
        for action in ('get', 'chunk', 'images'):
            with self.assertRaisesRegex(ValueError, '已配置校园直传'):
                self.fixture(action)

    def test_staged_chunk_and_bulk_import_share_regular_node_state(self):
        self.config.update(machine='gray-node-1', directUpload=None)
        self.assertFalse(self.fixture('probe'))
        target = dict(dataset='digits', path='labels.csv', key=self.key())
        self.uploads.process('begin', dict(**target, totalSize=3))
        self.fixture('chunk', **target, userId=self.uploads.user, offset=0, data='YWJj')
        status = self.uploads.process('status', target)
        self.assertEqual((status['state'], status['offset']), ('UPLOADING', 3))
        self.uploads.process('finish', target)
        self.assertEqual(self.fixture('get', dataset='digits', path='labels.csv', offset=1)['data'], 'YmM=')
        image = dict(key=self.key(), path='images/sample.pgm', size=3, data='eHl6')
        self.assertEqual(self.fixture('images', dataset='digits', userId='fixture-b', images=[image]), 1)
        self.assertEqual(self.uploads.process('status', image)['state'], 'COMPLETE')
        self.assertEqual(self.files.datasets(self.config)['datasets'][0]['uploadedBy'], 'fixture-b')
        self.assertEqual(self.fixture('get', dataset='digits', path=image['path'])['data'], image['data'])


if __name__ == '__main__':
    unittest.main()
