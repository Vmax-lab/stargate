"""CPU-only jobs on the node: limits, scheduler arguments and no GPU device flags."""
import importlib.util,os,unittest
from unittest.mock import patch
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]

def module(name):
    spec=importlib.util.spec_from_file_location(name.replace('-','_'),ROOT/'node'/(name+'.py'))
    result=importlib.util.module_from_spec(spec);spec.loader.exec_module(result);return result

spec=importlib.util.spec_from_file_location('directory_fixture',Path(__file__).with_name('node-friction.test.py'))
f=importlib.util.module_from_spec(spec);spec.loader.exec_module(f)
GPU='GPU-11111111-2222-3333-4444-555555555555'
JOB={'id':'a'*8+'-aaaa-aaaa-aaaa-'+'a'*12,'project':'demo','userId':'alice','argv':['python','x.py']}


class Limits(unittest.TestCase):
    def setUp(self):
        self.r=module('job-resources')
        patcher=patch.object(os,'sched_getaffinity',lambda pid:{0,1,2,3},create=True);patcher.start();self.addCleanup(patcher.stop)

    def test_zero_cards_accepted_with_shared_limits(self):
        pool={'cgroup':'/user.slice/gpuq-workloads.slice','maxBytes':8*1024**3}
        value=self.r.requested_limits({**JOB,'cards':0,'memoryLimitGiB':4},False,{'memoryPool':pool})
        self.assertEqual(value['memory'],4*1024**3);self.assertEqual(value['pids'],2048)
        self.assertEqual(self.r.requested_limits({**JOB,'cards':0},False,{'memoryPool':pool})['memory'],pool['maxBytes'])

    def test_bad_card_counts_rejected(self):
        for cards in (-1,65,True,None):
            with self.assertRaises(ValueError):self.r.requested_limits({**JOB,'cards':cards})

    def test_uuid_count_must_match_cards(self):
        for cards,uuids in ((0,[GPU]),(1,[])):
            with self.assertRaises(ValueError):self.r.read_budget({**JOB,'cards':cards},'/a/b.service',uuids)

    def test_zero_cards_budget_has_no_gpu(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            group=Path(tmp)/'g';group.mkdir()
            (group/'cpu.max').write_text('200000 100000');(group/'memory.max').write_text(str(2*1024**3));(group/'pids.max').write_text('2048')
            budget=self.r.read_budget({**JOB,'cards':0,'memoryLimitGiB':2},'/g',[],root=Path(tmp),affinity_count=4,physical_memory=8*1024**3)
        self.assertEqual((budget['gpuCount'],budget['gpuUuids']),(0,[]))
        self.assertEqual(self.r.resource_environment(budget)['GPUQ_GPU_COUNT'],'0')


class Scheduler(unittest.TestCase):
    def test_submit_arguments(self):
        s=module('scheduling-policy')
        self.assertEqual(s.allocation_arguments({**JOB,'cards':0}),['--cpu-only'])
        self.assertEqual(s.allocation_arguments({**JOB,'cards':2}),['-g','2'])
        pinned={**JOB,'cards':2,'placement':{'gpuIndices':[0,2],'shared':False}}
        self.assertEqual(s.allocation_arguments(pinned),['-g','2','--gpu','0,2'])
        self.assertEqual(s.allocated_spec({**JOB,'cards':0},[],[])['cards'],0)
        with self.assertRaises(ValueError):s.allocated_spec({**JOB,'cards':0},['0'],[GPU])
        with self.assertRaises(ValueError):s.allocated_spec({**JOB,'cards':1},[],[])

    def test_cpu_only_cannot_ask_for_gpu_features(self):
        s=module('scheduling-policy')
        for extra in ({'slice':True},{'placement':{'gpuIndices':[],'shared':False}},{'elastic':{'minCards':0,'globalBatch':8,'microBatch':1,'autoExpand':False}}):
            with self.assertRaises(ValueError):
                job={**JOB,'cards':0,**extra};s.slice_request(job);s.gpu_placement(job);s.elastic_allocation(job)


class OCIFlags(unittest.TestCase):
    setUp=f.DirectoryContract.setUp

    def flags(self,cards,uuids,terminal=False):
        self.config['personalOci']={'baseImage':'example.invalid/test:latest'}
        engine=module('personal-oci').PersonalOCI(self.config,'alice')
        return engine.arguments({**JOB,'cards':cards},'demo',terminal,uuids,[])

    def test_zero_uuids_build_no_gpu_device(self):
        flags=self.flags(0,[])
        self.assertNotIn('--device',flags);self.assertFalse([x for x in flags if 'nvidia.com' in x])
        self.assertIn('--env=NVIDIA_VISIBLE_DEVICES=void',flags);self.assertIn('--env=CUDA_VISIBLE_DEVICES=',flags)

    def test_terminal_unchanged(self):
        flags=self.flags(0,[],True)
        self.assertIn('--unsetenv=CUDA_VISIBLE_DEVICES',flags);self.assertNotIn('--device',flags)


if __name__=='__main__':unittest.main()
