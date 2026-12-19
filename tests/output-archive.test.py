"""Isolated installation and OCI checks plus temporary output and recovery fixtures."""
import importlib.util
import os
from pathlib import Path
import sqlite3
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec=importlib.util.spec_from_file_location('fixture',Path(__file__).with_name('project-output-trash.test.py'))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
f=fixture.f


class ArchiveStartup(unittest.TestCase):
    """No mounts or privileged installer actions are needed for these cases."""
    def setUp(self):
        self.hot=Path('/work/state')
        self.datasets=Path('/bulk/datasets')
        self.archive=self.datasets.with_name('datasets-outputs')
        self.config=dict(root=str(self.hot),workspacesRoot='/work/projects',
                         datasetsRoot=str(self.datasets),dataMountPoints=['/work','/bulk'])

    def test_install_prepares_only_a_safe_dual_disk_sibling(self):
        spec=importlib.util.spec_from_file_location('install',f.ROOT/'deploy/node/install.py')
        install=importlib.util.module_from_spec(spec);spec.loader.exec_module(install)
        host=object.__new__(install.Installer)
        host.config=dict(profiles={'test':self.config},dataMountPoints=self.config['dataMountPoints'])
        host.directory=Mock()
        # Stop before packaging. No account lookup or system commands.
        host.quota_ranges=Mock(side_effect=StopIteration)
        for case in ('two','one','mount','redirect','inbox','foreign-parent'):
            with self.subTest(case=case):
                host.directory.reset_mock()
                self.config['datasetsRoot']='/bulk' if case=='mount' else str(self.datasets)
                inbox=self.archive if case=='inbox' else None
                def info(path,*args,**kwargs):
                    if case=='foreign-parent' and path==self.datasets.parent:return SimpleNamespace(st_dev=3)
                    return SimpleNamespace(st_dev=1 if path==self.hot or case=='one' else 2)
                with patch.object(install,'data_path',side_effect=lambda path,mounts:Path(path)), \
                     patch.object(host,'inbox_for_profile',return_value=inbox), \
                     patch.object(Path,'resolve',lambda path,**kwargs:path),patch.object(Path,'stat',info), \
                     patch('os.path.lexists',return_value=case=='redirect'),self.assertRaises(StopIteration):
                    host.stage(None)
                made=[call.args[0] for call in host.directory.call_args_list]
                self.assertEqual(made.count(self.archive/'projects'),int(case=='two'))
                self.assertEqual(made.count(self.archive),int(case=='inbox'))
                self.assertFalse(any(p.is_relative_to('/bulk-outputs') for p in made))

    def test_default_job_and_terminal_do_not_require_archive_creation(self):
        oci=f.module('personal-oci');storage=f.module('output-store')
        spec=dict(userId='alice',project='demo')
        owner=Mock();control=Mock(prepare=lambda *args:([],[]))
        self.config['archiveOutputs']=False
        def start(terminal):
            oci.run_project(self.config,spec,{'code':'code'},terminal,[],1,{'home':2,'output':3},[])
            return [target for _,target,_ in owner.execute.call_args.args[4]]
        with patch.object(oci,'PersonalOCI',return_value=owner), \
             patch.object(oci,'module',side_effect=lambda name:storage if name=='output-store' else control), \
             patch.object(storage,'content') as history,patch.object(storage.d,'open_directory',return_value=10), \
             patch('os.open',return_value=9),patch('os.close'),patch('sys.stderr') as warning:
            for terminal in (False,True):
                with self.subTest(terminal=terminal):
                    history.side_effect=[None,self.archive/'projects',PermissionError('unavailable')]
                    destinations=start(terminal)
                    history.assert_called_with(self.config)
                    self.assertIn('/job-outputs',destinations)
                    self.assertNotIn('/job-archive',destinations)
                    self.assertIn('/job-archive',start(terminal))
                    self.assertNotIn('/job-archive',start(terminal))
                    self.assertTrue(warning.write.called)
            spec['outputStorage']='archive'
            history.side_effect=PermissionError('unavailable')
            with self.assertRaisesRegex(ValueError,'归档'):start(False)

    def test_explicit_dual_disk_request_at_mount_root_never_falls_back(self):
        storage=f.module('output-store')
        self.config['datasetsRoot']='/bulk'
        entry=self.hot/'outputs'/f.DirectoryContract.key(self)
        with patch('os.path.lexists',return_value=False),patch.object(storage.d,'root',side_effect=lambda cfg,key:Path(cfg[key])), \
             patch.object(storage.d,'data_mount_points',return_value=[Path('/work'),Path('/bulk')]), \
             patch.object(storage,'separate',return_value=True),self.assertRaisesRegex(ValueError,'归档'):
            storage.direct(self.config,entry,'alice','demo')


class OutputArchive(unittest.TestCase):
    key=f.DirectoryContract.key
    delete=fixture.ProjectOutputTrash.delete

    def setUp(self):
        fixture.ProjectOutputTrash.setUp(self)
        self.config['archiveOutputs']=True
        self.archive=f.module('output-archive')
        self.storage=self.archive.store
        self.store=self.ops.store
        self.base_archive=self.base/'datasets-outputs'
        self.quota=self.start(patch('fcntl.ioctl',return_value=0))
        self.disks=self.start(patch('pathlib.Path.stat',autospec=True,side_effect=self.stat))
        self.start(patch.object(self.archive.shutil,'disk_usage',return_value=type('Disk',(),dict(total=100,used=50))))
        with sqlite3.connect(self.config['database']) as db:
            db.execute('ALTER TABLE jobs ADD COLUMN finished_at REAL')

    real_stat=staticmethod(Path.stat)

    def stat(self,path,*args,**kwargs):
        value=self.real_stat(path,*args,**kwargs)
        if path==self.root:
            fields=list(value);fields[2]+=1;value=os.stat_result(fields)
        return value

    def start(self,p):
        self.addCleanup(p.stop);return p.start()

    def job(self,owner='alice',state='SUCCEEDED',days=8,content=b'model'):
        jid=self.key()
        self.trash.s.atomic_json(self.jobs/(jid+'.json'),dict(id=jid,userId='submitter',ownerId=owner,project='demo'))
        with sqlite3.connect(self.config['database']) as db:
            db.execute('INSERT INTO jobs VALUES (?,?,?)',(jid,state,time.time()-days*86400))
        path=self.root/'outputs'/jid
        path.mkdir(mode=0o700)
        (path/'checkpoints').mkdir()
        (path/'checkpoints/model').write_bytes(content)
        return jid,path

    def collect(self):return self.archive.collect(self.config)
    def read(self,jid):return self.store.workspace_output('','',jobid=jid,create=False)
    def cold(self,jid,owner='alice'):return self.base_archive/'projects'/owner/'demo'/jid

    def foreign_disk(self,path):
        inode=path.stat().st_ino
        original=os.fstat
        def mounted(fd):
            info=original(fd)
            if info.st_ino!=inode:return info
            fields=list(info);fields[2]+=2
            return os.stat_result(fields)
        return patch('os.fstat',mounted)

    def test_direct_retry_recovers_empty_directory_on_either_side_of_publication(self):
        publish=Path.symlink_to
        for after in (False,True):
            with self.subTest(after=after):
                jid=self.key();entry=self.root/'outputs'/jid
                self.trash.s.atomic_json(self.jobs/(jid+'.json'),dict(ownerId='alice',project='demo'))
                def interrupted(link,destination):
                    if after:publish(link,destination)
                    raise OSError('interrupted')
                with patch.object(Path,'symlink_to',interrupted),self.assertRaisesRegex(ValueError,'归档盘'):
                    self.store.workspace_output('alice','demo',jobid=jid,archive=True)
                self.assertEqual(entry.is_symlink(),after)
                self.assertTrue(self.cold(jid).is_dir())
                inode=self.cold(jid).stat().st_ino
                path=self.store.workspace_output('alice','demo',jobid=jid,archive=True)
                self.assertEqual(path.stat().st_ino,inode)
                (path/'model').write_bytes(b'keep')
                self.assertEqual(self.store.workspace_output('alice','demo',jobid=jid,archive=True),path)
                self.assertEqual((self.read(jid)/'model').read_bytes(),b'keep')

    def test_direct_conflict_keeps_unpublished_files_and_existing_working_copy(self):
        jid=self.key()
        path=self.storage.target(self.config,'alice','demo',jid,create=True)
        (path/'model').write_bytes(b'keep')
        with self.assertRaisesRegex(ValueError,'已有内容'):
            self.store.workspace_output('alice','demo',jobid=jid,archive=True)
        self.assertFalse(os.path.lexists(self.root/'outputs'/jid))
        self.assertEqual((path/'model').read_bytes(),b'keep')
        hot,entry=self.job()
        with self.assertRaisesRegex(ValueError,'工作盘'):
            self.store.workspace_output('alice','demo',jobid=hot,archive=True)
        self.assertEqual((entry/'checkpoints/model').read_bytes(),b'model')
        self.assertFalse(self.cold(hot).exists())
        self.disks.side_effect=self.real_stat
        self.assertEqual(self.store.workspace_output('alice','demo',jobid=hot,archive=True),entry)

    def test_foreign_archive_subdirectory_cannot_publish_or_receive_output(self):
        jid=self.key()
        path=self.storage.target(self.config,'alice','demo',jid,create=True)
        for folder in (self.base_archive,self.base_archive/'projects',path.parent.parent,path.parent,path):
            with self.subTest(folder=folder.name),self.foreign_disk(folder):
                with self.assertRaises(ValueError):
                    self.store.workspace_output('alice','demo',jobid=jid,archive=True)
                self.assertFalse(os.path.lexists(self.root/'outputs'/jid))
        self.assertEqual(list(path.iterdir()),[])
        self.assertEqual(self.store.workspace_output('alice','demo',jobid=jid,archive=True),path)

    def test_foreign_staging_never_cleans_a_partial_copy_or_moves_the_source(self):
        jid,entry=self.job()
        projects=self.storage.content(self.config,True)
        switches=self.root/'.output-switch';switches.mkdir(mode=0o700)
        incoming=self.base_archive/'.incoming';incoming.mkdir(mode=0o700)
        pending=incoming/jid;pending.mkdir(mode=0o700)
        (pending/'checkpoints').mkdir()
        partial=pending/'checkpoints/model';partial.write_bytes(b'mo')
        for folder in (projects,incoming,pending,switches):
            with self.subTest(folder=folder.name),self.foreign_disk(folder),patch.object(self.archive.shutil,'rmtree') as remove:
                self.assertEqual([row['state'] for row in self.collect()],['CHECK' if folder==switches else 'DEFERRED'])
                remove.assert_not_called()
                self.assertEqual(partial.read_bytes(),b'mo')
                self.assertEqual(self.read(jid),entry)
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')

    def test_recovery_keeps_private_copy_when_either_device_changes(self):
        jid,_=self.job()
        with patch.object(self.archive,'sync',side_effect=OSError('stopped after exchange')):
            self.assertEqual(self.collect()[0]['state'],'CHECK')
        saved=self.root/'.output-switch'/jid
        for folder in (saved,self.cold(jid),self.cold(jid)/'checkpoints'):
            with self.subTest(folder=folder.name),self.foreign_disk(folder):
                self.assertEqual([row['state'] for row in self.collect()],['CHECK'])
                self.assertEqual((saved/'checkpoints/model').read_bytes(),b'model')
        self.assertEqual(self.collect(),[])
        self.assertFalse(saved.exists())

    def test_project_hierarchy_alias_direct_write_and_single_disk(self):
        jid,entry=self.job()
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertEqual(Path(os.readlink(entry)),Path('/job-archive/alice/demo')/jid)
        self.assertEqual(self.read(jid),self.cold(jid))
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')
        self.assertEqual(self.collect(),[])
        self.assertEqual(self.store.workspace_output('alice','demo',jobid=jid),self.cold(jid))
        other=self.key()
        self.trash.s.atomic_json(self.jobs/(other+'.json'),dict(ownerId='bob',project='demo'))
        path=self.store.workspace_output('bob','demo',jobid=other,archive=True)
        self.assertEqual(path,self.cold(other,'bob'))
        self.assertEqual(self.read(other),path)
        self.assertEqual(list((self.base/'datasets').iterdir()),[])
        self.config['archiveOutputs']=False
        self.assertEqual(self.read(jid),self.cold(jid))
        self.disks.side_effect=self.real_stat
        new=self.key()
        self.assertEqual(self.store.workspace_output('alice','demo',jobid=new,archive=True),self.root/'outputs'/new)

    def test_catalog_counts_and_aggregate_across_disks(self):
        jid,_=self.job()
        self.collect()
        hot,_=self.job(days=1)
        usage=f.module('storage-usage')
        self.assertEqual(usage.output_counts(self.ops),{'alice/demo':2})
        catalog=self.trash.s.read_json(self.base_archive/'catalog.json')
        self.assertEqual([item['jobId'] for item in catalog['jobs']],[jid])
        self.assertEqual(catalog['jobs'][0]['path'],'projects/alice/demo/'+jid)
        sample=usage.Sample(self.config)
        sample.migrated=True
        def size(key,path,**kw):return {'size':9 if path==self.base_archive else 5,'complete':True}
        with patch.object(usage,'Sample',return_value=sample),patch.object(usage,'disks',return_value=[]),patch.object(sample,'size',side_effect=size):
            row=usage.cached(self.ops,{'projects':[dict(ownerId='alice',project='demo')]})['projects'][0]
            self.assertEqual(row['outputs']['size'],14)
            self.assertEqual(row['outputs']['archiveBytes'],9)
        self.trash=f.module('project-purge').Trash(self.config)
        self.trash.delete(self.read(jid),self.key(),'output',{},jobId=jid)
        self.assertEqual(usage.output_counts(self.ops),{'alice/demo':1})
        self.assertEqual(self.trash.s.read_json(self.base_archive/'catalog.json')['jobs'],[])

    def test_disabled_busy_and_pressure_order(self):
        small,_=self.job(days=1);big,entry=self.job(days=1,content=b'x'*128)
        self.assertEqual(self.collect(),[])
        self.archive.shutil.disk_usage.return_value.used=80
        self.config['archiveOutputs']=False
        self.assertEqual(self.collect(),[])
        self.config['archiveOutputs']=True
        with self.storage.activity(self.config):
            self.assertEqual(self.collect()[0]['state'],'BUSY')
        self.assertEqual(self.collect()[0]['jobId'],big)
        self.assertTrue(entry.is_symlink());self.assertFalse(self.read(small).is_symlink())
        self.job(state='RUNNING')
        self.assertEqual(self.collect(),[])

    def test_project_trash_and_partial_restore_on_right_disk(self):
        jid,entry=self.job()
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        path=self.read(jid)
        trash=f.module('project-purge').Trash(self.config)
        record=trash.delete(path/'checkpoints',self.key(),'output',{},jobId=jid,path='checkpoints')
        self.assertEqual(trash.find(record['key'])[0],self.base_archive/'.trash')
        trash.restore(record)
        row=self.delete()
        self.assertEqual(row['outputJobs'],[jid])
        self.assertFalse(os.path.lexists(entry));self.assertFalse(path.exists())
        self.assertFalse(path.parent.parent.exists())
        trash.restore(row)
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')
        self.assertTrue(entry.is_symlink())

    def test_clean_groups_do_not_remove_other_job_or_reuse_its_name(self):
        first,_=self.job();second,_=self.job(content=b'second')
        self.collect();self.collect()
        trash=f.module('project-purge').Trash(self.config)
        row=trash.delete(self.read(first),self.key(),'output',{},jobId=first)
        self.assertEqual((self.read(second)/'checkpoints/model').read_bytes(),b'second')
        trash.restore(row)
        self.assertEqual((self.read(first)/'checkpoints/model').read_bytes(),b'model')

    def test_deferred_on_low_space_failed_switch_or_activity(self):
        jid,entry=self.job()
        with patch.object(self.archive.s,'require_workspace_space',side_effect=ValueError('full')):
            self.assertEqual(self.collect()[0]['state'],'DEFERRED')
        with patch.object(self.archive,'exchange',side_effect=OSError('interrupted')):
            self.assertEqual(self.collect()[0]['state'],'DEFERRED')
        def write(_):
            with self.storage.activity(self.config):(entry/'new').write_text('more')
        with patch.object(self.archive.time,'sleep',side_effect=write):
            self.assertEqual(self.collect()[0]['state'],'BUSY')
        self.assertEqual(self.read(jid),entry);self.assertFalse(self.cold(jid).exists())
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertEqual((self.read(jid)/'new').read_text(),'more')

    def test_interrupted_copy_reclaims_staging_before_reserving_again(self):
        jid,entry=self.job()
        pending=self.base_archive/'.incoming'/jid
        with patch.object(self.archive.time,'sleep',side_effect=OSError('copy stopped')):
            self.assertEqual(self.collect()[0]['state'],'DEFERRED')
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')
        # A hard stop bypasses finally, leaving a partial last file in .incoming.
        pending.mkdir(mode=0o700)
        (pending/'checkpoints').mkdir()
        (pending/'checkpoints/model').write_bytes(b'mo')
        reserve=self.archive.s.require_workspace_space
        def tight_space(base,needed):
            if needed==5 and pending.exists():raise ValueError('not enough space for two copies')
            return reserve(base,needed=needed)
        with patch.object(self.archive.s,'require_workspace_space',side_effect=tight_space):
            self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertFalse(pending.exists())
        self.assertTrue(entry.is_symlink())
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')
        self.assertEqual(self.collect(),[])

    def test_interrupted_before_exchange_keeps_both_public_copies(self):
        jid,entry=self.job(days=10)
        other,_=self.job()
        switches=self.root/'.output-switch';switches.mkdir(mode=0o700)
        for job in (jid,other):
            (switches/job).symlink_to(self.storage.MOUNT/'alice'/'demo'/job)
        # One rename completed before the stop, the other never published anything.
        cold=self.storage.target(self.config,'alice','demo',jid,create=True)
        (cold/'different').write_bytes(b'cold')
        for expected in ([(jid,'CHECK'),(other,'ARCHIVED')],[(jid,'CHECK')]):
            self.assertEqual([(r['jobId'],r['state']) for r in self.collect()],expected)
            self.assertEqual(self.read(jid),entry)
            self.assertEqual((entry/'checkpoints/model').read_bytes(),b'model')
            self.assertEqual((cold/'different').read_bytes(),b'cold')
            self.assertTrue((switches/jid).is_symlink())
        self.assertFalse(os.path.lexists(switches/other))
        self.assertEqual((self.read(other)/'checkpoints/model').read_bytes(),b'model')

    def test_untrusted_links_and_pending_restore(self):
        jid,entry=self.job();(entry/'untrusted').symlink_to('/etc')
        self.assertEqual(self.collect()[0]['state'],'SKIPPED')
        (entry/'untrusted').unlink()
        self.trash.delete(entry/'checkpoints/model',self.key(),'output',{},jobId=jid,path='checkpoints/model')
        (entry/'other').write_text('other')
        self.assertEqual(self.collect(),[])
        entry.rename(entry.with_suffix('.saved'))
        entry.symlink_to('/tmp')
        with self.assertRaises(ValueError):self.read(jid)

    def test_interrupted_switch_reclaims_only_the_private_duplicate(self):
        jid,entry=self.job(days=10)
        (entry/'extra').write_bytes(b'keep')
        other,second=self.job()
        original=self.archive.shutil.rmtree
        def interrupted(path,*args,**kwargs):
            if Path(path).parent.name=='.output-switch':
                (path/'extra').unlink()
                raise OSError('collector stopped')
            return original(path,*args,**kwargs)
        with patch.object(self.archive.shutil,'rmtree',side_effect=interrupted):
            self.assertEqual([r['state'] for r in self.collect()],['CHECK'])
        self.assertFalse(second.is_symlink())
        self.assertTrue((self.root/'.output-switch'/jid).exists())
        self.assertEqual(self.read(jid),self.cold(jid))
        self.assertEqual(self.collect()[0]['jobId'],other)
        self.assertFalse((self.root/'.output-switch'/jid).exists())
        self.assertEqual((self.read(jid)/'extra').read_bytes(),b'keep')
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')
        self.assertEqual(self.collect(),[])

    def test_missing_or_truncated_archive_file_keeps_only_readable_copy(self):
        jid,_=self.job()
        with patch.object(self.archive,'sync',side_effect=OSError('stopped after exchange')):
            self.assertEqual(self.collect()[0]['state'],'CHECK')
        saved=self.root/'.output-switch'/jid
        model=self.cold(jid)/'checkpoints/model'
        # Same total byte count and a valid job directory do not make this file readable.
        model.rename(model.with_name('different'))
        for content in (None,b'mo'):
            if content is not None:model.write_bytes(content)
            self.assertEqual([r['state'] for r in self.collect()],['CHECK'])
            self.assertEqual((saved/'checkpoints/model').read_bytes(),b'model')
        model.write_bytes(b'model')
        self.assertEqual(self.collect(),[])
        self.assertFalse(saved.exists())
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')

    def test_bad_job_metadata_and_unreadable_entry_do_not_stop_other_jobs(self):
        bad,_=self.job(days=11)
        blocked,entry=self.job(days=10)
        other,_=self.job()
        switches=self.root/'.output-switch';switches.mkdir(mode=0o700)
        (switches/bad).symlink_to(self.storage.MOUNT/'alice'/'demo'/bad)
        self.trash.s.atomic_json(self.jobs/(bad+'.json'),[])
        is_link=Path.is_symlink
        def inaccessible(path):
            if path==entry:raise PermissionError('unreadable')
            return is_link(path)
        with patch.object(Path,'is_symlink',inaccessible):
            rows=self.collect()
        self.assertEqual([(r['jobId'],r['state']) for r in rows],[(bad,'CHECK'),(blocked,'SKIPPED'),(other,'ARCHIVED')])
        self.assertNotIn('bytes',rows[1])
        self.assertTrue((switches/bad).is_symlink())
        self.assertEqual((self.read(blocked)/'checkpoints/model').read_bytes(),b'model')

    def test_unidentified_trash_record_cannot_be_treated_as_no_pending_restore(self):
        jid,entry=self.job(days=10)
        other,_=self.job()
        trash=self.root/'.trash';trash.mkdir(mode=0o700,exist_ok=True)
        record=trash/(self.key()+'.json')
        record.write_text('{')
        rows=self.collect()
        self.assertEqual([r['state'] for r in rows],['CHECK'])
        self.assertEqual(self.trash.s.read_json(self.base_archive/'last-run.json')['items'],rows)
        self.assertEqual(self.read(jid),entry)
        self.trash.s.atomic_json(record,dict(kind='output',state='MOVING',jobId=jid))
        self.assertEqual(self.collect()[0]['jobId'],other)
        self.assertEqual(self.read(jid),entry)

    def test_unreadable_trash_or_terminal_directory_is_not_empty(self):
        jid,entry=self.job()
        directory=self.archive.s.directory
        for folder in (self.root/'.trash',self.root/'terminals'):
            def denied(path):
                if path==folder:raise PermissionError('cannot list')
                return directory(path)
            with self.subTest(folder=folder.name),patch.object(self.archive.s,'directory',side_effect=denied):
                self.assertEqual([r['state'] for r in self.collect()],['CHECK'])
                self.assertEqual(self.read(jid),entry)
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')

    def test_wrong_disk_and_redirected_parent_never_create_outputs(self):
        jid=self.key()
        (self.base/'escape').mkdir(mode=0o700)
        self.base_archive.symlink_to(self.base/'escape')
        with self.assertRaises((ValueError,OSError)):
            self.store.workspace_output('alice','demo',jobid=jid,archive=True)
        self.assertEqual(list((self.base/'escape').iterdir()),[])
        self.base_archive.unlink()
        self.config['dataMountPoints']=[]
        with self.assertRaises(ValueError):self.collect()

    def test_normal_sweep_does_not_measure_the_next_job_or_promote_lost(self):
        self.job(days=11,state='LOST')
        first,_=self.job(days=10)
        _,other=self.job(days=8)
        original=self.archive.walk
        def watch(fd,*args,**kwargs):
            self.assertFalse(os.path.samestat(os.fstat(fd),other.stat()))
            return original(fd,*args,**kwargs)
        with patch.object(self.archive,'walk',side_effect=watch):
            self.assertEqual(self.collect()[0]['jobId'],first)

    def test_unknown_scheduler_and_terminal_are_not_idle(self):
        self.job(state='RESTART_PENDING')
        self.assertEqual(self.collect(),[])
        with sqlite3.connect(self.config['database']) as db:db.execute("UPDATE jobs SET state='SUCCEEDED'")
        (self.root/'terminals').mkdir()
        (self.root/'terminals'/(self.key()+'.json')).write_text('{}')
        self.assertEqual(self.collect(),[])


if __name__=='__main__':unittest.main()
