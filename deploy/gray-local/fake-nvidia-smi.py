#!/usr/bin/env python3
"""SIMULATED nvidia-smi for the gray stack's cpu tier only (never installed on
real nodes). Answers exactly the CSV queries the node programs and GPUQ issue,
for the fake GPUs listed in /etc/gray-sim/gpus.json. Like the real tool it
only shows GPUs whose device node exists here, so a sandbox or container sees
exactly its allocated GPUs. Compute processes: none, nothing runs on a
simulated GPU.

A GPU entry with "mig": [{"uuid": "MIG-...", "gi": 1, "ci": 0, "memory": 4096}]
is a card in MIG mode split into those slices: -L lists them and -q -x gives
their GPU/compute instance IDs and memory, in NVIDIA's documented formats."""
import json
import os
import sys

GPUS = [g for g in json.load(open('/etc/gray-sim/gpus.json')) if os.path.exists(f"/dev/nvidia{g['minor']}")]
args = sys.argv[1:]
query = next((a.split('=', 1) for a in args if a.startswith('--query-')), None)
ids = next((args[i + 1].split(',') for i, a in enumerate(args) if a in ('--id', '-i') and i + 1 < len(args)), None)
if '-q' in args and '-x' in args:
    print('<?xml version="1.0" ?>\n<nvidia_smi_log>')
    for gpu in GPUS:
        if ids and gpu['uuid'] not in ids and str(gpu['index']) not in ids:
            continue
        print(f"<gpu id=\"{gpu['pci']}\"><uuid>{gpu['uuid']}</uuid><minor_number>{gpu['minor']}</minor_number><mig_devices>")
        for number, item in enumerate(gpu.get('mig', [])):
            print(f"<mig_device><index>{number}</index><gpu_instance_id>{item['gi']}</gpu_instance_id>"
                  f"<compute_instance_id>{item['ci']}</compute_instance_id><fb_memory_usage><total>{item['memory']} MiB</total>"
                  f"<reserved>0 MiB</reserved><used>0 MiB</used><free>{item['memory']} MiB</free></fb_memory_usage></mig_device>")
        print('</mig_devices><processes></processes></gpu>')
    print('</nvidia_smi_log>')
    raise SystemExit(0)
if not query:
    for gpu in GPUS:
        print(f"GPU {gpu['index']}: {gpu['name']} (UUID: {gpu['uuid']})")
        for number, item in enumerate(gpu.get('mig', [])):
            print(f"  MIG {item.get('profile', '1g.42gb')}     Device  {number}: (UUID: {item['uuid']})")
    raise SystemExit(0)
kind, fields = query[0], query[1].split(',')
if kind == '--query-compute-apps':
    raise SystemExit(0)
if kind != '--query-gpu':
    print(f'gray-sim: unsupported query {kind}', file=sys.stderr)
    raise SystemExit(2)
values = {'index': lambda g: g['index'], 'uuid': lambda g: g['uuid'], 'name': lambda g: g['name'],
          'pci.bus_id': lambda g: g['pci'],
          'memory.total': lambda g: 8192, 'memory.used': lambda g: 0, 'memory.free': lambda g: 8192,
          'utilization.gpu': lambda g: '[N/A]' if 'mig' in g else 0, 'temperature.gpu': lambda g: 30, 'power.draw': lambda g: 10.0,
          'power.limit': lambda g: 100.0, 'mig.mode.current': lambda g: 'Enabled' if 'mig' in g else '[N/A]'}
for gpu in GPUS:
    if ids and gpu['uuid'] not in ids and str(gpu['index']) not in ids:
        continue
    row = []
    for field in fields:
        if field not in values:
            print(f'gray-sim: unsupported field {field}', file=sys.stderr)
            raise SystemExit(2)
        row.append(str(values[field](gpu)))
    print(', '.join(row))
