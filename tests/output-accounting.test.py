"""Output accounting and trash retries across a simulated pair of data disks."""
import importlib.util
import os
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('trash_fixture',Path(__file__).with_name('project-output-trash.test.py'))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
f=fixture.f


class OutputAccounting(unittest.TestCase):
    key=f.DirectoryContract.key

    def setUp(self):
        ioctl=patch('fcntl.ioctl',return_value=0)
        ioctl.start();self.addCleanup(ioctl.stop)
        fixture.ProjectOutputTrash.setUp(self)
        # Keep real directory operations inside the fixture. Both Path.stat
        # (archive placement) and os.stat (quota samples) see the same disks.
        real_stat=os.stat
        def stat(path,*args,**kwargs):
            info=real_stat(path,*args,**kwargs)
            if str(path) in (self.config['root'],self.config['workspacesRoot']):
                fields=list(info);fields[2]+=2
                return os.stat_result(fields)
            return info
        # Python 3.10's pathlib stores its own reference to os.stat.
        for target in ('os.stat','pathlib.Path.stat'):
            disks=patch(target,stat)
            disks.start();self.addCleanup(disks.stop)
        self.config['dataMountPoints']=[str(self.root),str(self.base)]
        self.history=f.module('output-store').archive(self.config,create=True)
        self.trash=self.purge.Trash(self.config)
        self.usage=f.module('storage-usage')
        self.store=self.ops.store

    def output(self,owner='alice',cold=True):
        jid=self.key()
        self.trash.s.atomic_json(self.jobs/(jid+'.json'),dict(id=jid,userId='submitter',ownerId=owner,
                                                            project='demo',name='same name'))
        with sqlite3.connect(self.config['database']) as db:
            db.execute('INSERT INTO jobs VALUES (?,?)',(jid,'SUCCEEDED'))
        path=self.store.workspace_output(owner,'demo',jobid=jid,archive=cold)
        (path/'result').write_text(jid)
        return jid,path

    def sample(self,hot,cold):
        q=f.module('quota-ids')
        registry=q.read(self.root/'quota')
        def disk(mount,values):
            ids={str(registry['ids'][key]):{'bytes':value} for key,value in values.items()}
            used=sum(values.values())
            return dict(mountPoints=[str(mount)],quota=True,ids=ids,totalBytes=1000,usedBytes=used,availableBytes=1000-used)
        self.trash.s.atomic_json(self.root/'quota/migrated.json',{})
        samples=self.trash.s.private_dir(self.root/'samples',create=True)
        self.trash.s.atomic_json(samples/'quota.json',dict(next=registry['next'],filesystems=[disk(self.root,hot),disk(self.base,cold)]))

    def usage_rows(self):
        self.usage.refresh(self.ops)
        result=self.usage.cached(self.ops,self.store.list(include_usage=True))
        return {r['ownerId']:r for r in result['projects'] if r['project']=='demo'},result['disks']

    def retire(self,key=None):
        return self.trash.delete_project(self.store,'alice','demo',key or self.key(),{'userId':'bob'})

    def test_same_names_use_job_ids_and_quota_survives_trash(self):
        self.output(cold=False)
        first,path=self.output()
        second,other=self.output()
        third,bob=self.output('bob')
        self.sample({'p:alice/demo:files':3,'p:alice/demo:outputs':5},
                    {'p:alice/demo:outputs':18,'p:bob/demo:outputs':11})
        rows,disks=self.usage_rows()
        self.assertEqual(rows['alice']['size'],3)
        self.assertEqual(rows['alice']['outputs'],dict(size=23,archiveBytes=18,count=3,complete=True))
        self.assertEqual(rows['bob']['outputs'],dict(size=11,archiveBytes=11,count=1,complete=True))
        self.assertEqual([disk['usedBytes'] for disk in disks],[8,29])
        row=self.trash.delete(path,self.key(),'output',{},jobId=first)
        rows,disks=self.usage_rows()
        self.assertEqual(rows['alice']['outputs'],dict(size=23,archiveBytes=18,count=2,complete=True))
        self.assertEqual([d['trashBytes'] for d in disks],[0,self.data.size(self.history/'.trash')])
        catalog=self.trash.s.read_json(self.history/'catalog.json')
        self.assertEqual([(j['jobId'],j['name']) for j in catalog['jobs']],[(second,'same name'),(third,'same name')])
        self.assertEqual((other/'result').read_text(),second)
        self.assertEqual((bob/'result').read_text(),third)
        self.trash.restore(row)
        self.assertEqual(self.usage_rows()[0]['alice']['outputs'],dict(size=23,archiveBytes=18,count=3,complete=True))

    def test_broken_archive_entry_only_marks_its_project_unknown(self):
        self.output(cold=False)
        _,path=self.output()
        good,_=self.output('bob')
        path.rename(path.with_name('unpublished'))
        self.assertEqual(self.usage.output_counts(self.ops),{'alice/demo':None,'bob/demo':1})
        catalog=self.trash.s.read_json(self.history/'catalog.json')
        self.assertFalse(catalog['complete'])
        self.assertEqual([job['jobId'] for job in catalog['jobs']],[good])

    def test_unavailable_archive_keeps_workspace_usage_and_trash(self):
        jid,hot=self.output(cold=False)
        self.output('bob')
        row=self.trash.delete(hot,self.key(),'output',{},jobId=jid)
        self.sample({'p:alice/demo:files':3,'p:alice/demo:outputs':5},{'p:bob/demo:outputs':11})
        saved=self.history.with_name('offline')
        self.history.rename(saved)
        self.history.symlink_to(saved)
        rows,disks=self.usage_rows()
        self.assertEqual(rows['alice']['size'],3)
        self.assertIsNone(rows['alice']['outputs']['size'])
        self.assertFalse(rows['alice']['outputs']['complete'])
        self.assertIsNone(rows['bob']['outputs']['count'])
        self.assertIsNone(disks[1]['trashBytes'])
        trash=self.purge.Trash(self.config)
        self.assertEqual([item['key'] for item in trash.listing()['items']],[row['key']])
        trash.restore(row)
        self.assertEqual((hot/'result').read_text(),jid)

    def test_retry_after_cross_disk_conflict_never_retires_the_replacement(self):
        cold,path=self.output()
        hot,other=self.output(cold=False)
        row=self.retire()
        child=self.trash.output_key(row['key'],cold)
        replacement=self.root/'outputs'/cold
        replacement.mkdir(mode=0o700)
        (replacement/'new').write_text('keep')
        self.retire(row['key'])
        self.assertEqual((replacement/'new').read_text(),'keep')
        self.assertFalse((self.root/'.trash'/(child+'.json')).exists())
        with self.assertRaisesRegex(ValueError,'占用'):self.trash.restore(row)
        self.assertEqual((other/'result').read_text(),hot)
        self.assertEqual((replacement/'new').read_text(),'keep')
        self.assertEqual(self.trash.find(child)[1]['state'],'TRASHED')
        self.assertFalse(path.parent.parent.exists())
        replacement.rename(replacement.with_name('saved'))
        self.trash.restore(row)
        self.assertEqual((path/'result').read_text(),cold)
        self.assertEqual(self.usage.output_counts(self.ops),{'alice/demo':2})

    def test_interrupted_alias_removal_resumes_on_original_disk(self):
        cold,path=self.output()
        hot,other=self.output(cold=False)
        entry=self.root/'outputs'/cold
        key=self.key()
        unlink=Path.unlink
        def blocked(target,*args,**kwargs):
            if target==entry:raise PermissionError('busy')
            return unlink(target,*args,**kwargs)
        with patch.object(Path,'unlink',blocked),self.assertRaises(PermissionError):self.retire(key)
        child=self.trash.output_key(key,cold)
        folder,record=self.trash.find(child)
        self.assertEqual((folder,record['state']),(self.history/'.trash','MOVING'))
        self.assertEqual((folder/(child+'.data')/'result').read_text(),cold)
        self.assertFalse(other.exists())
        self.assertEqual(self.trash.find(self.trash.output_key(key,hot))[1]['state'],'TRASHED')
        row=self.retire(key)
        self.assertFalse(os.path.lexists(entry))
        self.assertFalse(path.parent.parent.exists())
        self.trash.restore(row)
        self.assertEqual((path/'result').read_text(),cold)
        self.assertEqual((other/'result').read_text(),hot)

    def test_link_and_rename_failures_keep_the_archived_payload_retryable(self):
        jid,path=self.output()
        entry=self.root/'outputs'/jid
        row=self.trash.delete(path,self.key(),'output',{},jobId=jid)
        payload=self.history/'.trash'/(row['key']+'.data')
        for operation in ('pathlib.Path.symlink_to','os.rename'):
            with self.subTest(operation=operation):
                with patch(operation,side_effect=PermissionError('busy')),self.assertRaisesRegex(ValueError,'无法恢复'):
                    self.trash.restore(row)
                self.assertEqual((payload/'result').read_text(),jid)
                self.assertFalse(os.path.lexists(entry))
                self.assertFalse(path.parent.parent.exists())
        path.mkdir(mode=0o700,parents=True)
        (path/'new').write_text('keep')
        with self.assertRaisesRegex(ValueError,'同名'):self.trash.restore(row)
        self.assertEqual((path/'new').read_text(),'keep')
        path.rename(path.with_name('saved'))
        self.trash.restore(row)
        self.assertEqual(self.store.workspace_output('','',jobid=jid,create=False),path)
        self.assertEqual((path/'result').read_text(),jid)

    def test_partial_restore_waits_for_the_whole_job(self):
        for cold in (False,True):
            with self.subTest(cold=cold):
                jid,path=self.output(cold=cold)
                file=self.trash.delete(path/'result',self.key(),'output',{},jobId=jid,path='result')
                job=self.trash.delete(path,self.key(),'output',{},jobId=jid)
                with self.assertRaisesRegex(ValueError,'先恢复'):self.trash.restore(file)
                self.assertFalse(path.exists())
                self.trash.restore(job)
                self.trash.restore(file)
                self.assertEqual((path/'result').read_text(),jid)


if __name__=='__main__':unittest.main()
