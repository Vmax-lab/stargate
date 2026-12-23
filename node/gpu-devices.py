"""Resolve allocated physical UUIDs to kernel device nodes, never GPU indices.

NVIDIA inventory/CUDA ordinals need not equal /dev/nvidiaN device minors.
Read the driver's proc records directly: NVML may be intercepted by LD_PRELOAD.
"""
from itertools import islice
import os
from pathlib import Path
import re
import stat
import subprocess

UUID = re.compile(r'GPU-[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\Z')
PCI = re.compile(r'[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-7]\Z')
MAX_GPUS = 128
MAX_INFORMATION_BYTES = 8192


def device_paths(uuids, *, proc_root=Path('/proc/driver/nvidia/gpus'), dev_root=Path('/dev')):
    """Fail closed on ambiguous/missing identity or an unexpected device node.

    Paths are test seams, not node configuration. Production callers pass only
    scheduler-owned UUIDs. No CUDA context, NVML, subprocess, or device open.
    """
    if (not isinstance(uuids, list) or not 1 <= len(uuids) <= 64
            or any(not isinstance(value, str) or not UUID.fullmatch(value) for value in uuids)):
        raise ValueError('Invalid allocated physical GPU UUIDs')
    wanted = [value.lower() for value in uuids]
    if len(set(wanted)) != len(wanted):
        raise ValueError('Duplicate allocated GPU UUID')
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    inventory, minors = {}, set()
    try:
        root = os.open(proc_root, directory_flags)
        try:
            with os.scandir(root) as entries:
                names = [entry.name for entry in islice(entries, MAX_GPUS + 1)]
            if not names or len(names) > MAX_GPUS:
                raise ValueError('GPU driver inventory is empty or oversized')
            for name in names:
                if not PCI.fullmatch(name):
                    raise ValueError('Invalid GPU driver inventory entry')
                directory = os.open(name, directory_flags, dir_fd=root)
                try:
                    descriptor = os.open('information', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
                    with os.fdopen(descriptor, 'rb') as stream:
                        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                            raise ValueError('GPU driver information is not a regular proc file')
                        content = stream.read(MAX_INFORMATION_BYTES + 1)
                    if len(content) > MAX_INFORMATION_BYTES:
                        raise ValueError('GPU driver information exceeds bound')
                finally:
                    os.close(directory)
                fields = {}
                for line in content.decode('ascii').splitlines():
                    key, separator, value = line.partition(':')
                    if separator and key.strip() in ('GPU UUID', 'Device Minor'):
                        key, value = key.strip(), value.strip()
                        if key in fields:
                            raise ValueError('Duplicate GPU driver identity field')
                        fields[key] = value
                identity, minor = fields.get('GPU UUID', ''), fields.get('Device Minor', '')
                if not UUID.fullmatch(identity) or not re.fullmatch(r'0|[1-9][0-9]{0,2}', minor) or not 0 <= int(minor) < 255:
                    raise ValueError('Invalid GPU driver UUID or device minor')
                identity, minor = identity.lower(), int(minor)
                if identity in inventory or minor in minors:
                    raise ValueError('Duplicate GPU driver UUID or device minor')
                inventory[identity] = minor
                minors.add(minor)
        finally:
            os.close(root)
        result = []
        for identity in wanted:
            if identity not in inventory:
                raise ValueError('Allocated GPU UUID is missing from driver inventory')
            minor = inventory[identity]
            device = Path(dev_root) / ('nvidia' + str(minor))
            info = device.lstat()  # Do not accept a symlink, ordinary file or renamed device.
            if (not stat.S_ISCHR(info.st_mode) or info.st_uid != 0
                    or os.major(info.st_rdev) != 195 or os.minor(info.st_rdev) != minor):
                raise ValueError('Allocated GPU device node identity mismatch')
            result.append(str(device))
        return result
    except (OSError, UnicodeError) as error:
        raise ValueError('Cannot verify allocated GPU device mapping') from error


def slice_paths(parent, gi, ci, *, proc_root=Path('/proc/driver/nvidia/gpus'), dev_root=Path('/dev'),
                minors=Path('/proc/driver/nvidia-caps/mig-minors'), caps=Path('/proc/driver/nvidia/capabilities'),
                create=None):
    """A MIG slice: its card's /dev/nvidiaN plus the GPU-instance and compute-instance
    access nodes /dev/nvidia-caps/nvidia-cap<minor>, minors from the driver's list.

    A missing access node is made by nvidia-modprobe, as the NVIDIA container
    toolkit does; nothing else is created or changed.
    """
    if not re.fullmatch(r'[0-9]{1,2}', str(gi)) or not re.fullmatch(r'[0-9]{1,2}', str(ci)):
        raise ValueError('切片编号无效，请重新提交')
    card = device_paths([parent], proc_root=proc_root, dev_root=dev_root)[0]
    minor = int(card.rsplit('nvidia', 1)[1])
    wanted = {f'gpu{minor}/gi{int(gi)}/access': None, f'gpu{minor}/gi{int(gi)}/ci{int(ci)}/access': None}
    try:
        with open(minors, 'rb') as stream:
            content = stream.read(1 << 20).decode('ascii')
    except (OSError, UnicodeError) as error:
        raise ValueError('读不到切片的设备编号，请联系管理员') from error
    for line in content.splitlines():
        name, _, value = line.strip().partition(' ')
        if name in wanted and re.fullmatch(r'[0-9]{1,7}', value):
            wanted[name] = int(value)
    if None in wanted.values():
        raise ValueError('读不到切片的设备编号，请联系管理员')
    result = [card]
    for name, cap in wanted.items():
        path = Path(dev_root) / 'nvidia-caps' / ('nvidia-cap' + str(cap))
        if not os.path.lexists(path):
            (create or _create_cap)(Path(caps) / name.replace('/gi', '/mig/gi', 1))
        try:
            info = path.lstat()
        except OSError as error:
            raise ValueError('切片的设备节点还没建好，请联系管理员') from error
        if not stat.S_ISCHR(info.st_mode) or info.st_uid != 0 or os.minor(info.st_rdev) != cap:
            raise ValueError('切片的设备节点不对，请联系管理员')
        result.append(str(path))
    return result


def _create_cap(path):
    try:
        subprocess.run(['/usr/bin/nvidia-modprobe', '-f', str(path)], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        pass
