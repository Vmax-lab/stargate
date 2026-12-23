#!/usr/bin/python3 -IB
"""STARGATE MIG helper: the only root step of on-demand half cards.

Installed by deploy/node/install.py as /usr/local/sbin/stargate-mig (root,
0755). The scheduler account may run it through one sudoers rule, the same way
the release entry is reached. It never runs a shell and only knows these
operations, each on one card from the root-owned list the installer writes:

  status                      each card's MIG mode and GPU instance IDs
  enable  CARD-UUID           nvidia-smi -i N -mig 1
  disable CARD-UUID           nvidia-smi -i N -mig 0
  create  CARD-UUID PROFILE   nvidia-smi mig -i N -cgi PROFILE -C
  destroy CARD-UUID GI        nvidia-smi mig -i N -gi GI -dci, then -dgi

Everything else (a busy card, no room left) is refused by nvidia-smi itself;
the helper only puts the reason in plain words. Output is one JSON line.
"""
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

CARDS = Path('/etc/stargate/mig-cards.json')
SMI = '/usr/bin/nvidia-smi'
MODPROBE = '/usr/bin/nvidia-modprobe'
GPUS = Path('/proc/driver/nvidia/gpus')
CAPS = Path('/proc/driver/nvidia/capabilities')
TIMEOUT = 30
CARD = re.compile(r'GPU-[0-9A-Fa-f][0-9A-Fa-f-]{7,63}')
NUMBER = re.compile(r'[0-9]{1,2}')
# nvidia-smi wording -> what the scheduler shows people.
REASONS = (
    (re.compile(r'in use|busy', re.I), '卡上还有程序在用，等它结束后再切换'),
    (re.compile(r'insufficient permission|no permission|not permitted', re.I), '没有切分显卡的权限，请联系管理员'),
    (re.compile(r'insufficient resources|no space|not enough', re.I), '这张卡上没有空位再切一个半张卡'),
    (re.compile(r'not supported', re.I), '这张卡不支持切分'),
    (re.compile(r'reset|reboot', re.I), '切分模式要重启显卡后才生效，请联系管理员'),
)


class Refused(Exception):
    pass


def reply(value, code=0):
    print(json.dumps(value, ensure_ascii=False))
    raise SystemExit(code)


def managed():
    """Cards this server lets the platform split, from the root-owned list."""
    try:
        info = CARDS.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise Refused('切分卡清单的权限不对，请联系管理员重新安装节点')
        cards = json.loads(CARDS.read_text()).get('cards')
    except (OSError, ValueError, AttributeError) as error:
        raise Refused('读不到切分卡清单，请联系管理员重新安装节点') from error
    if not isinstance(cards, list) or not all(isinstance(card, str) and CARD.fullmatch(card) for card in cards):
        raise Refused('切分卡清单格式不对，请联系管理员重新安装节点')
    return cards


def smi(*args):
    try:
        return subprocess.run([SMI, *args], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              timeout=TIMEOUT, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    except subprocess.TimeoutExpired as error:
        raise Refused('显卡驱动 30 秒内没有响应，稍后会再试') from error
    except OSError as error:
        raise Refused('找不到 nvidia-smi，请联系管理员') from error


def plain(result):
    text = (result.stdout + '\n' + result.stderr).strip()
    for pattern, reason in REASONS:
        if pattern.search(text):
            return reason
    line = next((line.strip() for line in text.splitlines() if line.strip()), '没有输出')
    return '切分没有完成：' + line[:160]


def card_index(uuid):
    result = smi('--query-gpu=index,uuid', '--format=csv,noheader')
    if result.returncode:
        raise Refused(plain(result))
    for line in result.stdout.splitlines():
        index, _, found = (part.strip() for part in line.partition(','))
        if found.lower() == uuid.lower() and index.isdecimal():
            return index
    raise Refused('这台服务器上没有这张卡')


def modes(index):
    result = smi('--query-gpu=mig.mode.current,mig.mode.pending', '--format=csv,noheader', '-i', index)
    current, _, pending = (part.strip() for part in result.stdout.strip().partition(','))
    return {'current': current or None, 'pending': pending or None}


def device_minor(uuid):
    for information in GPUS.glob('*/information'):
        try:
            text = information.read_text()
        except OSError:
            continue
        if re.search(r'^GPU UUID:\s*' + re.escape(uuid) + r'\s*$', text, re.M | re.I):
            found = re.search(r'^Device Minor:\s*([0-9]+)\s*$', text, re.M)
            return int(found.group(1)) if found else None
    return None


def access_nodes(uuid, gi, ci):
    """The container toolkit's way to make a new instance's /dev/nvidia-caps nodes; best effort."""
    minor = device_minor(uuid)
    if minor is None:
        return
    for path in (CAPS / f'gpu{minor}/mig/gi{gi}/access', CAPS / f'gpu{minor}/mig/gi{gi}/ci{ci}/access'):
        try:
            subprocess.run([MODPROBE, '-f', str(path)], stdin=subprocess.DEVNULL, capture_output=True,
                           timeout=10, env={'PATH': '/usr/bin:/bin'})
        except (OSError, subprocess.SubprocessError):
            pass


def instances(index):
    """GPU instance IDs on a card from `nvidia-smi mig -lgi` (none: empty)."""
    result = smi('mig', '-i', index, '-lgi')
    return {int(found.group(1)) for found in re.finditer(r'^\|\s*\d+\s+MIG\s+\S+\s+\d+\s+(\d+)\s', result.stdout, re.M)}


def run(argv):
    if not argv:
        raise Refused('用法：status | enable 卡 | disable 卡 | create 卡 规格 | destroy 卡 GI')
    operation, arguments = argv[0], argv[1:]
    cards = managed()
    if operation == 'status' and not arguments:
        result = []
        for uuid in cards:
            try:
                index = card_index(uuid)
                # Only root may list GPU instances once a card has any.
                result.append({'uuid': uuid, **modes(index), 'gis': sorted(instances(index))})
            except Refused as error:
                result.append({'uuid': uuid, 'error': str(error)})
        return {'cards': result}
    shapes = {'enable': 0, 'disable': 0, 'create': 1, 'destroy': 1}
    if operation not in shapes or len(arguments) != 1 + shapes[operation]:
        raise Refused('不认识的操作')
    uuid, numbers = arguments[0], arguments[1:]
    if not CARD.fullmatch(uuid) or uuid not in cards:
        raise Refused('这张卡不归平台切分')
    if not all(NUMBER.fullmatch(number) for number in numbers):
        raise Refused('参数只能是数字')
    index = card_index(uuid)
    if operation in ('enable', 'disable'):
        result = smi('-i', index, '-mig', '1' if operation == 'enable' else '0')
        if result.returncode:
            raise Refused(plain(result))
        return modes(index)
    if operation == 'create':
        result = smi('mig', '-i', index, '-cgi', numbers[0], '-C')
        gi = re.search(r'GPU instance ID\s+(\d+)', result.stdout)
        ci = re.search(r'compute instance ID\s+(\d+)', result.stdout)
        if result.returncode or not gi or not ci:
            if gi:
                # Never leave a GPU instance without its compute instance behind.
                smi('mig', '-i', index, '-gi', gi.group(1), '-dgi')
            raise Refused(plain(result))
        access_nodes(uuid, gi.group(1), ci.group(1))
        return {'gi': int(gi.group(1)), 'ci': int(ci.group(1))}
    gi = numbers[0]
    smi('mig', '-i', index, '-gi', gi, '-dci')
    result = smi('mig', '-i', index, '-gi', gi, '-dgi')
    if result.returncode and int(gi) in instances(index):
        raise Refused(plain(result))
    # Removing an instance that is already gone counts as done.
    return {'destroyed': int(gi)}


def main():
    os.umask(0o022)
    try:
        reply(run(sys.argv[1:]))
    except Refused as error:
        reply({'error': str(error)}, 1)


if __name__ == '__main__':
    main()
