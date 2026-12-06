#!/usr/bin/env python3
"""SIMULATED nvidia-smi for the gray stack's cpu tier only (never installed on
real nodes). Answers exactly the CSV queries the node programs and GPUQ issue,
for the fake GPUs listed in /etc/gray-sim/gpus.json. Like the real tool it
only shows GPUs whose device node exists here, so a sandbox or container sees
exactly its allocated GPUs. Compute processes: none, nothing runs on a
simulated GPU.

A GPU entry with "mig": [{"uuid": "MIG-...", "gi": 1, "ci": 0, "memory": 4096}]
is a card in MIG mode split into those slices: -L lists them and -q -x gives
their GPU/compute instance IDs and memory, in NVIDIA's documented formats.
The root MIG helper's commands (-mig 0/1, mig -cgi -C, -lgi, -dci, -dgi)
change that file the way the driver would, so gray can split cards."""
import json
import os
import sys

STATE = '/etc/gray-sim/gpus.json'
with open(STATE) as file:
    ALL = json.load(file)
GPUS = [g for g in ALL if os.path.exists(f"/dev/nvidia{g['minor']}")]
args = sys.argv[1:]
query = next((a.split('=', 1) for a in args if a.startswith('--query-')), None)
ids = next((args[i + 1].split(',') for i, a in enumerate(args) if a in ('--id', '-i') and i + 1 < len(args)), None)


def card():
    return next(g for g in GPUS if str(g['index']) == ids[0])


def save(text, code=0):
    with open(STATE, 'w') as file:
        json.dump(ALL, file)
    print(text)
    raise SystemExit(code)


if '-mig' in args:
    gpu, on = card(), args[args.index('-mig') + 1] == '1'
    if not on and gpu.get('mig'):
        print(f"Unable to disable MIG Mode for GPU {gpu['pci']}: In use by another client")
        raise SystemExit(1)
    if on:
        gpu.setdefault('mig', [])
    else:
        gpu.pop('mig', None)
    save(f"{'Enabled' if on else 'Disabled'} MIG Mode for GPU {gpu['pci']}\nAll done.")
if args[:1] == ['mig']:
    gpu = card()
    used = {item['gi'] for item in gpu.get('mig', [])}
    if '-cgi' in args:
        free = sorted({1, 2} - used)
        if 'mig' not in gpu or not free:
            print(f"Unable to create a GPU instance on GPU  {gpu['index']} using profile {args[args.index('-cgi') + 1]}: "
                  + ('Insufficient Resources' if free == [] else 'Not Supported'))
            raise SystemExit(2)
        gi = free[0]
        gpu['mig'].append({'uuid': f"MIG-{gpu['uuid'][4:-2]}{gi:02d}", 'gi': gi, 'ci': 0, 'memory': 4096})
        save(f"Successfully created GPU instance ID  {gi} on GPU  {gpu['index']} using profile MIG 1g.42gb (ID  9)\n"
             f"Successfully created compute instance ID  0 on GPU  {gpu['index']} GPU instance ID  {gi} using profile MIG 1g.42gb (ID  0)")
    if '-lgi' in args:
        if not used:
            print('No GPU instances found: Not Found')
            raise SystemExit(6)
        print('+-------------------------------------------------------+\n| GPU instances:                                        |\n'
              '| GPU   Name             Profile  Instance   Placement  |\n|                          ID       ID       Start:Size |\n'
              '|=======================================================|')
        for gi in sorted(used):
            print(f"|   {gpu['index']}  MIG 1g.42gb          9        {gi}          {(gi - 1) * 6}:6     |")
        print('+-------------------------------------------------------+')
        raise SystemExit(0)
    gi = int(args[args.index('-gi') + 1])
    if gi not in used:
        print(f"Failed to destroy {'compute' if '-dci' in args else 'GPU'} instance ID: Not Found")
        raise SystemExit(6)
    if '-dci' in args:
        print(f"Successfully destroyed compute instance ID  0 from GPU  {gpu['index']} GPU instance ID  {gi}")
        raise SystemExit(0)
    gpu['mig'] = [item for item in gpu['mig'] if item['gi'] != gi]
    save(f"Successfully destroyed GPU instance ID  {gi} from GPU  {gpu['index']}")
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
          'power.limit': lambda g: 100.0, 'mig.mode.current': lambda g: 'Enabled' if 'mig' in g else '[N/A]',
          'mig.mode.pending': lambda g: 'Enabled' if 'mig' in g else '[N/A]'}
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
