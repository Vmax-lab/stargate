"""GPUQ queue sampling and GPU process attribution with real SQLite ordering."""
from dataclasses import replace
import importlib.util
import json
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
loader = importlib.util.spec_from_file_location('probe_scheduler_fixture', Path(__file__).with_name('gpuq-priority.test.py'))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
loader = importlib.util.spec_from_file_location('node_probe', ROOT / 'node/node-probe.py')
probe = importlib.util.module_from_spec(loader)
loader.loader.exec_module(probe)


class Probe(unittest.TestCase):
    submit = F.SchedulerPriorityTests.submit
    running = F.SchedulerPriorityTests.running
    snapshot = F.SchedulerPriorityTests.snapshot

    def setUp(self):
        F.SchedulerPriorityTests.setUp(self)
        self.config = replace(self.config, managed_gpu_uuids=tuple(f'GPU-{i}' for i in range(8)))
        self.coordinator.config = self.config

    def sample(self, running):
        gpus, memberships = [], {}
        for index, (job, attempt) in enumerate(running):
            pid = 10000 + index
            memberships[pid] = {attempt['unit_name'] + '.service'}
            gpus.append({'index': index, 'processes': [{'pid': pid, 'owner': 'nobody', 'type': 'graphics' if index == 0 else 'compute'}]})

        def command(argv, timeout):
            self.assertEqual(argv[:-1], [str(self.root / 'gpu'), '--json', 'q', '--limit'])
            return json.dumps(self.coordinator.handle_api('status', {'limit': int(argv[-1])}))

        with patch.object(probe, 'command', side_effect=command), \
             patch.object(probe, 'probe_gpus', return_value={'gpus': gpus}), \
             patch.object(probe, 'process_cgroups', side_effect=memberships.get):
            return probe.probe({'gpu': str(self.root / 'gpu'), 'dataMountPoints': []})

    def test_running_jobs_and_process_owners_survive_a_large_higher_priority_queue(self):
        (self.root / 'gpu').touch()
        pending = [self.submit(priority=4, name=f'queued-{i}') for i in range(150)]
        running = [self.running((i,), priority=0, name=f'training-{i}', owner='team-member') for i in range(8)]
        # This is the ordering that previously hid every running job.
        self.assertTrue(all(row['state'] == 'PENDING' for row in self.store.list_jobs(limit=100)))
        result = self.sample(running)
        self.assertTrue(result['gpuq']['connected'])
        self.assertEqual([row['id'] for row in result['tasks'] if row['state'] == 'PENDING'],
                         [row['id'] for row in pending[:100]])
        self.assertEqual([row['id'] for row in result['tasks'] if row['state'] == 'RUNNING'],
                         [job['id'] for job, _ in running])
        self.assertEqual(result['gpuq']['limit'], 108)
        self.assertEqual(len(result['tasks']), 108)
        for gpu, (job, _) in zip(result['gpus'], running):
            process = gpu['processes'][0]
            self.assertEqual(process['scheduling']['jobId'], job['id'])
            self.assertEqual(process['task']['id'], job['id'])
            self.assertEqual(process['task']['name'], job['name'])
            self.assertEqual(process['task']['owner'], 'team-member')
        # The Portal must retain the node's bounded sample, too: otherwise its
        # own list truncation discards the process/job association a second time.
        path = self.root / 'snapshot.json'
        path.write_text(json.dumps(result))
        script = '''
import {readFile,writeFile} from 'node:fs/promises';
import {readGPUQStatus,visibleGPUQStatus} from './gpuq-status.mjs';
import {MACHINES} from './dist/model.js';
const path=process.argv[1],host=JSON.parse(await readFile(path,'utf8'));
host.id=MACHINES.find(m=>m.cards>=8).id;host.reachable=true;
await writeFile(path,JSON.stringify({checkedAt:host.checkedAt,hosts:[host]}));
const jobs=host.tasks.filter(j=>j.state==='RUNNING').map(j=>({
  id:'portal-'+j.id,nodeJobId:j.id,machine:host.id,state:j.state,
  name:j.name,userId:j.owner,username:j.owner,cards:1}));
const value=visibleGPUQStatus(await readGPUQStatus(path),{role:'member',enabled:true,limits:{[host.id]:1}},{jobs});
console.log(JSON.stringify(value.hosts.find(h=>h.id===host.id)));
'''
        visible = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', script, str(path)], cwd=ROOT, text=True))
        self.assertEqual(len(visible['gpuq']['jobs']), 108)
        self.assertEqual(visible['gpus'][0]['processes'][0]['type'], 'graphics')
        self.assertEqual(visible['gpus'][1]['processes'][0]['type'], 'compute')
        for gpu, (job, _) in zip(visible['gpus'], running):
            self.assertEqual(gpu['processes'][0]['task']['id'], 'portal-' + job['id'])
            self.assertEqual(gpu['processes'][0]['task']['submitter']['username'], 'team-member')

    def test_only_cards_with_shared_jobs_report_what_can_still_be_shared(self):
        rows = [{'index': 0, 'shared_jobs': 0, 'sharing_headroom_mb': 24000}, {'index': 1, 'shared_jobs': 2, 'sharing_headroom_mb': 9000},
                {'index': 2, 'shared_jobs': 1, 'sharing_headroom_mb': None}, 'bad']
        self.assertEqual(probe.sharing(rows), [{'index': 1, 'jobs': 2, 'headroomMiB': 9000}])
        self.assertEqual(probe.sharing(None), [])

    def test_starting_and_preempting_jobs_do_not_use_pending_slots(self):
        (self.root / 'gpu').touch()
        pending = [self.submit(priority=4) for _ in range(101)]
        running = [self.running((i,), priority=0) for i in range(3)]
        for (job, _), state in zip(running, ('STARTING', 'PREEMPTING', 'RUNNING')):
            self.store.update_job(job['id'], state=state)
        result = self.sample(running)
        self.assertEqual(len(result['tasks']), 103)
        self.assertEqual(result['gpuq']['limit'], 103)
        self.assertEqual([row['id'] for row in result['tasks'][:100]], [row['id'] for row in pending[:100]])
        self.assertEqual([gpu['processes'][0]['task']['id'] for gpu in result['gpus']],
                         [job['id'] for job, _ in running])


class GraphicsProbe(unittest.TestCase):
    def test_graphics_only_and_mixed_contexts(self):
        def sample(argv, timeout):
            if argv[1].startswith('--query-gpu=index'):
                return '0, GPU-a, Example, 24564, 450, 0, Disabled'
            if argv[1].startswith('--query-compute-apps'):
                return 'GPU-a, 19, python, 20'
            if argv[1:] == ['-q', '-x']:
                return """<nvidia_smi_log><gpu><uuid>GPU-a</uuid><processes>
                <process_info><pid>12</pid><type>G</type><process_name>/usr/lib/xorg/Xorg</process_name></process_info>
                <process_info><pid>19</pid><type>C+G</type></process_info>
                <process_info><pid>21</pid><type>G</type><process_name>/private/python</process_name>
                <used_memory>417 MiB</used_memory></process_info></processes></gpu></nvidia_smi_log>"""
            return ''
        with patch.object(probe, 'command', side_effect=sample):
            card = probe.probe_gpus()['gpus'][0]
        self.assertTrue(card['processesAvailable'])
        self.assertEqual([(p['pid'], p['type'], p['name'], p['memoryUsedMiB']) for p in card['processes']],
                         [(19, 'compute', 'python', 20), (21, 'graphics', 'python', 417)])


class MigProbe(unittest.TestCase):
    """Monitoring reads a split card and how many instances it has (real sample, UUIDs replaced)."""
    sample = json.loads((ROOT / 'tests/fixtures/nvidia-smi-mig.json').read_text())

    def probe(self, query, listing):
        def command(argv, timeout):
            if argv[1].startswith('--query-gpu=index,'):
                self.assertIn('mig.mode.current', argv[1])
                return query
            if argv[1:] == ['-L']:
                if isinstance(listing, Exception):
                    raise listing
                return listing
            return self.sample['computeApps'] if argv[1].startswith('--query-compute-apps') else ''
        with patch.object(probe, 'command', side_effect=command):
            return probe.probe_gpus()['gpus']

    def test_split_cards_report_mode_and_instance_count(self):
        gpus = self.probe(self.sample['probeQuery'], self.sample['list'])
        self.assertEqual([(g['index'], g['mig'], g['utilization'], g['memoryTotalMiB']) for g in gpus],
                         [(i, {'enabled': True, 'instances': 0}, None, 85651) for i in range(4)])
        self.assertTrue(all(g['processesAvailable'] for g in gpus))
        gpus = self.probe(self.sample['probeQuery'], self.sample['listWithInstances'])
        self.assertEqual([g['mig']['instances'] for g in gpus], [2, 1, 0, 0])

    def test_unknown_instance_count_stays_unknown_and_whole_cards_carry_no_mig_field(self):
        gpus = self.probe(self.sample['probeQuery'], subprocess.SubprocessError('nvidia-smi -L failed'))
        self.assertEqual({g['mig']['instances'] for g in gpus}, {None})
        whole = self.probe('0, GPU-a, NVIDIA RTX 4090, 24564, 3, 0, [N/A]\n1, GPU-b, NVIDIA A100, 81920, 3, 5, Disabled\n',
                           AssertionError('no -L without a split card'))
        self.assertEqual([('mig' in g, g['utilization']) for g in whole], [(False, 0), (False, 5)])


if __name__ == '__main__':
    unittest.main()
