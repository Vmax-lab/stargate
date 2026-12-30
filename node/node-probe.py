#!/usr/bin/python3
"""Forced SSH command: read fixed GPU/GPUQ status only, never accept commands."""
import csv
import ast
from concurrent.futures import ThreadPoolExecutor
import datetime
import io
import json
import math
import os
import re
import stat
import subprocess
import unicodedata
from xml.etree import ElementTree
from pathlib import Path

import importlib.util
_spec=importlib.util.spec_from_file_location('probe_profile',Path(__file__).with_name('runtime-profile.py'))
_profile=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(_profile)
CONFIG=None
HERE=Path(__file__).resolve().parent
ENV = {"PATH": "/usr/bin:/bin", "HOME": str(Path.home()), "LANG": "C.UTF-8",
       "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}"}
MAX_PROCESSES = 512
MAX_GPU_PROCESSES = 128
MAX_HELPER_BYTES = 256 * 1024


def command(argv, timeout=10):
    result = subprocess.run(argv, env=ENV, capture_output=True, text=True, timeout=timeout)
    if result.returncode or len(result.stdout) > 2_000_000:
        raise ValueError("status command failed")
    return result.stdout






def number(value):
    """N/A and unsupported sensors are unknown, never a synthetic zero."""
    try:
        result = float(value.strip())
        return result if math.isfinite(result) and result >= 0 else None
    except (ValueError, TypeError, AttributeError):
        return None


def label(value, limit=120):
    return ''.join(c for c in str(value).strip() if ord(c) >= 32 and ord(c) != 127)[:limit]


def parse_gpus(raw):
    gpus, seen, malformed = [], set(), False
    for row in csv.reader(io.StringIO(raw)):
        if not row:
            continue
        try:
            index = int(row[0].strip())
            if len(row) < 6 or index < 0 or index in seen:
                raise ValueError('bad row')
            seen.add(index)
            uuid = row[1].strip()
            utilization = number(row[5])
            gpus.append({'index': index, 'uuid': uuid if uuid.startswith('GPU-') else None,
                         'model': label(row[2]), 'memoryTotalMiB': number(row[3]),
                         'memoryUsedMiB': number(row[4]),
                         'utilization': utilization if utilization is None or utilization <= 100 else None,
                         'temperatureC': None, 'powerDrawW': None, 'powerLimitW': None,
                         'processes': [], 'processesAvailable': False})
            # MIG mode: the card is split into instances; the count comes from -L.
            if len(row) > 6 and row[6].strip() == 'Enabled':
                gpus[-1]['mig'] = {'enabled': True, 'instances': None}
        except (ValueError, IndexError):
            malformed = True
        if len(gpus) >= 64:
            break
    return gpus, malformed


def mig_instances(raw, parents=None):
    """Usable MIG devices per GPU UUID, from the indented MIG lines of `nvidia-smi -L`.
    `parents` (optional dict) receives each MIG UUID's card UUID."""
    counts, current = {}, None
    for line in raw.splitlines():
        found = re.search(r'\(UUID: (GPU-[^)\s]+)\)\s*$', line)
        if line.startswith('GPU '):
            current = found.group(1) if found else None
            if current:
                counts[current] = 0
        elif current and line.lstrip().startswith('MIG '):
            counts[current] += 1
            device = re.search(r'\(UUID: (MIG-[^)\s]+)\)\s*$', line)
            if device and parents is not None:
                parents[device.group(1)] = current
    return counts


def parse_processes(raw):
    processes, malformed, truncated = [], False, False
    for row in csv.reader(io.StringIO(raw)):
        if not row:
            continue
        if len(processes) >= MAX_PROCESSES:
            truncated = True
            break
        try:
            # A process on a MIG slice may be reported by the slice's UUID.
            if len(row) < 4 or not row[0].strip().startswith(('GPU-', 'MIG-')):
                raise ValueError('bad row')
            pid = int(row[1].strip())
            if not 0 < pid <= 2_147_483_647:
                raise ValueError('bad pid')
            # Driver output can contain a full executable path: keep basename only.
            executable = row[2].strip()
            name = None if executable.lower() in ('', '[n/a]', 'n/a', '[not supported]', 'not supported') else label(executable.rsplit('/', 1)[-1])
            processes.append({'uuid': row[0].strip(), 'pid': pid, 'name': name,
                              'owner': None, 'memoryUsedMiB': number(row[3]), 'type': 'compute'})
        except (ValueError, IndexError):
            malformed = True
    return processes, malformed, truncated


def add_graphics(processes, parents, xml):
    """Supplement CUDA rows by physical UUID and PID, without counting the display server."""
    seen = {(parents.get(p['uuid'], p['uuid']), p['pid']) for p in processes}
    for gpu in ElementTree.fromstring(xml).findall('gpu'):
        uuid = (gpu.findtext('uuid') or '').strip()
        if not uuid.startswith('GPU-'):
            continue
        for row in gpu.findall('processes/process_info'):
            if 'G' not in (row.findtext('type') or '').strip().split('+'):
                continue
            executable = (row.findtext('process_name') or '').strip()
            if executable in ('/usr/lib/xorg/Xorg', '/usr/bin/Xorg', '/usr/libexec/Xorg'):
                continue
            pid = (row.findtext('pid') or '').strip()
            if not pid.isascii() or not pid.isdecimal() or not 0 < int(pid) <= 2_147_483_647:
                continue
            key = (uuid, int(pid))
            if key in seen:
                continue
            if len(processes) >= MAX_PROCESSES:
                return True
            seen.add(key)
            memory = (row.findtext('used_memory') or '').strip().removesuffix(' MiB')
            processes.append({'uuid': uuid, 'pid': int(pid), 'name': label(executable.rsplit('/', 1)[-1]) or None,
                              'owner': None, 'memoryUsedMiB': number(memory), 'type': 'graphics'})
    return False


def process_metadata(pids):
    if not pids:
        return {}
    # Fixed fields only: never args, command lines, environments or executable paths.
    raw = command(['/usr/bin/ps', '-p', ','.join(str(pid) for pid in sorted(pids)),
                   '-o', 'pid=,user=,comm='], 2)
    result = {}
    for line in raw.splitlines()[:MAX_PROCESSES]:
        fields = line.split(None, 2)
        if len(fields) != 3:
            continue
        try:
            pid = int(fields[0])
        except ValueError:
            continue
        if pid in pids:
            result[pid] = {'owner': label(fields[1], 80), 'name': label(fields[2].rsplit('/', 1)[-1])}
    return result


def probe_gpus():
    output = {'gpus': []}
    try:
        raw = command(['/usr/bin/nvidia-smi',
                       '--query-gpu=index,uuid,name,memory.total,memory.used,utilization.gpu,mig.mode.current',
                       '--format=csv,noheader,nounits'], 4)
        output['gpus'], malformed = parse_gpus(raw)
        if malformed:
            output['gpuError'] = 'Some GPU status rows are unavailable'
    except (ValueError, OSError, subprocess.SubprocessError):
        output['gpus']=None
        output['gpuError'] = 'GPU status unavailable'
        return output
    by_uuid = {gpu['uuid']: gpu for gpu in output['gpus'] if gpu['uuid']}
    parents = {}
    if any('mig' in gpu for gpu in output['gpus']):
        try:
            counts = mig_instances(command(['/usr/bin/nvidia-smi', '-L'], 2), parents)
            for gpu in output['gpus']:
                if 'mig' in gpu:
                    gpu['mig']['instances'] = counts.get(gpu['uuid'])
        except (ValueError, OSError, subprocess.SubprocessError):
            pass  # The instance count stays unknown; the card is still split.
    try:
        raw = command(['/usr/bin/nvidia-smi', '--query-gpu=uuid,temperature.gpu,power.draw,power.limit',
                       '--format=csv,noheader,nounits'], 2)
        for row in csv.reader(io.StringIO(raw)):
            if len(row) == 4 and row[0].strip() in by_uuid:
                gpu = by_uuid[row[0].strip()]
                for key, value in zip(('temperatureC', 'powerDrawW', 'powerLimitW'), row[1:]):
                    gpu[key] = number(value)
    except (ValueError, OSError, subprocess.SubprocessError):
        # Sensor support differs by driver; keep the usable base card metrics.
        pass
    try:
        raw = command(['/usr/bin/nvidia-smi',
                       '--query-compute-apps=gpu_uuid,pid,process_name,used_gpu_memory',
                       '--format=csv,noheader,nounits'], 3)
        processes, malformed, truncated = parse_processes(raw)
        try:
            xml = command(['/usr/bin/nvidia-smi', '-q', '-x'], 3)
            truncated |= add_graphics(processes, parents, xml)
        except (ValueError, OSError, subprocess.SubprocessError, ElementTree.ParseError):
            # Preserve compute data on drivers without a usable XML report.
            pass
        metadata_error = False
        try:
            metadata = process_metadata({p['pid'] for p in processes})
        except (ValueError, OSError, subprocess.SubprocessError):
            metadata, metadata_error = {}, True
        for gpu in output['gpus']:
            gpu['processesAvailable'] = bool(gpu['uuid']) and not malformed and not truncated
            if not gpu['uuid']:
                gpu['processesError'] = 'GPU process matching unavailable'
            elif malformed or truncated:
                gpu['processesError'] = 'GPU process list incomplete'
            elif metadata_error:
                gpu['processesError'] = 'Process owner metadata unavailable'
        for process in processes:
            uuid = process.pop('uuid')
            gpu = by_uuid.get(uuid) or by_uuid.get(parents.get(uuid))
            if gpu is None:
                continue
            if len(gpu['processes']) >= MAX_GPU_PROCESSES:
                gpu['processesAvailable'] = False
                gpu['processesError'] = 'GPU process list incomplete'
                continue
            details = metadata.get(process['pid'], {})
            process['owner'] = details.get('owner') or None
            process['name'] = process['name'] or details.get('name') or None
            gpu['processes'].append(process)
    except (ValueError, OSError, subprocess.SubprocessError):
        for gpu in output['gpus']:
            gpu['processesError'] = 'GPU process status unavailable'
    return output


def public_task_display(value):
    if not isinstance(value,dict):return None
    actor=value.get('submitter') or {}
    if not isinstance(actor,dict):return None
    fields=((value.get('name',''),64,256,False),(value.get('description',''),2000,6000,True),
            (actor.get('name',''),32,128,False),(actor.get('username',''),24,96,False))
    for text,chars,size,multiline in fields:
        if not isinstance(text,str) or len(text)>chars or (not multiline and not text.strip()):return None
        try:
            if len(text.encode('utf8'))>size:return None
        except UnicodeError:return None
        if any(unicodedata.category(c) in ('Cc','Cf','Cs','Zl','Zp') and not(multiline and c in '\n\t') for c in text):return None
    return {'name':value.get('name',''),'description':value.get('description',''),
            'submitter':{'name':actor.get('name',''),'username':actor.get('username','')}}


def mig_slices(rows):
    """Half cards as the scheduler sees them; only plain numbers and states."""
    def count(value):
        return value if type(value) is int and 0 <= value < 2**31 else None
    result = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or count(row.get('card')) is None or count(row.get('card')) >= 64:
            continue
        job = row.get('job_id')
        result.append({'card': row['card'], 'memoryTotalMiB': count(row.get('memory_total_mb')),
                       'memoryUsedMiB': count(row.get('memory_used_mb')),
                       'jobId': job if isinstance(job, str) and len(job) <= 64 else None,
                       'state': row.get('state') if row.get('state') in ('free', 'busy', 'unusable', 'other') else 'other'})
        if len(result) >= 128:
            break
    return result


def mig_cards(rows):
    """Split cards: who switches them and, in plain words, what is wrong."""
    result = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or type(row.get('index')) is not int or not 0 <= row['index'] < 64:
            continue
        problem = row.get('problem')
        result.append({'card': row['index'],
                       'mode': row.get('mode') if row.get('mode') in ('manual', 'off', 'auto', 'error') else 'off',
                       'state': row.get('state') if row.get('state') in ('whole', 'split', 'closing') else None,
                       'problem': problem[:200] if isinstance(problem, str) else None})
        if len(result) >= 64:
            break
    return result


def sharing(rows):
    """What the scheduler would still place on each card that shared jobs already use."""
    return [{'index': row['index'], 'jobs': row['shared_jobs'], 'headroomMiB': row['sharing_headroom_mb']}
            for row in (rows if isinstance(rows, list) else [])
            if isinstance(row, dict) and all(type(row.get(key)) is int and row[key] >= 0
                                             for key in ('index', 'shared_jobs', 'sharing_headroom_mb')) and row['shared_jobs']]


def probe_gpuq():
    output = {'connected': False, 'jobs': []}
    if os.path.isfile(CONFIG['gpu']):
        try:
            status = json.loads(command([CONFIG['gpu'], "--json", "q", "--limit", "1000"], 12))
            if not isinstance(status, dict):
                raise ValueError('Invalid GPUQ status')
            daemon = status.get("daemon", {})
            jobs = status.get('jobs', [])
            if not isinstance(daemon, dict) or not isinstance(jobs, list):
                raise ValueError('Invalid GPUQ status')
            sampled, pending = [], 0
            for job in jobs:
                if not isinstance(job, dict):
                    continue
                if job.get('state') == 'PENDING':
                    if pending >= 100:
                        continue
                    pending += 1
                sampled.append(job)
            allowed = ("id", "name", "owner", "state", "gpu_count", "assigned_gpu_count",
                       "assigned_gpu_indices", "gpu_release", "server_cap", "active_attempt_id", "priority", "priority_name", "share_gpu", "created_at",
                       "yield_policy", "dispatch_mode", "restart_policy", "state_reason", "preempt_idle_only", "slice")
            output = {
                "connected": True, "health": daemon.get("health", "unknown"),
                "observeOnly": daemon.get("observe_only"),
                "capabilities": [c for c in (daemon.get('capabilities') if isinstance(daemon.get('capabilities'), list) else []) if c in ('priority-policy-v1','preempt-idle-only-v1','priority-rank-v1','preempt-opt-in-only-v1','elastic-batch-v1','gpu-placement-v1','gpu-sharing-v1','mig-slice-v1')],
                "migSlices": mig_slices(daemon.get("mig_slices")),
                "migCards": mig_cards(daemon.get("mig_cards")),
                "migOnDemandMiB": daemon["mig_slice_memory_mb"] if type(daemon.get("mig_slice_memory_mb")) is int and 0 < daemon["mig_slice_memory_mb"] < 2**31 else None,
                "schedulableIndices": daemon.get("schedulable_gpu_indices", []),
                "sharing": sharing(status.get("gpu_usage")),
                "jobs": [{**{key: job.get(key) for key in allowed},
                          **({'display_metadata':display} if (display:=public_task_display(job.get('display_metadata'))) is not None else {})}
                         for job in sampled],
                "limit": 100 + len(sampled) - pending,
            }
            output['capabilities'] += ['console-task-display-v1','console-task-display-edit-v1','console-yield-v1','console-placement-v1']
        except (ValueError, OSError, subprocess.SubprocessError):
            output["error"] = "GPUQ status unavailable"
    else:
        output["error"] = "GPUQ not installed at the managed entry point"
    return output


def process_cgroups(pid):
    """Only read cgroup membership, never commands, environments or user files."""
    if type(pid) is not int or not 0 < pid <= 2147483647:
        return None
    try:
        content = Path('/proc', str(pid), 'cgroup').read_text()
        if len(content) > 16384:
            return None
        return {part for line in content.splitlines() for part in line.split(':', 2)[-1].split('/') if part.endswith('.service')}
    except (OSError, UnicodeError):
        return None


def attach_scheduling(output):
    """Exact active-attempt cgroup match; a shared GPU/owner is not evidence."""
    units = {}
    for job in output.get('gpuq', {}).get('jobs', []):
        attempt = job.get('active_attempt_id')
        if isinstance(attempt, str) and re.fullmatch(r'A[a-f0-9]{32}', attempt) and job.get('state') in ('RUNNING', 'STARTING', 'PREEMPTING'):
            # Production generations use both A and a for the prefix. Match
            # only these two exact names for the same canonical attempt ID.
            for unit in ('gpuq-' + attempt + '.service', 'gpuq-a' + attempt[1:] + '.service'):
                units[unit] = job
    memberships = {}
    for gpu in output.get('gpus') or []:
        for process in gpu.get('processes', []):
            pid = process['pid']
            if pid not in memberships:
                memberships[pid] = process_cgroups(pid)
            matched = [units[unit] for unit in memberships[pid] or () if unit in units]
            if len(matched) != 1:
                continue  # Unknown also includes incomplete/older queue samples.
            job = matched[0]
            if gpu['index'] not in (job.get('assigned_gpu_indices') or []):
                continue
            priority = job.get('priority')
            if type(priority) is not int or not 0 <= priority <= 4:
                continue
            process['scheduling'] = {'jobId': job.get('id'), 'priority': priority, 'yieldPolicy': job.get('yield_policy')}
    return output


def probe(config=None):
    global CONFIG
    CONFIG=config if config is not None else json.loads(_profile.read_private(_profile.config_path()))
    output={"version":1,"checkedAt":datetime.datetime.now(datetime.timezone.utc).isoformat()}
    with ThreadPoolExecutor(max_workers=2) as pool:
        gpuq=pool.submit(probe_gpuq);output.update(probe_gpus());output['gpuq']=gpuq.result()
    spec=importlib.util.spec_from_file_location('probe_data',HERE/'local-data.py')
    data=importlib.util.module_from_spec(spec);spec.loader.exec_module(data)
    try:output['disks']=data.disk_samples(CONFIG)
    except (OSError,ValueError):output['disks']=None
    output['tasks']=output['gpuq'].get('jobs') if output['gpuq'].get('connected') else None
    output=attach_scheduling(output)
    jobs={j['id']:j for j in output['tasks'] or []}
    for card in output.get('gpus') or []:
        for process in card.get('processes',[]):
            job=jobs.get(process.get('scheduling',{}).get('jobId'))
            process['task']={k:job.get(k) for k in ('id','name','owner','state','display_metadata')} if job else None
    return output


if __name__ == "__main__":
    # SSH_ORIGINAL_COMMAND and stdin are intentionally ignored.
    print(json.dumps(probe(), ensure_ascii=False))
