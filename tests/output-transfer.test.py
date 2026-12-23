"""An output transfer can have a durable offset and a live ticket across archival."""
import importlib.util
import io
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
        committed=[]
        def hook(stage,jid,detail):
            if stage=='after_prepare_before_archive_rename' and not committed:
                committed.append(True)
                self.assertEqual(lane.process('finish',{'key':self.key})['state'],'COMPLETE')
        result=self.case.collect(hook=hook)
        self.assertEqual(len(committed),1)
        # Either retried cleanly outside EX lock or deferred for next round; committed bytes are never lost.
        if result[0]['state']!='ARCHIVED':
            self.assertEqual((self.original/'progress.bin').read_bytes(),b'abcdef')
            result=self.case.collect()
        self.assertEqual(result[0]['state'],'ARCHIVED')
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

    def test_direct_upload_does_not_hold_io_lock_across_network_waits(self):
        direct=fixture.f.module('direct-upload')
        storage=self.case.storage
        stored=str(self.original)
        lane=self.uploads(self.config,'alice',root=self.original)
        lane.process('begin',self.request)
        ex_checked={'put_read':False,'put_write':False,'get_write':False}
        node=type('Node',(),{'CONFIG':{**self.config,'directUpload':{
            'bind':'127.0.0.1','port':0,'certificate':'c','privateKey':'k','allowedOrigins':[],
        }}})()
        captured={}
        class FakeServer:
            def __init__(self,addr,handler_cls):captured['handler']=handler_cls;self.socket=None
        with patch.object(direct,'ThreadingHTTPServer',FakeServer), \
             patch.object(direct.ssl,'SSLContext',return_value=type('Ctx',(),{'load_cert_chain':lambda *a:None,'wrap_socket':lambda *a,**k:None})()):
            direct.create_server(node)
        Handler=captured['handler']

        cfg=self.config
        def run_req(path,row,body=b'',check_key='put_write',read_key=None):
            class FakeRFile:
                def __init__(self,raw):self.raw=raw
                def read(self,n=-1):
                    if read_key:
                        with storage.io_lock(cfg,exclusive=True):
                            ex_checked[read_key]=True
                    return self.raw[:n] if n>=0 else self.raw
            class FakeWFile(io.BytesIO):
                def write(self,b):
                    with storage.io_lock(cfg,exclusive=True):
                        ex_checked[check_key]=True
                    return super().write(b)
            h=object.__new__(Handler)
            h.path=path
            h.headers={'Authorization':'Bearer tok','Content-Length':str(len(body))}
            h.connection=type('C',(),{'settimeout':lambda *a:None})()
            h.close_connection=False
            h.rfile=FakeRFile(body)
            h.wfile=FakeWFile()
            h.responses=[]
            h.send_response=lambda code:h.responses.append(code)
            h.send_header=lambda *a:None
            h.end_headers=lambda:None
            with patch.object(direct.DirectUploads,'authorize',return_value=row):
                h.execute()
            return h

        put_row={'action':'put','root':stored,'userId':'alice','path':'progress.bin','chunkBytes':1024}
        h_put=run_req(f'/v1/files/{self.key}/put?offset=0',put_row,body=b'abc',check_key='put_write',read_key='put_read')
        self.assertEqual(h_put.responses,[200])
        self.assertTrue(ex_checked['put_read'] and ex_checked['put_write'])
        self.assertEqual(lane.process('begin',self.request)['offset'],3)

        get_row={'action':'get','root':stored,'userId':'alice','path':'checkpoints/model','chunkBytes':1024}
        h_get=run_req(f'/v1/files/{self.key}/get?offset=0',get_row,check_key='get_write')
        self.assertEqual(h_get.responses,[200])
        self.assertTrue(ex_checked['get_write'])
        self.assertEqual(h_get.wfile.getvalue(),b'model')


if __name__=='__main__':unittest.main()
