"""Keep the platform's NVIDIA CDI file on the loaded driver.

Root runs this at every boot and node install.  The file is generated once,
so after a driver upgrade and reboot it still names the old driver's
libraries and every container fails with "cannot stat
libEGL_nvidia.so.<old version>".  When the driver it names is not the loaded
one, regenerate it with nvidia-ctk.  Keep only whole cards named by UUID,
the only names the platform selects.  It never stops a boot or an install:
when it cannot refresh, it says why and keeps the file.
"""
import argparse, json, os, re, subprocess, tempfile
from pathlib import Path

# Every driver ships these two, versioned with the driver itself.
DRIVER_LIBRARY = re.compile(r'/lib(?:cuda|nvidia-ml)\.so\.(\d+\.\d+(?:\.\d+)?)$')


def driver_versions(spec):
    edits = [spec.get('containerEdits') or {}, *[d.get('containerEdits') or {} for d in spec.get('devices') or []]]
    return {m.group(1) for edit in edits for mount in edit.get('mounts') or []
            for m in [DRIVER_LIBRARY.search(str(mount.get('hostPath', '')))] if m}


def loaded_version(path):
    try:
        return Path(path).read_text().strip() or None
    except OSError:
        return None


def generate(ctk):
    with tempfile.TemporaryDirectory(prefix='stargate-cdi-') as folder:
        output = Path(folder) / 'nvidia.json'
        subprocess.run([ctk, 'cdi', 'generate', '--format=json', '--device-name-strategy=uuid', '--output=' + str(output)],
                       check=True, capture_output=True, timeout=60)
        spec = json.loads(output.read_text())
    spec['devices'] = [d for d in spec.get('devices') or [] if str(d.get('name', '')).startswith('GPU-')]
    return spec


def publish(path, spec):
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o644
    # Podman reads every .json in this folder, so the temporary name must not end in .json.
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name + '.', suffix='.tmp', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(spec, stream, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        if os.geteuid() == 0:
            os.chown(temporary, 0, 0)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def refresh(path, *, ctk='/usr/bin/nvidia-ctk', version_file='/sys/module/nvidia/version'):
    path = Path(path)
    try:
        old = driver_versions(json.loads(path.read_text()))
    except (OSError, ValueError):
        old = set()
    loaded = loaded_version(version_file)
    if loaded and old == {loaded}:
        return f'{path} 已对应当前驱动 {loaded}，不用更新。'
    try:
        spec = generate(ctk)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        return f'{path} 没有更新：nvidia-ctk 生成失败（{type(error).__name__}），原文件保留。'
    # nvidia-ctk loads the driver, so the version is readable now even if it was not before.
    loaded = loaded_version(version_file)
    if not spec['devices'] or not loaded or driver_versions(spec) != {loaded}:
        return f'{path} 没有更新：生成结果和已加载驱动 {loaded or "未知"} 对不上，原文件保留。'
    publish(path, spec)
    return f'{path} 已从驱动 {"、".join(sorted(old)) or "未知"} 更新为 {loaded}。'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--spec', action='append', required=True)
    parser.add_argument('--nvidia-ctk', default='/usr/bin/nvidia-ctk')
    parser.add_argument('--driver-version-file', default='/sys/module/nvidia/version')
    args = parser.parse_args(argv)
    for spec in dict.fromkeys(args.spec):
        try:
            print(refresh(spec, ctk=args.nvidia_ctk, version_file=args.driver_version_file), flush=True)
        except Exception as error:
            print(f'{spec} 没有更新：{type(error).__name__}: {error}', flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
