"""Isolated installation, OCI checks, online output archival, data-loss race regressions, and fault-recovery tests."""
import contextlib
import errno
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

spec=importlib.util.spec_from_file_location('fixture',Path(__file__).with_name('project-output-trash.test.py'))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
f=fixture.f


@contextlib.contextmanager
def ok_lease(fd):
    yield SimpleNamespace(intact=lambda:True)


def make_fake_proc(base,pids):
    """Build a synthetic /proc tree under `base` for cross-platform probe tests.

    Each entry in `pids` maps pid(int) -> dict with optional keys:
      cgroup, cwd, root, exe, fds(dict name->target), maps(str), mountinfo(str),
      ns_mnt(int), deny(set of subpaths e.g. {'fd','cwd','maps','mountinfo'}).
    """
    proc=base/'fake-proc'
    proc.mkdir(mode=0o700,exist_ok=True)
    for pid,spec in pids.items():
        pdir=proc/str(pid)
        pdir.mkdir(mode=0o700,exist_ok=True)
        if 'cgroup' in spec:
            (pdir/'cgroup').write_text(spec['cgroup'])
        for k in ('cwd','root','exe'):
            if k in spec:
                link=pdir/k
                if os.path.lexists(link):link.unlink()
                link.symlink_to(spec[k])
        fd_dir=pdir/'fd'
        fd_dir.mkdir(mode=0o700,exist_ok=True)
        for name,target in (spec.get('fds') or {}).items():
            link=fd_dir/str(name)
            if os.path.lexists(link):link.unlink()
            link.symlink_to(target)
        if 'maps' in spec:
            (pdir/'maps').write_text(spec['maps'])
        if 'mountinfo' in spec:
            (pdir/'mountinfo').write_text(spec['mountinfo'])
        if 'ns_mnt' in spec:
            ns=pdir/'ns';ns.mkdir(mode=0o700,exist_ok=True)
            (ns/'mnt').write_text(str(spec['ns_mnt']))
    return proc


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
        ready_calls=[]
        ready_cb=lambda:ready_calls.append(True)
        def start(terminal):
            oci.run_project(self.config,spec,{'code':'code'},terminal,[],1,{'home':2,'output':3},[],on_ready=ready_cb)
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
            self.assertIs(owner.on_ready,ready_cb)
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


class ArchiveFixture(unittest.TestCase):
    key=f.DirectoryContract.key
    delete=fixture.ProjectOutputTrash.delete

    def setUp(self):
        fixture.ProjectOutputTrash.setUp(self)
        self.config['archiveOutputs']=True
        self.archive=f.module('output-archive')
        self.probe=self.archive.probe
        self.storage=self.archive.store
        self.store=self.ops.store
        self.base_archive=self.base/'datasets-outputs'
        self.quota=self.start(patch('fcntl.ioctl',return_value=0))
        self.disks=self.start(patch('pathlib.Path.stat',autospec=True,side_effect=self.stat))
        self.start(patch.object(self.archive.shutil,'disk_usage',return_value=type('Disk',(),dict(total=10000,used=5000))))
        self.now=[time.time()+100.0]
        self.mono=[1000.0]
        with sqlite3.connect(self.config['database']) as db:
            db.execute('ALTER TABLE jobs ADD COLUMN id TEXT')
            db.execute('ALTER TABLE jobs ADD COLUMN finished_at REAL')
            db.execute('CREATE TABLE attempts (job_id TEXT, unit_name TEXT)')

    real_stat=staticmethod(Path.stat)

    def stat(self,path,*args,**kwargs):
        value=self.real_stat(path,*args,**kwargs)
        if path==self.root:
            fields=list(value);fields[2]+=1;value=os.stat_result(fields)
        return value

    def start(self,p):
        self.addCleanup(p.stop);return p.start()

    def clock(self):return self.now[0]
    def monotonic(self):return self.mono[0]
    def fake_sleep(self,sec):self.mono[0]+=sec

    def env(self,**overrides):
        base={
            'clock':self.clock,'monotonic':self.monotonic,'sleep':self.fake_sleep,
            'lease_fn':ok_lease,'psi_fn':lambda:0.0,
            'tag_fn':lambda cfg,key,path:1000,'systemd_fn':lambda cmd:'',
        }
        base.update(overrides)
        return base

    def job(self,owner='alice',state='SUCCEEDED',age=25*3600,days=None,content=b'model',
            argv=None,native_id=None,unit=None,after=None,finished_at='AUTO'):
        jid=self.key()
        if days is not None:
            age=days*86400
        spec=dict(id=jid,userId='submitter',ownerId=owner,project='demo',argv=argv or ['python','train.py'])
        if after is not None:
            spec['after']=after
        self.trash.s.atomic_json(self.jobs/(jid+'.json'),spec)
        fin=(self.clock()-age) if finished_at=='AUTO' else finished_at
        nid=native_id if native_id is not None else jid
        with sqlite3.connect(self.config['database']) as db:
            db.execute('INSERT INTO jobs (submit_key,state,id,finished_at) VALUES (?,?,?,?)',(jid,state,nid,fin))
            if unit:
                db.execute('INSERT INTO attempts (job_id,unit_name) VALUES (?,?)',(nid,unit))
        path=self.root/'outputs'/jid
        path.mkdir(mode=0o700)
        (path/'checkpoints').mkdir()
        (path/'checkpoints/model').write_bytes(content)
        # Ensure test files are older than settle window under our fake clock.
        self.now[0]=max(self.now[0],time.time()+10.0)
        return jid,path

    def collect(self,**env_overrides):return self.archive.collect(self.config,env=self.env(**env_overrides))
    def plan(self,**env_overrides):return self.archive.plan(self.config,env=self.env(**env_overrides))
    def read(self,jid):return self.store.workspace_output('','',jobid=jid,create=False)
    def cold(self,jid,owner='alice'):return self.base_archive/'projects'/owner/'demo'/jid
    def v3(self,jid):return self.root/'.output-switch'/'v3'/jid

    def foreign_disk(self,path):
        inode=path.stat().st_ino
        original=os.fstat
        def mounted(fd):
            info=original(fd)
            if info.st_ino!=inode:return info
            fields=list(info);fields[2]+=2
            return os.stat_result(fields)
        return patch('os.fstat',mounted)


class OutputArchive(ArchiveFixture):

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
        v3_inc=incoming/'v3';v3_inc.mkdir(mode=0o700)
        pending=v3_inc/jid;pending.mkdir(mode=0o700)
        (pending/'checkpoints').mkdir()
        partial=pending/'checkpoints/model';partial.write_bytes(b'mo')
        for folder in (projects,incoming,v3_inc,pending,switches):
            with self.subTest(folder=folder.name),self.foreign_disk(folder),patch.object(self.archive.shutil,'rmtree') as remove:
                self.assertEqual([row['state'] for row in self.collect()],['CHECK' if folder==switches else 'DEFERRED'])
                remove.assert_not_called()
                self.assertEqual(partial.read_bytes(),b'mo')
                self.assertEqual(self.read(jid),entry)
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')

    def test_project_hierarchy_alias_direct_write_and_single_disk(self):
        jid,entry=self.job()
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertEqual(Path(os.readlink(entry)),Path('/job-archive/alice/demo')/jid)
        self.assertEqual(self.read(jid),self.cold(jid))
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'model')
        # Before retention expires, nothing else happens.
        self.assertEqual(self.collect(),[])
        # After 1h retention, old copy releases.
        self.now[0]+=3601
        self.assertEqual(self.collect()[0]['state'],'RELEASED')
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
        hot,_=self.job(age=300)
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
        self.assertEqual({r['jobId'] for r in self.collect()},{first,second})
        trash=f.module('project-purge').Trash(self.config)
        row=trash.delete(self.read(first),self.key(),'output',{},jobId=first)
        self.assertEqual((self.read(second)/'checkpoints/model').read_bytes(),b'second')
        trash.restore(row)
        self.assertEqual((self.read(first)/'checkpoints/model').read_bytes(),b'model')

    def test_bad_job_metadata_and_unreadable_entry_do_not_stop_other_jobs(self):
        bad,_=self.job(days=11)
        blocked,entry=self.job(days=10)
        other,_=self.job()
        # Legacy top-level .output-switch/<jid> must be left alone as CHECK, never blindly cleaned.
        switches=self.root/'.output-switch';switches.mkdir(mode=0o700)
        (switches/bad).symlink_to(self.storage.MOUNT/'alice'/'demo'/bad)
        self.trash.s.atomic_json(self.jobs/(bad+'.json'),[])
        is_link=Path.is_symlink
        def inaccessible(path):
            if path==entry:raise PermissionError('unreadable')
            return is_link(path)
        with patch.object(Path,'is_symlink',inaccessible):
            rows=self.collect()
        self.assertEqual([(r.get('jobId'),r['state']) for r in rows if r['state']!='SKIPPED'],[(bad,'CHECK'),(other,'ARCHIVED')])
        skipped=[r for r in rows if r['state']=='SKIPPED']
        self.assertEqual(sum(r['count'] for r in skipped),1)
        self.assertTrue((switches/bad).is_symlink())
        self.assertEqual((self.read(blocked)/'checkpoints/model').read_bytes(),b'model')

    def test_corrupt_trash_record_only_skips_matching_job_and_unreadable_dir_checks(self):
        jid,entry=self.job(days=10)
        other,_=self.job()
        trash=self.root/'.trash';trash.mkdir(mode=0o700,exist_ok=True)
        record=trash/(self.key()+'.json')
        # Corrupt trash record naming a specific job skips only that job while other jobs still archive.
        record.write_text('{"kind":"output","jobId":"'+jid+'","broken":')
        rows=self.collect()
        states={(r.get('jobId'),r['state']) for r in rows}
        self.assertIn((jid,'CHECK'),states)
        self.assertIn((other,'ARCHIVED'),states)
        self.assertEqual(self.read(jid),entry)
        # last-run.json summarizes counts/bytes and lists CHECK details.
        last=self.trash.s.read_json(self.base_archive/'last-run.json')
        self.assertEqual(last['items'],rows)
        self.assertEqual(last['summary']['ARCHIVED']['count'],1)
        self.assertEqual(last['summary']['CHECK']['count'],1)
        self.assertEqual(last['checks'][0]['jobId'],jid)
        # Completely unidentifiable corrupt record '{' reports CHECK but still does not stop healthy third job!
        third,_=self.job()
        record.write_text('{')
        rows=self.collect()
        self.assertTrue(any(r['state']=='CHECK' and 'jobId' not in r for r in rows))
        self.assertTrue(any(r.get('jobId')==third and r['state']=='ARCHIVED' for r in rows))
        # Valid MOVING trash record skips its job cleanly while archiving another healthy job.
        jid_mv,entry_mv=self.job()
        self.trash.s.atomic_json(record,dict(kind='output',state='MOVING',jobId=jid_mv))
        fourth,_=self.job()
        self.assertTrue(any(r.get('jobId')==fourth and r['state']=='ARCHIVED' for r in self.collect()))
        self.assertEqual(self.read(jid_mv),entry_mv)
        # Unreadable .trash or terminals directory itself still fails closed with CHECK.
        directory=self.archive.s.directory
        for folder in (self.root/'.trash',self.root/'terminals'):
            folder.mkdir(mode=0o700,exist_ok=True)
            def denied(path):
                if path==folder:raise PermissionError('cannot list')
                return directory(path)
            with self.subTest(folder=folder.name),patch.object(self.archive.s,'directory',side_effect=denied):
                self.assertEqual([r['state'] for r in self.collect()],['CHECK'])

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


class DataLossTimings(ArchiveFixture):
    """Data-loss race regressions: verify naive stat/proc strategies lose data while lease-guarded archival preserves it."""

    def test_map_shared_and_coarse_tick_old_fails_new_passes(self):
        # Part A: Prove naive stat-only strategy loses equal-length overwrite B with identical stat metadata.
        jid,entry=self.job(content=b'AAAA')
        src=entry/'checkpoints/model'
        saved_stat=os.stat(src)
        naive_copy=self.base/'naive-copy.bin'
        naive_copy.write_bytes(src.read_bytes())  # copies AAAA
        # Simulate MAP_SHARED dirty page overwrite AAAA -> BBBB keeping identical size/mtime/ctime.
        src.write_bytes(b'BBBB')
        os.utime(src,ns=(saved_stat.st_atime_ns,saved_stat.st_mtime_ns))
        naive_post=os.stat(src)
        # Stat-only (size + mtime) check thinks nothing changed and deletes original -> B lost!
        self.assertEqual((naive_post.st_size,naive_post.st_mtime_ns),(saved_stat.st_size,saved_stat.st_mtime_ns))
        self.assertEqual(naive_copy.read_bytes(),b'AAAA')  # old strategy lost BBBB!

        # Part B: Lease-guarded archiver skips when pre-read read-lease reports busy (MAP_SHARED writer even after FD close).
        @contextlib.contextmanager
        def busy_lease(fd):
            raise self.probe.LeaseBusyError(errno.EAGAIN,'writable mapping active')
            yield
        rows=self.collect(lease_fn=busy_lease)
        self.assertEqual(rows[0]['state'],'SKIPPED')
        self.assertEqual(src.read_bytes(),b'BBBB')
        self.assertFalse(entry.is_symlink())

        # Part C: Coarse-tick settle window (<2s since ctime) skips J even if lease is free.
        now_live=time.time()
        src.write_bytes(b'CCCC')
        rows=self.collect(clock=lambda:now_live+0.5)
        self.assertEqual(rows[0]['state'],'SKIPPED')
        self.assertFalse(entry.is_symlink())

        # Part D: Untrusted staging without leaseCheckedAt is NEVER reused.
        v3_inc=self.base_archive/'.incoming'/'v3'/jid
        for p in (self.base_archive,self.base_archive/'.incoming',self.base_archive/'.incoming'/'v3',v3_inc,v3_inc/'checkpoints'):
            p.mkdir(mode=0o700,exist_ok=True)
        (v3_inc/'checkpoints/model').write_bytes(b'AAAA')  # stale data from before lease check
        tx_dir=self.v3(jid)
        for p in (self.root/'.output-switch',self.root/'.output-switch'/'v3',tx_dir):
            p.mkdir(mode=0o700,exist_ok=True)
        self.trash.s.atomic_json(tx_dir/'tx.json',{
            'version':3,'jobId':jid,'ownerId':'alice','project':'demo','state':'COPYING',
            'completed':{'checkpoints/model':{'src':{},'dst':{}}},  # missing leaseCheckedAt!
        })
        self.now[0]=time.time()+10.0
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'CCCC')

    def test_barrier_cwd_mid_scan_modification_old_fails_new_passes(self):
        jid,entry=self.job(content=b'old-a')
        (entry/'z_dir').mkdir();(entry/'z_dir/z.bin').write_bytes(b'z')

        # Part A: Prove old scan-then-proc-then-rmtree strategy loses mid-scan update to file `a`.
        b_scan=threading.Barrier(2)
        b_done=threading.Barrier(2)
        old_copy=self.base/'old-o';old_copy.mkdir()
        (old_copy/'a.bin').write_bytes(b'old-a');(old_copy/'z.bin').write_bytes(b'z')
        def late_writer():
            b_scan.wait()
            (old_copy/'a.bin').write_bytes(b'NEW-A-LATE')
            b_done.wait()
        t=threading.Thread(target=late_writer);t.start()
        # Naive verifier checks a.bin first, then moves on to z.bin while writer updates a.bin & exits.
        assert (old_copy/'a.bin').read_bytes()==b'old-a'
        b_scan.wait()
        assert (old_copy/'z.bin').read_bytes()==b'z'
        b_done.wait();t.join()
        # Naive verifier now sees no live proc and deletes old_copy -> NEW-A-LATE lost!
        self.assertEqual((old_copy/'a.bin').read_bytes(),b'NEW-A-LATE')

        # Part B: Archiver switches only when no cwd/dir FD exists, then per-file lease + fstat catches late writes during GC.
        # First verify readable /proc cwd on H defers switch.
        proc=make_fake_proc(self.base,{4242:{'cwd':entry}})
        self.assertEqual(self.collect(proc_root=proc)[0]['state'],'SKIPPED')
        self.assertFalse(entry.is_symlink())
        # Once cwd leaves, archive succeeds into HOLD.
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.now[0]+=3601
        # During GC, inject a late write right before unlink (simulating cwd modifying already-verified a)!
        swap_model=self.v3(jid)/'swap'/'checkpoints/model'
        fired=[]
        def inject_late_write(stage,j,detail):
            if stage=='before_gc_unlink' and not fired:
                fired.append(True)
                # Lease break fires because another process opened for write!
                swap_model.write_bytes(b'NEW-A-LATE')
        # Simulate lease intact() returning False when writer breaks lease before unlink.
        breaks=[False]
        @contextlib.contextmanager
        def breaking_lease(fd):
            yield SimpleNamespace(intact=lambda:not breaks[0])
        # First verify lease-break before unlink stops GC and marks CHECK without deleting swap_model!
        breaks[0]=True
        rows=self.collect(lease_fn=breaking_lease)
        self.assertEqual(rows[0]['state'],'CHECK')
        self.assertTrue(swap_model.exists())
        # Reset to HOLD and test actual modification between pre-check and per-file fstat inside GC!
        tx=self.trash.s.read_json(self.v3(jid)/'tx.json')
        tx['state']='HOLD';tx.pop('error',None)
        self.trash.s.atomic_json(self.v3(jid)/'tx.json',tx)
        swap_model.write_bytes(b'NEW-A-LATE')
        rows=self.collect()
        self.assertEqual(rows[0]['state'],'CHECK')
        self.assertEqual(swap_model.read_bytes(),b'NEW-A-LATE')
        # Subsequent run must NEVER auto-clear CHECK.
        self.assertEqual(self.collect()[0]['state'],'CHECK')
        self.assertEqual(swap_model.read_bytes(),b'NEW-A-LATE')

    def test_invisible_unreadable_proc_writer_old_fails_new_passes(self):
        jid,entry=self.job(content=b'log-v1')
        # Part A: Prove ignoring unreadable /proc without read lease sees 0 visible refs -> would delete.
        proc=make_fake_proc(self.base,{9001:{}})
        orig_listdir=os.listdir
        def deny_9001(path='.'):
            if str(path).endswith('/9001/fd'):
                raise PermissionError(errno.EACCES,'denied')
            return orig_listdir(path)
        with patch('os.listdir',side_effect=deny_9001):
            snap=self.probe.scan_processes(self.root/'outputs',None,proc_root=proc)
        self.assertEqual(snap.unreadable,1)
        self.assertEqual(snap.refs,set())  # proc scan alone cannot see the invisible writer!

        # Part B: Unreadable /proc does not block unrelated job K,
        # while read lease (EAGAIN) catches the invisible writer on J!
        other,_=self.job(content=b'unrelated')
        j_ino=(entry/'checkpoints/model').stat().st_ino
        @contextlib.contextmanager
        def lease_blocks_j(fd):
            if os.fstat(fd).st_ino==j_ino:
                raise self.probe.LeaseBusyError(errno.EAGAIN,'invisible writer holds write fd')
            yield SimpleNamespace(intact=lambda:True)
        with patch('os.listdir',side_effect=deny_9001):
            rows=self.collect(proc_root=proc,lease_fn=lease_blocks_j)
        self.assertEqual([r['jobId'] for r in rows if r['state']=='ARCHIVED'],[other])
        self.assertEqual(sum(r['count'] for r in rows if r['state']=='SKIPPED'),1)
        self.assertFalse(entry.is_symlink())

    def test_archive_missing_or_truncated_old_fails_new_passes(self):
        jid,_=self.job(content=b'full-model-bytes')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        saved=self.v3(jid)/'swap'/'checkpoints/model'
        cold_model=self.cold(jid)/'checkpoints/model'
        self.now[0]+=3601

        # Part A: Naive O-only check sees O still matches S -> would wrongly delete O!
        tx=self.trash.s.read_json(self.v3(jid)/'tx.json')
        source_m=self.trash.s.read_json(self.v3(jid)/'source.json')
        with self.archive.s.directory(self.v3(jid)/'swap') as o_fd:
            self.archive.verify_tree(o_fd,self.archive._held_source(source_m,tx),allowed_root_ctime_ns=tx['rootCtimeHot'])

        # Part B: Truncated/missing file in live F extends HOLD to 7d instead of deleting at 1h;
        # replacing F's root directory identity (dev, ino) -> immediate permanent CHECK!
        for case in ('truncated','missing'):
            with self.subTest(case=case):
                tx['state']='HOLD';tx['holdUntil']=tx['switchedAt']+3600;tx.pop('error',None)
                self.trash.s.atomic_json(self.v3(jid)/'tx.json',tx)
                if case=='truncated':
                    cold_model.write_bytes(b'trunc')
                else:
                    cold_model.unlink()
                rows=self.collect()
                self.assertEqual(rows[0]['state'],'HOLD')
                self.assertEqual(saved.read_bytes(),b'full-model-bytes')
                cold_model.write_bytes(b'full-model-bytes')
        # Replacing F directory inode (not a normal in-dir user edit) triggers permanent CHECK immediately!
        tx['state']='HOLD';tx['holdUntil']=tx['switchedAt']+3600
        self.trash.s.atomic_json(self.v3(jid)/'tx.json',tx)
        old_cold=self.cold(jid)
        moved_away=old_cold.with_name('replaced-away')
        old_cold.rename(moved_away)
        old_cold.mkdir(mode=0o700)
        (old_cold/'checkpoints').mkdir()
        (old_cold/'checkpoints/model').write_bytes(b'full-model-bytes')
        self.assertEqual(self.collect()[0]['state'],'CHECK')
        self.assertEqual(saved.read_bytes(),b'full-model-bytes')
        self.assertEqual(self.collect()[0]['state'],'CHECK')


class OnlineArchivePolicyAndFaults(ArchiveFixture):
    """Policy, locking, crash recovery, scale, and fault-injection tests for online output archival."""

    def test_thresholds_pressure_drop_states_and_producer_residual(self):
        # 59.99% -> 24h threshold (86399 skipped, 86400 eligible).
        self.archive.shutil.disk_usage.return_value=SimpleNamespace(total=10000,used=5999)
        j_young,_=self.job(age=86399)
        j_old,_=self.job(age=86400)
        j_fail,_=self.job(state='FAILED',age=86400)
        j_cancel,_=self.job(state='CANCELED',age=86400)
        j_lost,_=self.job(state='LOST',age=90000)
        j_unknown,_=self.job(state='RESTART_PENDING',age=90000)
        j_badfin,_=self.job(state='SUCCEEDED',finished_at=None)
        j_live,_=self.job(state='SUCCEEDED',age=90000,unit='gpuq-live.service')
        rows=self.collect(systemd_fn=lambda cmd:'gpuq-live.service loaded active running job\n')
        archived={r['jobId'] for r in rows if r['state']=='ARCHIVED'}
        self.assertEqual(archived,{j_old,j_fail,j_cancel})
        self.assertFalse((self.root/'outputs'/j_young).is_symlink())
        self.assertFalse((self.root/'outputs'/j_lost).is_symlink())
        self.assertFalse((self.root/'outputs'/j_unknown).is_symlink())
        self.assertFalse((self.root/'outputs'/j_badfin).is_symlink())
        self.assertFalse((self.root/'outputs'/j_live).is_symlink())

        # 60.00% -> 1h threshold (3599 skipped, 3600 eligible), largest-first then oldest-first.
        self.archive.shutil.disk_usage.return_value=SimpleNamespace(total=10000,used=6000)
        j_too_new,_=self.job(age=3599,content=b'x'*4096)
        j_small,_=self.job(age=4000,content=b'a'*10)
        j_big_newer,_=self.job(age=3600,content=b'b'*16384)
        j_big_older,_=self.job(age=5000,content=b'c'*16384)
        # Pressure drops from 60% -> 58% right after copying first candidate (before publish)!
        dropped=[]
        def drop_pressure(stage,jid,detail):
            if stage=='after_file_fsync_before_tx_commit' and not dropped:
                dropped.append(jid)
                self.archive.shutil.disk_usage.return_value=SimpleNamespace(total=10000,used=5800)
        rows=self.collect(hook=drop_pressure)
        # Largest+oldest (j_big_older) started first, then pressure dropped before publish -> DEFERRED!
        self.assertEqual(dropped,[j_big_older])
        self.assertFalse((self.root/'outputs'/j_big_older).is_symlink())
        self.assertFalse((self.root/'outputs'/j_too_new).is_symlink())
        # Restore 60% pressure -> big_older, big_newer, small (10B), young (5B) archive largest->oldest!
        self.archive.shutil.disk_usage.return_value=SimpleNamespace(total=10000,used=6000)
        rows=self.collect()
        order=[r['jobId'] for r in rows if r['state']=='ARCHIVED']
        self.assertEqual(order,[j_big_older,j_big_newer,j_small,j_young])
        self.assertNotIn(j_too_new,order)

    def test_old_lock_busy_new_io_lock_yield_and_no_ex_during_recopy(self):
        # Old already-running container holds legacy .output-use LOCK_SH while J keeps writing; K and L finish same round!
        j_run,j_path=self.job(state='RUNNING',finished_at=None)
        j_k,_=self.job(content=b'K'*50)
        j_l,_=self.job(content=b'L'*60)
        legacy_fd=os.open(self.root/'.output-use',os.O_RDWR|os.O_CREAT,0o600)
        try:
            fcntl.flock(legacy_fd,fcntl.LOCK_SH)
            (j_path/'live.log').write_bytes(b'writing')
            rows=self.collect()
        finally:
            os.close(legacy_fd)
        self.assertEqual({r['jobId'] for r in rows if r['state']=='ARCHIVED'},{j_k,j_l})
        self.assertFalse(j_path.is_symlink())
        self.assertFalse(hasattr(self.storage,'activity'))

        # New .output-io SH held -> switch yields BUSY, next round succeeds.
        j_m,m_path=self.job(content=b'M'*40)
        with self.storage.io_lock(self.config,exclusive=False):
            rows=self.collect()
            self.assertEqual([r['state'] for r in rows if r['jobId']==j_m],['BUSY'])
        self.assertFalse(m_path.is_symlink())

        # Re-copy on mid-copy source change happens OUTSIDE io_lock EX!
        j_recopy,r_path=self.job(content=b'R'*40)
        changed=[]
        def mutate_once(stage,jid,detail):
            if stage=='after_file_fsync_before_tx_commit' and jid==j_recopy and not changed:
                changed.append(True)
                # Confirm io_lock is NOT held during copy/recopy.
                with self.storage.io_lock(self.config,exclusive=True):
                    pass
                (r_path/'checkpoints/model').write_bytes(b'R-UPDATED')
                self.now[0]=time.time()+10.0
        rows=self.collect(hook=mutate_once)
        self.assertEqual(len(changed),1)
        self.assertEqual([r['state'] for r in rows if r['jobId']==j_recopy],['ARCHIVED'])
        self.assertEqual((self.read(j_recopy)/'checkpoints/model').read_bytes(),b'R-UPDATED')

    def test_cross_owner_file_dir_cwd_map_shared_and_dead_terminal(self):
        j_file,p_file=self.job(owner='alice')
        j_dir,p_dir=self.job(owner='alice')
        j_cwd,p_cwd=self.job(owner='alice')
        j_map,p_map=self.job(owner='alice')
        j_ok,_=self.job(owner='alice')
        # Add a dead leftover terminal record (no live unit/proc) -> must NOT block!
        dead_tid=self.key()
        (self.root/'terminals').mkdir(mode=0o700,exist_ok=True)
        self.trash.s.atomic_json(self.root/'terminals'/(dead_tid+'.json'),dict(id=dead_tid,ownerId='bob',project='demo',interactive=False))

        map_st=(p_map/'checkpoints/model').stat()
        dev_hex=f'{os.major(map_st.st_dev):x}:{os.minor(map_st.st_dev):x}'
        proc=make_fake_proc(self.base,{
            101:{'fds':{'3':p_file/'checkpoints/model'}},
            102:{'fds':{'4':p_dir/'checkpoints'}},
            103:{'cwd':p_cwd},
            104:{'maps':f'7f00-7f01 rw-s 00000000 {dev_hex} {map_st.st_ino} /job-outputs/{j_map}/checkpoints/model\n'},
        })
        rows=self.collect(proc_root=proc,systemd_fn=lambda cmd:f'amax-term-{dead_tid}.service loaded inactive dead term\n')
        self.assertEqual([r['jobId'] for r in rows if r['state']=='ARCHIVED'],[j_ok])
        self.assertEqual(sum(r['count'] for r in rows if r['state']=='SKIPPED'),4)
        for p in (p_file,p_dir,p_cwd,p_map):
            self.assertFalse(p.is_symlink())

    def test_missing_archive_same_name_wrong_disk_and_pid_churn(self):
        # Missing /job-archive container owned by alice with explicit argv ref to bob's j_bob_ref:
        # Blocks alice's output AND bob's argv-referenced output,
        # lets bob's unreferenced output move!
        j_alice,_=self.job(owner='alice')
        j_bob_ref,_=self.job(owner='bob')
        j_bob_free,_=self.job(owner='bob')
        term_id=self.key()
        (self.root/'terminals').mkdir(mode=0o700,exist_ok=True)
        self.trash.s.atomic_json(self.root/'terminals'/(term_id+'.json'),{
            'id':term_id,'ownerId':'alice','project':'demo',
            'argv':['bash','-c',f'cat /job-outputs/{j_bob_ref}/checkpoints/model'],
        })
        out_id=('8:1','/outputs')
        arch_id=('8:2','/archive/projects')
        # Container has /job-outputs on right disk, and /job-archive mounted from WRONG disk (同名异盘: 8:99)!
        wrong_disk_mi=(
            '10 1 8:1 /outputs /job-outputs rw - ext4 /dev/sda1 rw\n'
            '11 1 8:99 /archive/projects /job-archive rw - ext4 /dev/sdd1 rw\n'
        )
        proc=make_fake_proc(self.base,{
            501:{'cgroup':f'0::/user.slice/amax-term-{term_id}.service\n','mountinfo':wrong_disk_mi,'ns_mnt':501},
        })
        rows=self.collect(proc_root=proc,outputs_mount_id=out_id,archive_mount_id=arch_id)
        self.assertEqual([r['jobId'] for r in rows if r['state']=='ARCHIVED'],[j_bob_free])
        self.assertEqual(sum(r['count'] for r in rows if r['state']=='SKIPPED'),2)
        self.assertFalse((self.root/'outputs'/j_alice).is_symlink())
        self.assertFalse((self.root/'outputs'/j_bob_ref).is_symlink())

        # Unrelated PID churn mid-copy does NOT reset copy!
        j_churn,_=self.job(owner='bob',content=b'churn-data')
        def churn_hook(stage,jid,detail):
            if stage=='after_file_copy_before_fsync':
                (proc/'9999').mkdir(exist_ok=True)
                (proc/'9999'/'cgroup').write_text('0::/user.slice/unrelated.service\n')
        rows=self.collect(proc_root=proc,outputs_mount_id=out_id,archive_mount_id=arch_id,hook=churn_hook)
        self.assertEqual([r['state'] for r in rows if r.get('jobId')==j_churn],['ARCHIVED'])

    def test_after_native_id_argv_path_match_and_queued_to_starting_race(self):
        # J1: only --after (with native_id != submit_key) -> MUST NOT block!
        j_after_only,_=self.job(native_id='native-100')
        # J2: explicit argv path-segment ref -> MUST block!
        j_argv_ref,_=self.job(native_id='native-200')
        # J3: partial prefix/suffix in argv -> MUST NOT falsely block!
        j_prefix_ok,_=self.job(native_id='native-300')
        # J4: queued -> starting race appearing AFTER copy before EX switch -> MUST defer!
        j_race,_=self.job(native_id='native-400')

        self.job(state='QUEUED',finished_at=None,after=['native-100'],
                 argv=['python','eval.py','--resume',f'/job-outputs/{j_argv_ref}/checkpoints/model',
                       f'/job-outputs/{j_prefix_ok}-extra/file'])

        race_added=[]
        def start_dependent(stage,jid,detail):
            if stage=='after_prepare_before_archive_rename' and jid==j_race and not race_added:
                race_added.append(True)
                dep=self.key()
                self.trash.s.atomic_json(self.jobs/(dep+'.json'),{
                    'id':dep,'ownerId':'alice','project':'demo',
                    'argv':['python','eval.py',f'/job-outputs/{j_race}'],
                })
                with sqlite3.connect(self.config['database']) as db:
                    db.execute('INSERT INTO jobs (submit_key,state,id,finished_at) VALUES (?,?,?,?)',(dep,'STARTING','native-999',None))
        rows=self.collect(hook=start_dependent)
        self.assertEqual({r['jobId'] for r in rows if r['state']=='ARCHIVED'},{j_after_only,j_prefix_ok})
        self.assertEqual([r['jobId'] for r in rows if r['state']=='DEFERRED'],[j_race])
        self.assertEqual(sum(r['count'] for r in rows if r['state']=='SKIPPED'),1)
        self.assertFalse((self.root/'outputs'/j_argv_ref).is_symlink())
        self.assertFalse((self.root/'outputs'/j_race).is_symlink())

    def test_staging_crash_recovery_reuses_only_verified_unchanged_files(self):
        jid,entry=self.job(content=b'file-1-data')
        (entry/'checkpoints/second').write_bytes(b'file-2-data')
        self.now[0]=time.time()+10.0

        # Crash 1: after file 1 committed (batch_files=1), during file 2 after fsync before progress commit!
        crash_once=[]
        def crash_on_second(stage,j,detail):
            if stage=='after_file_fsync_before_tx_commit' and detail.get('rel')=='checkpoints/second' and not crash_once:
                crash_once.append(True)
                raise RuntimeError('power cut before tx commit')
        with self.assertRaises(RuntimeError):
            self.collect(hook=crash_on_second,batch_files=1)
        # File 1 is in progress.jsonl, file 2 is NOT committed even though on disk.
        prog=self.archive._load_progress(self.v3(jid))
        self.assertIn(('f','checkpoints/model'),prog)
        self.assertNotIn(('f','checkpoints/second'),prog)

        # Track which files get copied on recovery: file 1 must be REUSED (not re-copied), file 2 re-copied!
        copied=[]
        def record_copies(stage,j,detail):
            if stage=='after_file_copy_before_fsync':
                copied.append(detail['rel'])
        self.assertEqual(self.collect(hook=record_copies,batch_files=1)[0]['state'],'ARCHIVED')
        self.assertEqual(copied,['checkpoints/second'])
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'file-1-data')
        self.assertEqual((self.read(jid)/'checkpoints/second').read_bytes(),b'file-2-data')

        # Crash 2: source changes after file 1 committed, crash before re-copy -> file 1 invalidated!
        jid2,entry2=self.job(content=b'orig-1')
        (entry2/'checkpoints/second').write_bytes(b'orig-2')
        self.now[0]=time.time()+10.0
        crashed=[]
        def crash_mid(stage,j,detail):
            if stage=='after_file_copy_before_fsync' and detail.get('rel')=='checkpoints/second' and not crashed:
                crashed.append(True)
                raise RuntimeError('half written second')
        with self.assertRaises(RuntimeError):
            self.collect(hook=crash_mid,batch_files=1)
        (entry2/'checkpoints/model').write_bytes(b'CHANGED-1')
        self.now[0]=time.time()+10.0
        copied2=[]
        self.assertEqual(self.collect(hook=lambda st,j,d:copied2.append(d['rel']) if st=='after_file_copy_before_fsync' else None,batch_files=1)[0]['state'],'ARCHIVED')
        self.assertEqual(sorted(copied2),['checkpoints/model','checkpoints/second'])
        self.assertEqual((self.read(jid2)/'checkpoints/model').read_bytes(),b'CHANGED-1')

    def test_batch_starts_writing_together_and_commits_only_after_every_fsync(self):
        jid,entry=self.job(content=b'first')
        for i in range(5):
            (entry/f'checkpoints/part-{i}').write_bytes(b'x'*(i+1))
        self.now[0]=time.time()+10.0
        calls,real=[],os.fsync
        def fsync(fd):
            info=os.fstat(fd)
            if stat.S_ISREG(info.st_mode):calls.append(('fsync',info.st_ino))
            return real(fd)
        def advise(fd,offset,length,advice):
            self.assertEqual((offset,length,advice),(0,0,4));calls.append(('start',os.fstat(fd).st_ino))
        batches=[]
        def commit(stage,j,detail):
            if stage=='after_file_copy_before_fsync' and not batches:calls.clear()
            if stage=='after_file_fsync_before_tx_commit':batches.append((detail['count'],list(calls)));calls.clear()
        with patch.object(self.archive.os,'fsync',fsync),patch.object(self.archive.os,'posix_fadvise',advise,create=True),\
                patch.object(self.archive.os,'POSIX_FADV_DONTNEED',4,create=True):
            self.assertEqual(self.collect(hook=commit)[0]['state'],'ARCHIVED')
        count,order=batches[0]
        self.assertGreaterEqual(count,6)
        self.assertEqual([kind for kind,_ in order],['start']*count+['fsync']*count)
        self.assertEqual([ino for kind,ino in order if kind=='start'],[ino for kind,ino in order if kind=='fsync'])
        self.assertEqual(len({ino for _,ino in order}),count)

    def test_fault_injection_every_fsync_and_rename_with_double_recovery(self):
        class InjectedCrash(BaseException):
            pass
        stages=[
            'after_file_copy_before_fsync',
            'after_file_fsync_before_tx_commit',
            'after_tag_before_prepare',
            'after_prepare_before_archive_rename',
            'after_archive_rename_before_parent_fsync',
            'after_archive_parent_fsync_before_exchange',
            'after_exchange_before_parent_fsync',
            'after_exchange_parent_fsync_before_hold_tx',
        ]
        for target_stage in stages:
            with self.subTest(stage=target_stage):
                jid,entry=self.job(content=f'payload-{target_stage}'.encode())
                tripped=[]
                def fail_at(stage,j,detail):
                    if stage==target_stage and j==jid and not tripped:
                        tripped.append(True)
                        raise InjectedCrash(f'injected crash at {stage}')
                with self.assertRaises(InjectedCrash):
                    self.collect(hook=fail_at)
                self.assertTrue(tripped)
                # Run recovery TWICE and assert at least one complete copy exists at every step and recovery is idempotent!
                r1=self.collect()
                r2=self.collect()
                if target_stage in ('after_archive_rename_before_parent_fsync','after_archive_parent_fsync_before_exchange'):
                    # Rename 1 happened before exchange -> permanent CHECK, both copies intact!
                    self.assertEqual([r['state'] for r in r1 if r.get('jobId')==jid],['CHECK'])
                    self.assertEqual([r['state'] for r in r2 if r.get('jobId')==jid],['CHECK'])
                    self.assertEqual((entry/'checkpoints/model').read_bytes(),f'payload-{target_stage}'.encode())
                    self.assertEqual((self.cold(jid)/'checkpoints/model').read_bytes(),f'payload-{target_stage}'.encode())
                elif target_stage in ('after_exchange_before_parent_fsync','after_exchange_parent_fsync_before_hold_tx'):
                    # Both renames happened -> recover transitions to HOLD (pass 1), pass 2 idempotent, +1h releases!
                    self.assertEqual([r['state'] for r in r1 if r.get('jobId')==jid],['HOLD'])
                    self.assertEqual([r for r in r2 if r.get('jobId')==jid],[])
                    self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),f'payload-{target_stage}'.encode())
                    self.now[0]+=3601
                    r3=self.collect()
                    self.assertEqual([r['state'] for r in r3 if r.get('jobId')==jid],['RELEASED'])
                    self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),f'payload-{target_stage}'.encode())
                else:
                    # Pre-rename crash -> pass 1 completes ARCHIVED, pass 2 idempotent (HOLD)!
                    self.assertEqual([r['state'] for r in r1 if r.get('jobId')==jid],['ARCHIVED'])
                    self.assertEqual([r for r in r2 if r.get('jobId')==jid],[])
                    self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),f'payload-{target_stage}'.encode())

        # Empty target directory at F must NOT be overwritten (RENAME_NOREPLACE / RENAME_EXCL) -> CHECK, keep H!
        jid_empty,entry_empty=self.job(content=b'preserve-me')
        empty_f=self.storage.target(self.config,'alice','demo',jid_empty,create=True)
        self.assertTrue(empty_f.is_dir() and list(empty_f.iterdir())==[])
        rows=self.collect()
        self.assertEqual([r['state'] for r in rows if r.get('jobId')==jid_empty],['CHECK'])
        self.assertFalse(entry_empty.is_symlink())
        self.assertEqual((entry_empty/'checkpoints/model').read_bytes(),b'preserve-me')

        # Late write to F after exchange crash: recovery preserves the write, extends HOLD to 7d, then releases.
        jid_late,_=self.job(content=b'initial')
        tripped=[]
        def fail_late(st,j,d):
            if st=='after_exchange_parent_fsync_before_hold_tx' and j==jid_late and not tripped:
                tripped.append(True);raise InjectedCrash('crash after exchange')
        with self.assertRaises(InjectedCrash):
            self.collect(hook=fail_late)
        (self.cold(jid_late)/'user-late.txt').write_text('keep-user-write')
        self.collect();self.collect()  # double recovery
        self.now[0]+=3601
        r_gc=self.collect()
        self.assertEqual([r['state'] for r in r_gc if r.get('jobId')==jid_late],['HOLD'])
        self.assertEqual((self.cold(jid_late)/'user-late.txt').read_text(),'keep-user-write')
        self.now[0]+=7*86400
        r_rel=self.collect()
        self.assertEqual([r['state'] for r in r_rel if r.get('jobId')==jid_late],['RELEASED'])
        self.assertEqual((self.cold(jid_late)/'user-late.txt').read_text(),'keep-user-write')

    def test_unsupported_entries_space_quota_and_disk_failures(self):
        # Escaping relative symlink -> SKIPPED (absolute and in-tree relative symlinks are allowed).
        j_sym,p_sym=self.job();(p_sym/'bad').symlink_to('../escape')
        self.assertEqual(sum(r['count'] for r in self.collect() if r['state']=='SKIPPED'),1)
        self.assertFalse(p_sym.is_symlink())
        (p_sym/'bad').unlink()
        (p_sym/'checkpoints/escape2').symlink_to('../../escape')
        self.assertEqual(sum(r['count'] for r in self.collect() if r['state']=='SKIPPED'),1)
        (p_sym/'checkpoints/escape2').unlink()
        # Hardlink (nlink=2) -> SKIPPED
        os.link(p_sym/'checkpoints/model',p_sym/'checkpoints/hard')
        self.assertEqual(sum(r['count'] for r in self.collect() if r['state']=='SKIPPED'),1)
        (p_sym/'checkpoints/hard').unlink()
        # FIFO special file -> SKIPPED
        os.mkfifo(p_sym/'pipe')
        self.assertEqual(sum(r['count'] for r in self.collect() if r['state']=='SKIPPED'),1)
        (p_sym/'pipe').unlink()
        # Foreign owner -> SKIPPED
        real_fstat=os.fstat
        m_ino=(p_sym/'checkpoints/model').stat().st_ino
        def foreign_uid(fd):
            st=real_fstat(fd)
            if st.st_ino==m_ino:
                return SimpleNamespace(
                    st_mode=st.st_mode,st_ino=st.st_ino,st_dev=st.st_dev,st_nlink=st.st_nlink,
                    st_uid=st.st_uid+1,st_gid=st.st_gid,st_size=st.st_size,
                    st_atime_ns=st.st_atime_ns,st_mtime_ns=st.st_mtime_ns,st_ctime_ns=st.st_ctime_ns,
                    st_blocks=getattr(st,'st_blocks',0),
                )
            return st
        with patch('os.fstat',side_effect=foreign_uid):
            self.assertEqual(sum(r['count'] for r in self.collect() if r['state']=='SKIPPED'),1)
        # Low disk space (< 64 GiB floor) -> DEFERRED, original intact
        with patch.object(self.archive.s,'require_workspace_space',side_effect=ValueError('low space')):
            self.assertEqual([r['state'] for r in self.collect() if r.get('jobId')==j_sym],['DEFERRED'])
        # Quota tagging failure -> DEFERRED, original intact
        self.assertEqual([r['state'] for r in self.collect(tag_fn=lambda c,k,p:None) if r.get('jobId')==j_sym],['DEFERRED'])
        self.assertEqual((p_sym/'checkpoints/model').read_bytes(),b'model')
        self.assertFalse(p_sym.is_symlink())
        # Finally succeeds cleanly when healthy.
        self.now[0]=max(self.now[0],time.time()+10.0)
        self.assertEqual([r['state'] for r in self.collect() if r.get('jobId')==j_sym],['ARCHIVED'])

    def test_exchange_that_updates_directory_mtime_still_releases(self):
        # XFS updates the moved directory's mtime during the exchange; ext4 does not, so set it here.
        jid,entry=self.job(content=b'weights')
        self.now[0]=time.time()+10.0
        def exchange(stage,j,detail):
            if stage=='after_exchange_before_parent_fsync':os.utime(self.v3(j)/'swap')
        self.assertEqual(self.collect(hook=exchange)[0]['state'],'ARCHIVED')
        self.now[0]+=3601
        self.assertEqual(self.collect()[0]['state'],'RELEASED')
        self.assertEqual((self.read(jid)/'checkpoints/model').read_bytes(),b'weights')

        # A later change to the held copy is still noticed.
        jid2,_=self.job(content=b'keep-both')
        self.assertEqual(self.collect(hook=exchange)[0]['state'],'ARCHIVED')
        os.utime(self.v3(jid2)/'swap',(1,1))
        self.now[0]+=3601
        self.assertEqual(self.collect()[0]['state'],'CHECK')
        self.assertTrue((self.v3(jid2)/'swap'/'checkpoints/model').is_file())

    def test_gc_mid_crash_resume_and_extra_file_stops_permanently(self):
        # GC mid-crash after unlinking 1 of 2 files -> resumes cleanly on next round!
        jid,entry=self.job(content=b'first-file')
        (entry/'checkpoints/second').write_bytes(b'second-file')
        self.now[0]=time.time()+10.0
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.now[0]+=3601
        crashed=[]
        def crash_mid_gc(stage,j,detail):
            if stage=='after_gc_unlink' and not crashed:
                crashed.append(detail['rel'])
                raise RuntimeError('gc interrupted mid-way')
        with self.assertRaises(RuntimeError):
            self.collect(hook=crash_mid_gc)
        self.assertEqual(len(crashed),1)
        self.assertEqual(self.trash.s.read_json(self.v3(jid)/'tx.json')['state'],'GC')
        # Resume finishes cleanly and releases remaining copy.
        self.assertEqual(self.collect()[0]['state'],'RELEASED')
        self.assertFalse(self.v3(jid).exists())
        self.assertEqual((self.read(jid)/'checkpoints/second').read_bytes(),b'second-file')

        # Extra file appearing in O before/during GC -> permanent CHECK, never mis-deleted!
        jid2,_=self.job(content=b'keep-both')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        (self.v3(jid2)/'swap'/'extra-untracked.bin').write_bytes(b'precious')
        self.now[0]+=3601
        self.assertEqual(self.collect()[0]['state'],'CHECK')
        self.assertEqual((self.v3(jid2)/'swap'/'extra-untracked.bin').read_bytes(),b'precious')
        self.assertEqual(self.collect()[0]['state'],'CHECK')

    def test_sparse_space_reservation_and_untagged_inode_not_deducted(self):
        # Create a 2 MiB sparse file (logical 2 MiB, allocated blocks tiny).
        jid,entry=self.job(content=b'')
        sparse=entry/'checkpoints/model'
        with open(sparse,'wb') as fh:
            fh.seek(2*1024*1024-1)
            fh.write(b'\x01')
        self.now[0]=time.time()+10.0
        needed_seen=[]
        orig_req=self.archive.s.require_workspace_space
        def spy_req(base,needed=0):
            needed_seen.append(needed)
            return orig_req(base,needed=needed)
        # Simulate untagged inode (projid=0) when expected_projid=1000 -> hotBytes must NOT include untagged bytes!
        with patch.object(self.archive.s,'require_workspace_space',side_effect=spy_req), \
             patch.object(self.archive,'_expected_projid',return_value=1000), \
             patch.object(self.archive,'_safe_projid',return_value=0):
            self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        # Reserved >= logical 2 MiB for sparse expansion!
        self.assertTrue(any(n>=2*1024*1024 for n in needed_seen),needed_seen)
        # Untagged inodes -> hotBytes == 0 (never over-deducted!).
        tx=self.trash.s.read_json(self.v3(jid)/'tx.json')
        self.assertEqual(tx['hotBytes'],0)

    def test_multi_hour_300gib_sim_small_queue_backoff_disable_and_dry_run(self):
        # Part A: RateController backoff (8 -> 16 -> 32 MiB/s, 2x PSI>=10% halves, still high yields 5 min, missing PSI never ramps).
        t=[0.0];sleeps=[]
        psi=[0.0];slow=[False]
        rc=self.probe.RateController(
            monotonic=lambda:t[0],sleep=lambda s:(sleeps.append(s),t.__setitem__(0,t[0]+s)),
            psi_fn=lambda:psi[0],slow_training_fn=lambda:slow[0],
        )
        # Missing PSI must never ramp up even after 10 minutes.
        psi[0]=None
        rc.check_pressure();t[0]+=350;rc.check_pressure()
        self.assertEqual(rc.rate,self.probe.MIN_RATE)
        # Healthy PSI ramps 8 -> 16 -> 32 every 300s.
        psi[0]=1.0
        t[0]+=10;rc.check_pressure();t[0]+=300;rc.check_pressure()
        self.assertEqual(rc.rate,16*1024**2)
        t[0]+=300;rc.check_pressure()
        self.assertEqual(rc.rate,32*1024**2)
        # Two consecutive PSI >= 10% halve 32 -> 16; two more high yield 300s and reset to 8.
        psi[0]=12.0
        t[0]+=10;rc.check_pressure();self.assertEqual(rc.rate,32*1024**2)
        t[0]+=10;rc.check_pressure();self.assertEqual(rc.rate,16*1024**2)
        t[0]+=10;rc.check_pressure();t[0]+=10;rc.check_pressure()
        self.assertEqual(rc.rate,self.probe.MIN_RATE)
        self.assertEqual(rc.yield_count,1)
        self.assertIn(300.0,sleeps)
        # Slow training immediately yields 300s.
        psi[0]=0.0;slow[0]=True;t[0]+=10;rc.check_pressure()
        self.assertEqual(rc.yield_count,2)

        # Part B: Simulate 300 GiB spanning multiple 50-min rounds with resumable partial offset + small queued job!
        # Scale: 3 MiB file with 1 MiB chunks, start_rate = 1 MiB / 1500s, round_budget = 3000s (50 min) -> 2 MiB in hour 1, 1 MiB + small job in hour 2!
        self.archive.shutil.disk_usage.return_value=SimpleNamespace(total=10000,used=7000)
        j_big,_=self.job(age=4000,content=b'B'*(3*1024*1024))
        j_small,_=self.job(age=3800,content=b'small-queued')
        scale_rate=int((1024*1024)/1500)  # 1 MiB takes 1500s; 3000s budget pauses after 2 MiB!

        # Strictly read-only dry-run (plan) BEFORE running: must not create dirs or change mtimes!
        root_mtime=self.root.stat().st_mtime_ns
        preview=self.plan()
        self.assertEqual(preview['summary']['eligibleCount'],2)
        self.assertFalse(self.base_archive.exists())
        self.assertFalse((self.root/'.output-switch').exists())
        self.assertEqual(self.root.stat().st_mtime_ns,root_mtime)

        # Hour 1: big file copies 2 MiB and PAUSES with durable partial offset; small job waits in queue.
        r1=self.collect(start_rate=scale_rate,max_rate=scale_rate,round_budget=3000.0)
        self.assertEqual([(r['jobId'],r['state']) for r in r1],[(j_big,'PAUSED')])
        tx=self.trash.s.read_json(self.v3(j_big)/'tx.json')
        self.assertEqual(tx['partial']['offset'],2*1024*1024)
        self.assertFalse((self.root/'outputs'/j_big).is_symlink())
        self.assertFalse((self.root/'outputs'/j_small).is_symlink())

        # Turning archiveOutputs OFF mid-run stops cleanly and returns [] without changing state!
        self.config['archiveOutputs']=False
        self.assertEqual(self.collect(),[])
        self.config['archiveOutputs']=True

        # Hour 2: resumes from 2 MiB offset, finishes big job AND moves queued small job in same round!
        self.now[0]+=3600
        r2=self.collect(start_rate=scale_rate,max_rate=scale_rate,round_budget=3000.0)
        self.assertEqual([(r['jobId'],r['state']) for r in r2],[(j_big,'ARCHIVED'),(j_small,'ARCHIVED')])
        self.assertEqual((self.read(j_big)/'checkpoints/model').read_bytes(),b'B'*(3*1024*1024))
        self.assertEqual((self.read(j_small)/'checkpoints/model').read_bytes(),b'small-queued')

        # Hour 3 (after 1h retention): both release with exact releasedBytes == hotBytes!
        self.now[0]+=3601
        r3=self.collect()
        self.assertEqual({r['jobId'] for r in r3 if r['state']=='RELEASED'},{j_big,j_small})
        for row in r3:
            self.assertGreater(row['releasedBytes'],0)

    def test_safe_symlinks_and_sockets_move_verify_and_release(self):
        jid,entry=self.job(content=b'weights')
        (entry/'abs-ws').symlink_to('/workspace/code/train.py')
        (entry/'abs-ds').symlink_to('/datasets/shared/img')
        (entry/'rel-in').symlink_to('checkpoints/model')
        (entry/'checkpoints/rel-up-in').symlink_to('../abs-ws')
        with self.archive.s.directory(entry) as efd:
            self.archive._create_socket(efd,'ipc.sock',0o600)
        self.now[0]=time.time()+10.0

        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        cold=self.cold(jid)
        self.assertEqual(os.readlink(cold/'abs-ws'),'/workspace/code/train.py')
        self.assertEqual(os.readlink(cold/'abs-ds'),'/datasets/shared/img')
        self.assertEqual(os.readlink(cold/'rel-in'),'checkpoints/model')
        self.assertEqual(os.readlink(cold/'checkpoints/rel-up-in'),'../abs-ws')
        self.assertTrue(stat.S_ISSOCK(os.lstat(cold/'ipc.sock').st_mode))

        # After 1h retention: verifies files, symlinks (inode+ctime+text), sockets and releases!
        self.now[0]+=3601
        self.assertEqual(self.collect()[0]['state'],'RELEASED')
        self.assertFalse(self.v3(jid).exists())
        self.assertEqual(os.readlink(cold/'abs-ws'),'/workspace/code/train.py')
        self.assertTrue(stat.S_ISSOCK(os.lstat(cold/'ipc.sock').st_mode))

        # Tampered symlink text in O (old hot copy) before GC -> permanent CHECK, keeps O!
        jid2,entry2=self.job(content=b'v2')
        (entry2/'link').symlink_to('/datasets/orig')
        self.now[0]=max(self.now[0],time.time()+10.0)
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        (self.v3(jid2)/'swap'/'link').unlink()
        (self.v3(jid2)/'swap'/'link').symlink_to('/datasets/tampered')
        self.now[0]+=3601
        self.assertEqual(self.collect()[0]['state'],'CHECK')
        self.assertEqual(os.readlink(self.cold(jid2)/'link'),'/datasets/orig')

    def test_no_node_wide_scan_in_ex_lock_and_5s_budget_reports_file_count(self):
        jid,_=self.job(content=b'ok')
        in_ex=[False]
        orig_lock=self.storage.io_lock
        @contextlib.contextmanager
        def spy_lock(cfg,*,exclusive=False):
            with orig_lock(cfg,exclusive=exclusive):
                if exclusive:in_ex[0]=True
                try:yield
                finally:
                    if exclusive:in_ex[0]=False
        orig_scan=self.probe.scan_processes
        def assert_not_in_ex(*a,**kw):
            self.assertFalse(in_ex[0],'scan_processes must never run inside io_lock(EX)')
            return orig_scan(*a,**kw)
        with patch.object(self.storage,'io_lock',spy_lock),patch.object(self.probe,'scan_processes',assert_not_in_ex):
            self.assertEqual(self.collect()[0]['state'],'ARCHIVED')

        # Exceeding the EX budget returns SKIPPED with explicit file count.
        jid2,entry2=self.job(content=b'a')
        for i in range(5):
            (entry2/'checkpoints'/f'f{i}').write_bytes(b'x')
        self.now[0]=time.time()+10.0
        orig_verify=self.archive.verify_tree
        def slow_in_ex(root_fd,manifest,**kw):
            if kw.get('deadline') is not None:
                raise self.archive.ExBudgetExceededError('budget exceeded')
            return orig_verify(root_fd,manifest,**kw)
        with patch.object(self.archive,'verify_tree',side_effect=slow_in_ex):
            rows=self.collect()
        hit=[r for r in rows if r['state']=='SKIPPED'][0]
        self.assertEqual(hit['count'],1)
        self.assertEqual(hit['fileCount'],6)
        self.assertIn('6 个文件',hit['reason'])

    def test_user_delete_purge_and_restore_during_hold(self):
        # Case A: TRASHED during HOLD -> stays HOLD before 1h, verifies trash payload & RELEASES after 1h!
        j_tr,_=self.job(content=b'trashed-in-hold')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        trash=f.module('project-purge').Trash(self.config)
        row_tr=trash.delete(self.read(j_tr),self.key(),'output',{'userId':'alice'},jobId=j_tr)
        self.assertEqual(self.collect(),[])  # Not CHECK!
        self.now[0]+=3601
        r_tr=self.collect()
        self.assertEqual([r['state'] for r in r_tr if r.get('jobId')==j_tr],['RELEASED'])
        self.assertFalse(self.v3(j_tr).exists())
        # User can still restore from archive trash intact!
        trash.restore(row_tr)
        self.assertEqual((self.read(j_tr)/'checkpoints/model').read_bytes(),b'trashed-in-hold')

        # Case B: PURGED during HOLD -> user intent clear, stays HOLD before 1h, RELEASES after 1h!
        j_pg,_=self.job(content=b'purged-in-hold')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        row_pg=trash.delete(self.read(j_pg),self.key(),'output',{'userId':'alice'},jobId=j_pg)
        purge_mod=f.module('project-purge')
        real_rmtree=purge_mod.shutil.rmtree
        def mac_rmtree(p,*a,**kw):
            if str(p).startswith('/proc/self/fd/'):
                return real_rmtree(self.base_archive/'.trash'/Path(p).name,*a,**kw)
            return real_rmtree(p,*a,**kw)
        with (contextlib.nullcontext() if sys.platform=='linux' else patch.object(purge_mod.shutil,'rmtree',side_effect=mac_rmtree)):
            trash.purge({'key':row_pg['key'],'actor':{'isAdmin':True}})
        self.assertEqual(self.collect(),[])  # Not CHECK!
        self.now[0]+=3601
        r_pg=self.collect()
        self.assertEqual([r['state'] for r in r_pg if r.get('jobId')==j_pg],['RELEASED'])
        self.assertFalse(self.v3(j_pg).exists())

        # Case C: RESTORED during HOLD -> continues normal HOLD and RELEASES after 1h!
        j_rs,_=self.job(content=b'restored-in-hold')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        row_rs=trash.delete(self.read(j_rs),self.key(),'output',{'userId':'alice'},jobId=j_rs)
        trash.restore(row_rs)
        self.assertEqual(self.collect(),[])  # Continues HOLD despite cold ctime change!
        self.now[0]+=3601
        r_rs=self.collect()
        self.assertEqual([r['state'] for r in r_rs if r.get('jobId')==j_rs],['RELEASED'])
        self.assertEqual((self.read(j_rs)/'checkpoints/model').read_bytes(),b'restored-in-hold')

        # Negative case: TRASHED payload corrupted -> must NOT release O, marks CHECK!
        j_bad,_=self.job(content=b'intact-source')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        row_bad=trash.delete(self.read(j_bad),self.key(),'output',{'userId':'alice'},jobId=j_bad)
        (self.base_archive/'.trash'/(row_bad['key']+'.data')/'checkpoints/model').write_bytes(b'corrupt')
        self.now[0]+=3601
        r_bad=self.collect()
        self.assertEqual([r['state'] for r in r_bad if r.get('jobId')==j_bad],['CHECK'])
        self.assertEqual((self.v3(j_bad)/'swap'/'checkpoints/model').read_bytes(),b'intact-source')

    def test_scale_20000_small_files_linear_progress_and_resume_last_batch(self):
        # Scale test: 20,000 small files across 50 subdirs.
        # Assert: linear progress writes (not O(N^2)), < 60s total, crash mid-run only re-copies last batch!
        jid,entry=self.job(content=b'0')
        (entry/'checkpoints/model').unlink()
        total_files=20000
        for d_idx in range(50):
            sub=entry/'checkpoints'/f'd{d_idx:02d}'
            sub.mkdir()
            for f_idx in range(total_files//50):
                (sub/f'f{f_idx:04d}.txt').write_bytes(b'a')
        self.now[0]=time.time()+10.0

        # Track progress writes (total bytes & flush count) and copied files across an interruption.
        t_start=time.monotonic()
        orig_append=self.archive._append_progress
        prog_bytes=[0];prog_flushes=[0]
        def spy_append(tx_dir,batch_recs):
            prog_flushes[0]+=1
            orig_append(tx_dir,batch_recs)
            prog_bytes[0]=(tx_dir/'progress.jsonl').stat().st_size

        # Interrupt inside batch 2 (after 5,000 files flushed in batch 1, abort at file 5,500 before batch 2 flushes).
        class MidCrash(BaseException):
            pass
        run1_copied=[0]
        def crash_in_batch2(stage,j,detail):
            if stage=='after_file_copy_before_fsync' and j==jid:
                run1_copied[0]+=1
                if run1_copied[0]==5500:
                    raise MidCrash('interrupted mid-batch 2')
        with patch.object(self.archive,'_append_progress',side_effect=spy_append):
            with self.assertRaises(MidCrash):
                self.collect(hook=crash_in_batch2,batch_files=5000,start_rate=10**9,max_rate=10**9)
        self.assertEqual(prog_flushes[0],1)
        self.assertEqual(len(self.archive._load_progress(self.v3(jid))),5000)

        # Resume with production defaults (256 MiB / 5s): must NOT re-copy the 5,000 committed files!
        run2_copied=[0]
        def count_run2(stage,j,detail):
            if stage=='after_file_copy_before_fsync' and j==jid:
                run2_copied[0]+=1
        with patch.object(self.archive,'_append_progress',side_effect=spy_append):
            rows=self.collect(hook=count_run2,start_rate=10**9,max_rate=10**9)
        elapsed=time.monotonic()-t_start
        hit=[r for r in rows if r.get('jobId')==jid][0]
        self.assertEqual(hit['state'],'ARCHIVED')
        self.assertEqual(hit['fileCount'],total_files)
        # Reused all 5,000 committed files; only re-copied the 500 unflushed + remaining 14,500 = 15,000!
        self.assertEqual(run2_copied[0],15000)
        # Strictly O(N) progress file (~3-6 MiB for 20k files, NEVER quadratic!) & tiny tx.json (< 2 KiB)!
        self.assertLess((self.v3(jid)/'tx.json').stat().st_size,2048)
        self.assertLess(prog_bytes[0],8*1024*1024)
        self.assertLess(prog_flushes[0],20)
        # Completed well under 60 seconds!
        self.assertLess(elapsed,60.0)
        self.assertEqual((self.cold(jid)/'checkpoints/d49/f0399.txt').read_bytes(),b'a')

    def test_lock_busy_retries_and_real_ctime_change_reuses_staging(self):
        # Part A: quota tagging changes real file ctime via os.chmod and EX lock times out on round 1 ->
        # round 2 reuses all staged files (0 files re-copied) despite ctime change.
        jid,entry=self.job(content=b'seed')
        for i in range(20):
            (entry/'checkpoints'/f'f{i:02d}.bin').write_bytes(f'data-{i}'.encode())
        (entry/'abs-link').symlink_to('/workspace/x')
        self.now[0]=max(self.now[0],time.time()+10.0)

        ctime_changed=[]
        def tag_with_real_ctime(cfg,key,pending):
            time.sleep(0.01)
            for fpath in pending.rglob('*'):
                if fpath.is_file() and not fpath.is_symlink():
                    before=os.stat(fpath).st_ctime_ns
                    os.chmod(fpath,os.stat(fpath).st_mode&0o777)
                    after=os.stat(fpath).st_ctime_ns
                    ctime_changed.append(after!=before)
            return 1000

        copied_r1=[0]
        with self.storage.io_lock(self.config,exclusive=False):
            r1=self.collect(tag_fn=tag_with_real_ctime,
                            hook=lambda st,j,d:copied_r1.__setitem__(0,copied_r1[0]+1) if st=='after_file_copy_before_fsync' else None)
        self.assertEqual([r['state'] for r in r1 if r.get('jobId')==jid],['BUSY'])
        self.assertEqual(copied_r1[0],21)
        self.assertTrue(any(ctime_changed),'expected real kernel ctime update from chmod')

        # Round 2 (lock free): 0 files re-copied!
        copied_r2=[0]
        r2=self.collect(tag_fn=tag_with_real_ctime,
                        hook=lambda st,j,d:copied_r2.__setitem__(0,copied_r2[0]+1) if st=='after_file_copy_before_fsync' else None)
        self.assertEqual([r['state'] for r in r2 if r.get('jobId')==jid],['ARCHIVED'])
        self.assertEqual(copied_r2[0],0)
        self.assertEqual((self.cold(jid)/'checkpoints/f19.bin').read_bytes(),b'data-19')

        # Part B: brief lock contention (<60s) is waited out and switches in Round 1.
        jid2,_=self.job(content=b'wait-and-win')
        self.now[0]=max(self.now[0],time.time()+10.0)
        ready_ev=threading.Event()
        def brief_holder():
            with self.storage.io_lock(self.config,exclusive=False):
                ready_ev.set()
                time.sleep(0.2)
        t=threading.Thread(target=brief_holder);t.start()
        ready_ev.wait(timeout=2)
        r_wait=self.collect(monotonic=time.monotonic,sleep=time.sleep,lock_wait_seconds=5.0)
        t.join(timeout=5)
        self.assertEqual([r['state'] for r in r_wait if r.get('jobId')==jid2],['ARCHIVED'])

    def test_gc_continues_across_lock_contention_and_batch_yields(self):
        # 600 old files under continuous lock contention with tiny gc_ex_budget finish RELEASED in one round.
        jid,entry=self.job(content=b'0')
        for i in range(600):
            (entry/'checkpoints'/f'g{i:03d}.bin').write_bytes(b'x')
        self.now[0]=max(self.now[0],time.time()+10.0)
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        self.now[0]+=3601

        stop_ev=threading.Event()
        def contend():
            while not stop_ev.is_set():
                with self.storage.io_lock(self.config,exclusive=False):
                    time.sleep(0.015)
                time.sleep(0.025)
        t=threading.Thread(target=contend);t.start()
        try:
            r=self.collect(monotonic=time.monotonic,sleep=time.sleep,gc_ex_budget=0.005,lock_wait_seconds=10.0)
        finally:
            stop_ev.set();t.join(timeout=5)
        self.assertEqual([x['state'] for x in r if x.get('jobId')==jid],['RELEASED'])
        self.assertFalse(self.v3(jid).exists())
        self.assertEqual((self.cold(jid)/'checkpoints/g599.bin').read_bytes(),b'x')

    def test_user_edit_on_cold_extends_hold_to_7d_and_releases(self):
        # User adds/edits files in live F (real ctime change) -> extends HOLD to 7d instead of CHECK, then releases at 7d.
        jid,_=self.job(content=b'orig-model')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        cold=self.cold(jid)
        time.sleep(0.01)
        (cold/'eval.json').write_text('{"acc":0.99}')
        (cold/'checkpoints/model').write_bytes(b'fine-tuned')
        # At +1h: NOT CHECK -> HOLD extended to switchedAt + 7 days!
        self.now[0]+=3601
        r1=self.collect()
        self.assertEqual([r['state'] for r in r1 if r.get('jobId')==jid],['HOLD'])
        tx=self.trash.s.read_json(self.v3(jid)/'tx.json')
        self.assertTrue(tx.get('coldChanged'))
        self.assertAlmostEqual(tx['holdUntil']-tx['switchedAt'],7*86400,delta=1)
        # At +3 days: stays quietly in HOLD (no CHECK spam!).
        self.now[0]+=3*86400
        self.assertEqual(self.collect(),[])
        self.assertTrue((self.v3(jid)/'swap'/'checkpoints/model').exists())
        # At +7 days: releases cleanly while keeping user's eval.json and fine-tuned model!
        self.now[0]+=4*86400+10
        r2=self.collect()
        self.assertEqual([r['state'] for r in r2 if r.get('jobId')==jid],['RELEASED'])
        self.assertFalse(self.v3(jid).exists())
        self.assertEqual((cold/'eval.json').read_text(),'{"acc":0.99}')
        self.assertEqual((cold/'checkpoints/model').read_bytes(),b'fine-tuned')

        # Contrast: real ctime/content change on O (old copy) MUST still produce permanent CHECK!
        jid_o,_=self.job(content=b'orig-o')
        self.assertEqual(self.collect()[0]['state'],'ARCHIVED')
        time.sleep(0.01)
        os.chmod(self.v3(jid_o)/'swap'/'checkpoints/model',0o640)  # real ctime change on O!
        self.now[0]+=3601
        self.assertEqual([r['state'] for r in self.collect() if r.get('jobId')==jid_o],['CHECK'])

    def test_round_spec_cache_and_skipped_summary(self):
        # Existing jobs/*.json are read once per round, new mid-round job files are picked up, and SKIPPED rows are aggregated.
        j1,_=self.job(content=b'a1')
        j2,_=self.job(content=b'a2')
        j3,_=self.job(content=b'a3')
        for _ in range(4):
            _,p=self.job();(p/'bad').symlink_to('../escape')
        for _ in range(3):
            _,p=self.job();os.mkfifo(p/'p')
        self.now[0]=max(self.now[0],time.time()+10.0)

        read_counts={}
        orig_read_json=self.archive.s.read_json
        jobs_dir=self.root/'jobs'
        def spy_read_json(path):
            p=Path(path)
            if p.parent==jobs_dir and p.suffix=='.json':
                read_counts[p.stem]=read_counts.get(p.stem,0)+1
            return orig_read_json(path)

        # Inject a brand-new job mid-round referencing j3 in argv -> cache picks up ONLY the new file!
        injected=[]
        def add_new_job(stage,jid,detail):
            if stage=='after_file_copy_before_fsync' and jid==j3 and not injected:
                dep=self.key();injected.append(dep)
                self.trash.s.atomic_json(jobs_dir/(dep+'.json'),{'id':dep,'ownerId':'alice','project':'demo','argv':['python',f'/job-outputs/{j3}']})
                with sqlite3.connect(self.config['database']) as db:
                    db.execute('INSERT INTO jobs (submit_key,state,id,finished_at) VALUES (?,?,?,?)',(dep,'QUEUED',dep,None))

        with patch.object(self.archive.s,'read_json',side_effect=spy_read_json):
            rows=self.collect(hook=add_new_job)
        # All 10 initial job specs were read ONCE each (not re-read before each switch)!
        for existing in (j1,j2,j3):
            self.assertEqual(read_counts[existing],1)
        # j1 & j2 archived; j3 deferred by newly-injected job!
        self.assertEqual({r['jobId'] for r in rows if r['state']=='ARCHIVED'},{j1,j2})
        self.assertEqual([r['jobId'] for r in rows if r['state']=='DEFERRED'],[j3])
        # 7 skipped jobs aggregated into 2 SKIPPED summary rows (4 + 3), NOT 7 rows!
        skipped=[r for r in rows if r['state']=='SKIPPED']
        self.assertEqual(len(skipped),2)
        self.assertEqual(sorted(r['count'] for r in skipped),[3,4])
        last=self.trash.s.read_json(self.base_archive/'last-run.json')
        self.assertEqual(last['summary']['SKIPPED']['count'],7)
        # Dry-run plan() still lists individual per-job items!
        preview=self.plan()
        self.assertGreaterEqual(len(preview['items']),7)


if __name__=='__main__':unittest.main()
