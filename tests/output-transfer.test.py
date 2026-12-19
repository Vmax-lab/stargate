"""An output transfer can have a durable offset and a live ticket across archival."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('archive_fixture',Path(__file__).with_name('output-archive.test.py'))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)


class OutputTransfer(unittest.TestCase):
    def setUp(self):
        self.case=fixture.OutputArchive()
        self.addCleanup(self.case.doCleanups)
        self.case.setUp()
        self.jid,self.original=self.case.job()
        self.uploads=fixture.f.module('data-uploads').Uploads
        self.config=self.case.config
        self.key=self.case.key()
        self.request={'key':self.key,'path':'progress.bin','totalSize':6}
        self.files=fixture.f.module('local-data')

    def test_issued_ticket_follows_move_and_blocks_switch_during_io(self):
        stored=str(self.original)
        with self.files.transfer_root(self.config,stored) as root:
            self.assertEqual(self.case.collect()[0]['state'],'BUSY')
            first=(root/'checkpoints/model').read_bytes()[:2]
        self.assertEqual(self.case.collect()[0]['state'],'ARCHIVED')
        with self.files.transfer_root(self.config,stored) as root:
            self.assertEqual(root,self.case.cold(self.jid))
            self.assertEqual(first+(root/'checkpoints/model').read_bytes()[2:],b'model')

    def test_write_between_copy_and_switch_preserves_committed_change(self):
        lane=self.uploads(self.config,'alice',root=self.original)
        lane.process('begin',self.request)
        lane.write_request(self.key,0,b'abcdef')
        real=self.case.archive.schedule
        calls=[]
        def after_copy(config):
            calls.append(True)
            if len(calls)==2:
                self.assertEqual(lane.process('finish',{'key':self.key})['state'],'COMPLETE')
            return real(config)
        with patch.object(self.case.archive,'schedule',side_effect=after_copy):
            result=self.case.collect()
        self.assertEqual(len(calls),2)
        self.assertNotEqual(result[0]['state'],'ARCHIVED')
        self.assertEqual((self.original/'progress.bin').read_bytes(),b'abcdef')
        self.assertEqual(self.case.collect()[0]['state'],'ARCHIVED')
        self.assertEqual((self.case.read(self.jid)/'progress.bin').read_bytes(),b'abcdef')

    def test_resume_original_upload_id_on_new_volume(self):
        lane=self.uploads(self.config,'alice',root=self.original)
        lane.process('begin',self.request)
        self.assertEqual(lane.write_request(self.key,0,b'abc')['offset'],3)
        self.assertEqual(self.case.collect()[0]['state'],'ARCHIVED')
        resumed=self.uploads(self.config,'alice',root=self.case.read(self.jid))
        self.assertEqual(resumed.process('begin',self.request)['offset'],3)
        self.assertEqual(resumed.write_request(self.key,3,b'def')['offset'],6)
        self.assertEqual(resumed.process('finish',{'key':self.key})['state'],'COMPLETE')
        self.assertEqual((self.case.read(self.jid)/'progress.bin').read_bytes(),b'abcdef')
        with self.assertRaises(ValueError):
            resumed.process('begin',{**self.request,'path':'unrelated.bin'})


if __name__=='__main__':unittest.main()
