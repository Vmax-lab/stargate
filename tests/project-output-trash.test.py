"""Project deletion carries only its finished local outputs into the shared trash."""
import fcntl,importlib.util,os,sqlite3,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

s=importlib.util.spec_from_file_location('directory_fixture',Path(__file__).with_name('node-friction.test.py'))
f=importlib.util.module_from_spec(s);s.loader.exec_module(f)


class ProjectOutputTrash(unittest.TestCase):
    key=f.DirectoryContract.key

    def setUp(self):
        f.DirectoryContract.setUp(self)
        self.root=Path(self.config['root']);self.jobs=self.root/'jobs';self.jobs.mkdir(mode=0o700)
        (self.root/'outputs').mkdir(mode=0o700)
        self.config['database']=str(self.root/'gpuq.sqlite')
        with sqlite3.connect(self.config['database']) as db:
            db.execute('CREATE TABLE jobs (submit_key TEXT PRIMARY KEY,state TEXT)')
        self.purge=f.module('project-purge')
        self.ops=f.module('project-ops').ProjectOperations(SimpleNamespace(CONFIG=self.config,ROOT=self.root))
        self.ops.store.create('alice','demo');self.ops.store.create('alice','other');self.ops.store.create('bob','demo')

    def job(self,state='SUCCEEDED',owner='alice',project='demo'):
        jid=self.key();record={'id':jid,'userId':'submitter','ownerId':owner}
        if project is not None:record['project']=project
        self.trash.s.atomic_json(self.jobs/(jid+'.json'),record)
        if state is not None:
            with sqlite3.connect(self.config['database']) as db:db.execute('INSERT INTO jobs VALUES (?,?)',(jid,state))
        path=self.root/'outputs'/jid;path.mkdir(mode=0o700);(path/'result.txt').write_bytes(b'result')
        return jid,path

    def delete(self,operation='projects.retire',key=None):
        return self.ops.process(operation,{'ownerId':'alice','userId':'bob','project':'demo','key':key or self.key(),'actor':{'userId':'bob'}})

    def test_delete_and_retire_trash_only_matching_finished_jobs(self):
        finished=[self.job(state) for state in ('SUCCEEDED','FAILED','CANCELED','LOST')]
        untouched=[self.job(state) for state in ('PENDING','STARTING','RUNNING','PREEMPTING',None)]
        untouched.extend((self.job(owner='bob'),self.job(project='other'),self.job(project=None)))
        row=self.delete();self.assertTrue(all(not path.exists() for _,path in finished))
        self.assertEqual(set(row['outputJobs']),{jid for jid,_ in finished})
        self.assertFalse(self.ops.store.path.joinpath('alice/demo').exists())
        for jid,path in finished:
            self.assertFalse(path.exists());child=self.trash.find(self.trash.output_key(row['key'],jid))[1]
            self.assertEqual(child['kind'],'output');self.assertEqual(child['actor'],{'userId':'bob'})
            self.assertEqual(child['projectTrashKey'],row['key']);self.assertEqual(child['retainUntil'],row['retainUntil'])
        self.assertTrue(all(path.exists() for _,path in untouched))
        self.ops.process('projects.retire.restore',{'key':row['key'],'actor':{'userId':'carol'}})
        self.assertTrue(all((path/'result.txt').read_bytes()==b'result' for _,path in finished))
        self.ops.store._project('alice','demo')
        again=self.delete('projects.delete');self.assertEqual(set(again['outputJobs']),{jid for jid,_ in finished})

    def test_original_key_retry_keeps_the_original_output_set_and_expiry(self):
        jid,path=self.job();pending,pending_path=self.job('PENDING');row=self.delete()
        with sqlite3.connect(self.config['database']) as db:db.execute('UPDATE jobs SET state=? WHERE submit_key=?',('SUCCEEDED',pending))
        replay=self.delete(key=row['key'])
        self.assertEqual(replay,row);self.assertTrue(pending_path.exists())
        self.assertEqual(len(self.trash.listing()['items']),2)
        self.trash.restore({'key':row['key']})
        self.assertTrue(path.exists());self.delete(key=row['key']);self.assertTrue(path.exists())

    def test_restore_finishes_a_delete_interrupted_after_moving_the_project(self):
        jid,path=self.job();key=self.key();ops_module=f.module('project-ops');old_module=ops_module.module
        # Interrupt only the output moves, after the project's journal and rename are durable.
        with patch.object(ops_module,'module',side_effect=lambda name:self.purge if name=='project-purge' else old_module(name)):
            ops=ops_module.ProjectOperations(SimpleNamespace(CONFIG=self.config,ROOT=self.root))
            with patch.object(self.purge.Trash,'trash_outputs',side_effect=OSError('interrupted')):
                with self.assertRaises(OSError):ops.process('projects.delete',{'userId':'alice','project':'demo','key':key})
        self.assertTrue(path.exists());self.assertFalse(self.ops.store.path.joinpath('alice/demo').exists())
        self.trash.restore({'key':key,'actor':{'userId':'bob'}})
        self.assertEqual((path/'result.txt').read_bytes(),b'result')
        self.assertEqual(self.trash.find(self.trash.output_key(key,jid))[1]['state'],'RESTORED')

    def test_restore_retry_resumes_children_after_parent_was_already_restored(self):
        jid,path=self.job();row=self.delete();child=self.trash.output_key(row['key'],jid)
        restore=self.trash.restore
        def interrupted(args):
            if args['key']==child:raise OSError('interrupted')
            return restore(args)
        with patch.object(self.trash,'restore',side_effect=interrupted):
            with self.assertRaises(OSError):restore({'key':row['key']})
        self.assertEqual(self.trash.find(row['key'])[1]['state'],'RESTORED');self.assertFalse(path.exists())
        restore({'key':row['key']});self.assertTrue(path.exists())

    def test_admin_purge_and_expiry_remove_project_and_child_payloads(self):
        for automatic in (False,True):
            with self.subTest(automatic=automatic):
                self.ops.store.create('alice','demo');jid,path=self.job();row=self.delete()
                child=self.trash.output_key(row['key'],jid)
                if automatic:
                    with patch('time.time',return_value=row['retainUntil']+1):self.trash.collect()
                else:self.trash.purge({'key':row['key'],'actor':{'userId':'admin','isAdmin':True}})
                for key in (row['key'],child):
                    folder,item=self.trash.find(key);self.assertEqual(item['state'],'PURGED');self.assertFalse((folder/(key+'.data')).exists())

    def _assert_clean_chinese_message(self,message):
        self.assertNotIn(str(self.base),message)
        self.assertNotIn('/',message)
        for token in ('Errno','PermissionError','FileNotFoundError','OSError','Traceback','JSONDecodeError'):
            self.assertNotIn(token,message)

    def test_stuck_and_unreadable_trash_records_do_not_break_listing_and_give_clear_errors(self):
        jid,job_dir=self.job()
        source=job_dir/'source';source.mkdir(mode=0o755);(source/'file.txt').write_bytes(b'keep')
        os.chmod(source,0o555)
        self.addCleanup(lambda:os.chmod(source,0o700) if source.exists() else None)
        stuck_key=self.key()
        with self.assertRaises(PermissionError):
            self.trash.delete(source,stuck_key,'output',{'userId':'alice'},jobId=jid,path='source',
                              originalPathDisplay='/outputs/source',retainUntil=0)
        trash_dir=self.root/'.trash'
        self.assertTrue((trash_dir/(stuck_key+'.json')).is_file())
        self.assertTrue((trash_dir/(stuck_key+'.lock')).is_file())
        self.assertFalse((trash_dir/(stuck_key+'.data')).exists())
        self.assertTrue(source.exists())

        # A normal trashed output record beside the stuck one.
        normal_file=job_dir/'ok.txt';normal_file.write_bytes(b'ok')
        normal_key=self.key()
        self.trash.delete(normal_file,normal_key,'output',{'userId':'bob'},jobId=jid,path='ok.txt')

        # Unreadable/corrupt/invalid JSON records plus a stray non-UUID json (ignored).
        corrupt_key=self.key();(trash_dir/(corrupt_key+'.json')).write_text('{not-json')
        invalid_key=self.key();(trash_dir/(invalid_key+'.json')).write_text('{"kind":"output"}')
        unreadable_key=self.key();unreadable_file=trash_dir/(unreadable_key+'.json')
        unreadable_file.write_text('{"state":"TRASHED"}');os.chmod(unreadable_file,0)
        self.addCleanup(lambda:os.chmod(unreadable_file,0o600) if unreadable_file.exists() else None)
        (trash_dir/'not-a-uuid.json').write_text('{ignored')

        # A MOVING record whose original disappeared and one with an out-of-root path.
        missing_key=self.key()
        self.trash.s.atomic_json(trash_dir/(missing_key+'.json'),{'key':missing_key,'kind':'output','state':'MOVING','originalPath':str(self.root/'outputs'/jid/'gone')})
        outside_key=self.key()
        self.trash.s.atomic_json(trash_dir/(outside_key+'.json'),{'key':outside_key,'kind':'output','state':'MOVING','originalPath':'/etc/passwd'})

        items={row['key']:row for row in self.ops.process('projects.retire.list',{'userId':'alice'})['items']}
        self.assertEqual(set(items),{stuck_key,normal_key,corrupt_key,invalid_key,unreadable_key,missing_key,outside_key})
        self.assertEqual(items[normal_key]['state'],'TRASHED')

        for key in (stuck_key,corrupt_key,invalid_key,unreadable_key,missing_key,outside_key):
            self.assertEqual(items[key]['state'],'STUCK',key)
            self.assertTrue(items[key].get('error'),key)
            self._assert_clean_chinese_message(items[key]['error'])
        self.assertIn('权限不足',items[stuck_key]['error'])
        self.assertIn('不存在',items[missing_key]['error'])
        self.assertIn('路径无效',items[outside_key]['error'])
        # On-disk record remains MOVING so fixing permissions lets listing/ops finish it later.
        self.assertEqual(self.trash.s.read_json(trash_dir/(stuck_key+'.json'))['state'],'MOVING')

        # Restoring or purging stuck/unreadable records yields clear Chinese ValueErrors, not raw Python exceptions.
        admin={'userId':'admin','isAdmin':True}
        for key in (stuck_key,corrupt_key,invalid_key,unreadable_key):
            with self.assertRaises(ValueError) as caught:
                self.trash.restore({'key':key,'actor':{'userId':'carol'}})
            self.assertIn('无法恢复',str(caught.exception))
            self._assert_clean_chinese_message(str(caught.exception))
            with self.assertRaises(ValueError) as caught:
                self.trash.purge({'key':key,'actor':admin})
            self.assertIn('无法彻底清除',str(caught.exception))
            self._assert_clean_chinese_message(str(caught.exception))

        # Non-admin purge still fails on permission check first.
        with self.assertRaisesRegex(ValueError,'管理员'):
            self.trash.purge({'key':stuck_key,'actor':{'userId':'bob','isAdmin':False}})

        # Status on an unreadable record returns STUCK without raw exception.
        status=self.ops.process('projects.retire.status',{'key':corrupt_key,'userId':'alice'})
        self.assertEqual(status['state'],'STUCK');self._assert_clean_chinese_message(status['error'])

        # collect() skips stuck/unreadable entries and still purges expired normal records.
        expired_file=job_dir/'expired.txt';expired_file.write_bytes(b'old')
        expired_key=self.key()
        self.trash.delete(expired_file,expired_key,'output',{'userId':'bob'},jobId=jid,path='expired.txt',retainUntil=0)
        collected={row['key']:row for row in self.trash.collect()}
        self.assertEqual(collected[expired_key]['state'],'PURGED')
        self.assertNotIn(normal_key,collected)
        self.assertEqual(collected[stuck_key]['state'],'STUCK')
        self.assertEqual(collected[corrupt_key]['state'],'STUCK')

        # projects.retire.empty purges normal records while keeping stuck entries marked STUCK.
        emptied={row['key']:row for row in self.ops.process('projects.retire.empty',{'userId':'admin','actor':admin})['items']}
        self.assertEqual(emptied[normal_key]['state'],'PURGED')
        self.assertEqual(emptied[stuck_key]['state'],'STUCK')

        # Once directory write permission is restored, the stuck record completes its move normally.
        os.chmod(source,0o700)
        recovered={row['key']:row for row in self.trash.listing()['items']}
        self.assertEqual(recovered[stuck_key]['state'],'TRASHED')
        self.assertTrue((trash_dir/(stuck_key+'.data')).is_dir())
        self.assertFalse(source.exists())

    def test_stuck_restore_on_readonly_payload_and_edge_states(self):
        jid,job_dir=self.job()
        folder=job_dir/'ro';folder.mkdir(mode=0o700);(folder/'a').write_bytes(b'1')
        key=self.key()
        self.trash.delete(folder,key,'output',{'userId':'alice'},jobId=jid,path='ro')
        payload=self.root/'.trash'/(key+'.data')
        os.chmod(payload,0o555)
        self.addCleanup(lambda:os.chmod(payload,0o700) if payload.exists() else None)
        with self.assertRaises(ValueError) as caught:
            self.trash.restore({'key':key,'actor':{'userId':'alice'}})
        self.assertIn('无法恢复',str(caught.exception))
        self._assert_clean_chinese_message(str(caught.exception))
        os.chmod(payload,0o700)
        self.assertEqual(self.trash.restore({'key':key,'actor':{'userId':'alice'}})['state'],'RESTORED')

        # TRASHED record without retainUntil is neither restored nor auto-purged.
        no_ret_key=self.key();trash_dir=self.root/'.trash'
        self.trash.s.atomic_json(trash_dir/(no_ret_key+'.json'),{'key':no_ret_key,'kind':'output','state':'TRASHED','originalPath':str(job_dir/'x')})
        (trash_dir/(no_ret_key+'.data')).write_bytes(b'x')
        with self.assertRaisesRegex(ValueError,'有效期'):
            self.trash.restore({'key':no_ret_key,'actor':{'userId':'alice'}})
        self.assertEqual(self.trash.purge({'key':no_ret_key},automatic=True)['state'],'TRASHED')
        self.assertEqual([r for r in self.trash.collect() if r['key']==no_ret_key],[])

        # Pre-existing STUCK state on disk (with unsafe path in error) is sanitized on list/restore/purge.
        preset_key=self.key()
        self.trash.s.atomic_json(trash_dir/(preset_key+'.json'),{'key':preset_key,'kind':'output','state':'STUCK','error':'/secret/abs/path'})
        listed={r['key']:r for r in self.trash.listing()['items']}
        self._assert_clean_chinese_message(listed[preset_key]['error'])
        admin={'userId':'admin','isAdmin':True}
        for action in ('restore','purge'):
            with self.assertRaises(ValueError) as caught:
                getattr(self.trash,action)({'key':preset_key,'actor':admin})
            self._assert_clean_chinese_message(str(caught.exception))

        # Busy lock on a MOVING record becomes STUCK in listing instead of failing the whole list.
        busy_dir=job_dir/'busy';busy_dir.mkdir(mode=0o700);busy_key=self.key()
        self.trash.s.atomic_json(trash_dir/(busy_key+'.json'),{'key':busy_key,'kind':'output','state':'MOVING','originalPath':str(busy_dir)})
        lock_fd=os.open(trash_dir/(busy_key+'.lock'),os.O_RDWR|os.O_CREAT,0o600)
        self.addCleanup(os.close,lock_fd)
        fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        with patch.object(self.trash.s,'PROJECT_LOCK_WAIT_SECONDS',0.01):
            busy_items={r['key']:r for r in self.trash.listing()['items']}
        self.assertEqual(busy_items[busy_key]['state'],'STUCK')
        self.assertIn('正忙',busy_items[busy_key]['error'])
        self._assert_clean_chinese_message(busy_items[busy_key]['error'])

        # Non-admin empty is rejected even when stuck entries exist.
        with self.assertRaisesRegex(ValueError,'管理员'):
            self.ops.process('projects.retire.empty',{'userId':'bob','actor':{'userId':'bob','isAdmin':False}})


if __name__=='__main__':unittest.main()
