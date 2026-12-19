#!/usr/bin/env python3
"""Install a node package locally. SSH and package transport belong to the caller.

The JSON config is administrator-owned input, never an RPC request. Each release
keeps its own real pyz/config paths: restarting the daemon leaves job units and
their lazily imported SDK files alone. No user data or database is rolled back.
"""
import argparse
import base64
import fcntl
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic(path, data, mode=0o600, owner=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.install-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(stream.fileno(), mode)
            if owner is not None:
                os.fchown(stream.fileno(), *owner)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()


def data_path(path, mounts):
    """Use the same real mount + root-device boundary as node/local-data.py."""
    target = Path(path).resolve()
    existing = target
    while not existing.exists():
        existing = existing.parent
    candidates = []
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        raw = line.split(' - ', 1)[0].split()[4]
        mount = Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), raw))
        if mount == existing or mount in existing.parents:
            candidates.append(mount)
    mount = max(candidates, key=lambda p: len(p.parts))
    if mount not in [Path(p).resolve(strict=True) for p in mounts] or existing.stat().st_dev == Path('/').stat().st_dev:
        raise ValueError('安装和数据目录必须位于配置的数据盘，不能使用系统盘。')
    if shutil.disk_usage(existing).free < 64 * 1024**3:
        raise ValueError('数据盘可用空间不足 64GiB，请先释放空间。')
    return target


ROOT_PROGRAMS = ('node/quota-sample.py', 'node/quota-ids.py', 'node/quota-limits.py', 'node/mig-helper.py',
                 'node/cdi-refresh.py', 'node/local-import-helper.py')
CONSOLE_USERNAME_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')


def has_real_desktop(home):
    if not home:
        return False
    home_path = Path(home)
    if not home_path.is_absolute():
        return False
    for name in ('Desktop', '桌面'):
        try:
            info = os.lstat(home_path / name)
        except OSError:
            continue
        if stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode):
            return True
    return False


def unpack(package, destination):
    """Accept a build-node-release directory or a single-node tar archive.

    Returns the bytes of ROOT_PROGRAMS as read from the root-owned package,
    never from the staging tree the service account will own.
    """
    programs = {}
    if package.is_dir():
        for source in package.rglob('*'):
            target = destination / source.relative_to(package)
            info = source.lstat()
            if stat.S_ISDIR(info.st_mode):
                target.mkdir(parents=True, exist_ok=True)
            elif stat.S_ISREG(info.st_mode):
                data = source.read_bytes()
                if source.relative_to(package).as_posix() in ROOT_PROGRAMS:
                    programs[source.name] = data
                atomic(target, data, stat.S_IMODE(info.st_mode))
            else:
                raise ValueError('节点包只接受普通文件和目录，不能包含链接。')
    else:
        with tarfile.open(package) as archive:
            members = archive.getmembers()
            manifest = next(PurePosixPath(m.name) for m in members if PurePosixPath(m.name).name == 'manifest.json')
            prefix = manifest.parent
            for member in members:
                path = PurePosixPath(member.name)
                if path.is_absolute() or '..' in path.parts or not (member.isdir() or member.isfile()):
                    raise ValueError('节点包路径不能越出发布目录或包含链接。')
                if path == prefix or path in prefix.parents:
                    continue
                relative = path.relative_to(prefix)
                target = destination / str(relative)
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    with archive.extractfile(member) as source:
                        data = source.read()
                    if relative.as_posix() in ROOT_PROGRAMS:
                        programs[relative.name] = data
                    atomic(target, data, member.mode)
    return programs


def profile_manifest(manifest, name):
    """Teams use the full-service profile under their own fixed name."""
    if re.fullmatch(r'team-[a-z0-9][a-z0-9-]{0,31}', name):
        return json.loads(json.dumps(manifest['profiles']['7IM']).replace('7IM', name))
    return manifest['profiles'][name]


class Installer:
    system_units = Path('/etc/systemd/system')
    libexec = Path('/usr/local/libexec/stargate')
    policy = Path('/etc/containers/policy.json')
    mig_program = Path('/usr/local/sbin/stargate-mig')
    mig_cards = Path('/etc/stargate/mig-cards.json')
    mig_sudoers = Path('/etc/sudoers.d/stargate-mig')
    local_import_program = Path('/usr/local/sbin/stargate-local-import')
    local_import_config = Path('/etc/stargate/local-import.json')
    local_import_sudoers = Path('/etc/sudoers.d/stargate-local-import')
    visudo = '/usr/sbin/visudo'
    setfacl = '/usr/bin/setfacl'
    health_attempts = 30
    health_delay = 1

    def __init__(self, config):
        self.config = config
        self.account = pwd.getpwnam(config['account'])
        self.owner = (self.account.pw_uid, self.account.pw_gid)
        self.home = Path(self.account.pw_dir)
        self.root = Path(config['releaseRoot']).resolve()
        self.current = self.root / 'current'
        self.environment = {'HOME': str(self.home), 'PATH': '/usr/bin:/bin',
                            'XDG_RUNTIME_DIR': f'/run/user/{self.owner[0]}',
                            'DBUS_SESSION_BUS_ADDRESS': f'unix:path=/run/user/{self.owner[0]}/bus',
                            **config.get('environment', {})}

    def run(self, argv, *, user=False, check=True, timeout=90):
        if user:
            argv = ['/usr/sbin/runuser', '-u', self.account.pw_name, '--', '/usr/bin/env',
                    *[f'{k}={v}' for k, v in self.environment.items()], *map(str, argv)]
        try:
            result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            if not check:
                return subprocess.CompletedProcess(argv, 124, '', '等待超时')
            raise RuntimeError('节点安装命令等待超时，请在节点查看服务日志后重试。') from None
        if check and result.returncode:
            # argv may contain private proxy credentials. Do not send those
            # back to the release caller as part of CalledProcessError text.
            raise RuntimeError(f'节点安装命令未完成（返回码 {result.returncode}），请在节点查看服务日志后重试。')
        return result

    def systemctl(self, scope, *args, check=True):
        return self.run(['/usr/bin/systemctl', *(['--user'] if scope == 'user' else []), *args],
                        user=scope == 'user', check=check)

    def directory(self, path, owner=None, mode=0o700):
        path = Path(path)
        missing = []
        cursor = path
        while not cursor.exists():
            missing.append(cursor)
            cursor = cursor.parent
        for item in reversed(missing):
            item.mkdir(mode=mode)
            item.chmod(mode)
            os.chown(item, *(self.owner if owner is None else owner))

    def select(self, target):
        if target is None:
            self.current.unlink(missing_ok=True)
        else:
            temporary = self.root / ('.current-' + uuid.uuid4().hex)
            try:
                temporary.symlink_to(target)
                os.replace(temporary, self.current)
            finally:
                temporary.unlink(missing_ok=True)
        sync_directory(self.root)

    def quota_ranges(self):
        """Data roots on one disk must not hand out the same project IDs."""
        registries = [Path(root) / 'quota/ids.json' for root in dict.fromkeys(
            str(Path(profile['root']).resolve()) for profile in self.config['profiles'].values())]
        used = {json.loads(path.read_text())['next'] // 10_000_000 for path in registries if path.exists()}
        for path in registries:
            if path.exists():
                continue
            block = next(number for number in range(429) if number not in used)
            used.add(block)
            if block:
                self.directory(path.parent)
                atomic(path, encoded({'next': block * 10_000_000, 'ids': {}}), owner=self.owner)

    def inbox_for_profile(self, profile, mounts):
        datasets_dir = data_path(profile['datasetsRoot'], mounts)
        raw = profile.get('datasetInboxRoot')
        if raw is None:
            raw = str(Path(profile['datasetsRoot']).parent / '数据集入口')
        if not isinstance(raw, str) or not raw:
            return None
        raw_path = Path(raw)
        if not raw_path.is_absolute() or '..' in raw_path.parts or raw_path.is_symlink():
            return None
        try:
            target = data_path(raw_path, mounts)
        except ValueError:
            return None
        if target == datasets_dir or datasets_dir in target.parents or target in datasets_dir.parents:
            return None
        existing = target
        while not existing.exists():
            existing = existing.parent
        if existing.stat().st_dev != datasets_dir.stat().st_dev:
            return None
        return target

    def primary_inbox(self):
        mounts = self.config['dataMountPoints']
        profiles = self.config['profiles']
        has_team = any(key.startswith('team-') for key in profiles)
        ordered = [cfg for name, cfg in profiles.items() if not has_team or name.startswith('team-')]
        for profile in ordered:
            inbox = self.inbox_for_profile(profile, mounts)
            if inbox is not None:
                return inbox
        return None

    def resolve_console_user(self):
        configured = self.config.get('consoleUser')
        if configured is not None:
            if not isinstance(configured, str) or not CONSOLE_USERNAME_RE.fullmatch(configured):
                raise ValueError('安装配置中的 consoleUser 无效，须为本地用户名或 null。')
            try:
                entry = pwd.getpwnam(configured)
            except KeyError:
                raise ValueError(f'安装配置中的 consoleUser 账号不存在：{configured}') from None
            if entry.pw_uid == 0:
                raise ValueError('安装配置中的 consoleUser 不能是 root。')
            if entry.pw_name == self.account.pw_name or entry.pw_uid == self.account.pw_uid:
                return None, f'机房桌面用户 {entry.pw_name} 与节点账号相同，保持单账号本机导入行为。'
            return entry, f'按安装配置启用机房桌面用户 {entry.pw_name}（uid={entry.pw_uid}）。'
        excluded = {self.account.pw_name, 'stargate-release'}
        for field in ('releaseAccount', 'release_account'):
            value = self.config.get(field)
            if isinstance(value, str) and value:
                excluded.add(value)
        candidates = []
        seen = set()
        for entry in pwd.getpwall():
            if not (1000 <= entry.pw_uid <= 59999):
                continue
            if entry.pw_name in excluded or entry.pw_uid == self.account.pw_uid or entry.pw_name in seen:
                continue
            if not has_real_desktop(entry.pw_dir):
                continue
            seen.add(entry.pw_name)
            candidates.append(entry)
        if len(candidates) == 1:
            chosen = candidates[0]
            return chosen, f'自动识别到机房桌面用户 {chosen.pw_name}（uid={chosen.pw_uid}）。'
        if not candidates:
            return None, '未识别到独立机房桌面用户（没有除节点和发布账号外带桌面目录的本地普通账号），保持单账号本机导入行为。'
        names = '、'.join(sorted(item.pw_name for item in candidates))
        return None, f'识别到多个带桌面目录的本地普通账号（{names}），未自动启用跨账号本机导入；如需启用请在安装配置中显式指定 consoleUser。'

    def inbox_ancestors(self, inbox_path):
        mounts = [Path(p).resolve() for p in self.config['dataMountPoints']]
        mount = max((m for m in mounts if m in inbox_path.parents), key=lambda m: len(m.parts), default=None)
        if mount is None:
            return []
        inbox_dev = os.stat(inbox_path).st_dev
        ancestors = []
        cursor = inbox_path.parent
        while cursor != mount and cursor != cursor.parent:
            if os.stat(cursor).st_dev != inbox_dev:
                break
            ancestors.append(cursor)
            cursor = cursor.parent
        ancestors.reverse()
        return ancestors

    def apply_inbox_acls(self, inbox_path, console_user):
        if inbox_path is None or console_user is None:
            return True, None

        def run_setfacl(spec, target):
            try:
                result = self.run([self.setfacl, '-m', spec, str(target)], check=False)
            except OSError:
                return False, f'系统缺少 setfacl，机房桌面用户 {console_user.pw_name} 无法访问数据集入口；请安装 acl 工具后重新安装节点。'
            if result.returncode:
                detail = (result.stderr or result.stdout or '').strip()
                line = next((part.strip() for part in detail.splitlines() if part.strip()), f'返回码 {result.returncode}')
                return False, f'为机房桌面用户 {console_user.pw_name} 设置入口 ACL 失败（{line[:160]}），入口对桌面用户不可用；请检查文件系统 ACL 支持后重新安装节点。'
            return True, None

        for ancestor in self.inbox_ancestors(inbox_path):
            info = os.stat(ancestor)
            can_enter = bool(info.st_mode & stat.S_IXOTH) or (
                info.st_uid == console_user.pw_uid and bool(info.st_mode & stat.S_IXUSR))
            if not can_enter:
                ok, reason = run_setfacl(f'u:{console_user.pw_name}:--x', ancestor)
                if not ok:
                    return False, reason
        spec = (f'u:{console_user.pw_name}:rwx,'
                f'd:u:{console_user.pw_name}:rwx,'
                f'd:u:{self.account.pw_name}:rwx,'
                f'd:m:rwx')
        return run_setfacl(spec, inbox_path)

    def _desktop_links_for(self, home_dir, owner, inbox_path):
        dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        link_name = '数据集入口'
        for name in ('Desktop', '桌面'):
            desktop = home_dir / name
            try:
                dir_fd = os.open(desktop, dir_flags)
            except OSError:
                continue
            try:
                try:
                    existing = os.stat(link_name, dir_fd=dir_fd, follow_symlinks=False)
                except FileNotFoundError:
                    existing = None
                if existing is not None and not stat.S_ISLNK(existing.st_mode):
                    continue
                if (existing is not None and os.readlink(link_name, dir_fd=dir_fd) == str(inbox_path)
                        and (existing.st_uid, existing.st_gid) == owner):
                    continue
                temp_name = '.dataset-inbox-' + uuid.uuid4().hex
                try:
                    os.symlink(str(inbox_path), temp_name, dir_fd=dir_fd)
                    os.chown(temp_name, *owner, dir_fd=dir_fd, follow_symlinks=False)
                    os.replace(temp_name, link_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
                    os.fsync(dir_fd)
                finally:
                    try:
                        os.unlink(temp_name, dir_fd=dir_fd)
                    except FileNotFoundError:
                        pass
            finally:
                os.close(dir_fd)

    def desktop_links(self, inbox_path, console_user=None):
        if inbox_path is None:
            return
        self._desktop_links_for(self.home, self.owner, inbox_path)
        if console_user is not None:
            self._desktop_links_for(Path(console_user.pw_dir), (console_user.pw_uid, console_user.pw_gid), inbox_path)

    def stage(self, package):
        mounts = self.config['dataMountPoints']
        for profile in self.config['profiles'].values():
            paths = {}
            for field in ('root', 'workspacesRoot', 'datasetsRoot'):
                paths[field] = data_path(profile[field], mounts)
                self.directory(paths[field])
            inbox = self.inbox_for_profile(profile, mounts)
            if inbox is not None:
                self.directory(inbox)
            # Only the installer can create a sibling on a root-owned mount.
            # Leave existing entries (including dangling links) untouched.
            datasets = paths['datasetsRoot']
            archive = datasets.with_name(datasets.name + '-outputs')
            device = datasets.stat().st_dev
            if (device != paths['root'].stat().st_dev and datasets not in (Path(m).resolve() for m in mounts)
                    and archive not in (paths['workspacesRoot'], inbox) and not os.path.lexists(archive)
                    and datasets.parent.stat().st_dev == device and data_path(archive, mounts) == archive):
                self.directory(archive / 'projects')
        self.quota_ranges()
        self.directory(data_path(self.root, mounts))
        for field in ('root', 'log_dir', 'control_dir'):
            self.directory(data_path(self.config['gpuq'][field], mounts))
        self.directory(data_path(Path(self.config['gpuq']['db_path']).parent, mounts))
        release = self.root / ('release-' + uuid.uuid4().hex)
        staging = self.root / ('.stage-' + uuid.uuid4().hex)
        staging.mkdir(mode=0o700)
        try:
            programs = unpack(Path(package), staging)
            manifest = json.loads((staging / 'manifest.json').read_text())
            scheduler = {**self.config['gpuq'], 'allowed_uid': self.owner[0],
                         'archive_path': str(release / 'gpuq.pyz')}
            atomic(staging / 'gpuq-config.json', encoded(scheduler))
            gpu = release / 'gpu'
            atomic(staging / 'gpu', ('#!/bin/sh\nexec ' + shlex.join([
                '/usr/bin/python3', '-I', '-B', scheduler['archive_path'], '--config',
                str(release / 'gpuq-config.json')]) + ' "$@"\n').encode(), 0o700)
            for name, config in self.config['profiles'].items():
                # Derived release bindings, not user data paths or resource values.
                value = {**config, 'gpu': str(gpu), 'gpuqArchive': scheduler['archive_path'],
                         'database': scheduler['db_path'], 'controlRoot': scheduler['control_dir'],
                         'dataMountPoints': mounts}
                value.pop('jobMemoryGiBPerCard', None)
                # A server with a team profile belongs to that team; our own work borrows it.
                if not name.startswith('team-') and any(key.startswith('team-') for key in self.config['profiles']):
                    value['guest'] = True
                atomic(staging / profile_manifest(manifest, name)['installedConfig'], encoded(value))
            if self.config.get('hamiLibrary'):
                source = data_path(self.config['hamiLibrary'], mounts)
                atomic(staging / 'hami/libvgpu.so', source.read_bytes(), 0o444)
            # Root-executed code comes from the package itself, not from staging.
            missing = [name for name in ROOT_PROGRAMS if PurePosixPath(name).name not in programs]
            if missing:
                raise ValueError('节点包缺少 ' + '、'.join(missing))
            self.quota_programs = programs
            for path in [staging, *staging.rglob('*')]:
                os.chown(path, *self.owner)
                if path.is_dir():
                    path.chmod(0o700)
            os.replace(staging, release)
            sync_directory(self.root)
            return release, manifest
        finally:
            if staging.exists():
                shutil.rmtree(staging)

    @staticmethod
    def unit_word(value):
        return json.dumps(str(value)).replace('%', '%%').replace('$', '$$')

    def quota_sampler(self, release):
        """Read-only project-quota sampling every minute.

        It runs a root-owned copy of the sampler, never the service-owned
        release; quota-ids.py sits beside it for the maintenance migration.
        """
        files = {str(self.libexec/name): (data, 0o644, (0, 0))
                 for name, data in self.quota_programs.items() if name not in ('mig-helper.py', 'local-import-helper.py')}
        roots = list(dict.fromkeys(str(Path(profile['root']).resolve(strict=True)) for profile in self.config['profiles'].values()))
        command = ['/usr/bin/python3', '-I', '-B', str(self.libexec/'quota-sample.py'), '--account', self.account.pw_name,
                   *[word for root in roots for word in ('--root', root)], *self.config['dataMountPoints']]
        service = ('[Unit]\nDescription=STARGATE project-quota sampler (read-only)\n[Service]\nType=oneshot\n'
                   'Nice=19\nIOSchedulingClass=idle\nUMask=0077\nExecStart=' + ' '.join(map(self.unit_word, command)) + '\n')
        timer = ('[Unit]\nDescription=STARGATE project-quota sampler\n[Timer]\nOnBootSec=30\nOnUnitActiveSec=60\n'
                 'Unit=stargate-quota-sample.service\n[Install]\nWantedBy=timers.target\n')
        files[str(self.system_units/'stargate-quota-sample.service')] = (service.encode(), 0o644, (0, 0))
        files[str(self.system_units/'stargate-quota-sample.timer')] = (timer.encode(), 0o644, (0, 0))
        return files, dict(scope='system', name='stargate-quota-sample.timer', service='stargate-quota-sample.service')

    def quota_limits(self):
        """Owner-approved STOR-002b rule. Off unless admin install config opts in."""
        policy = self.config.get('quota', {})
        minimum = policy.get('projectFilesMinBytes', 1_000_000_000)
        maximum = policy.get('projectFilesMaxBytes', 10_000_000_000_000)
        default = policy.get('projectFilesDefaultBytes', 100_000_000_000)
        headroom = policy.get('projectFilesGraceHeadroomBytes', 10_000_000_000)
        if any(type(n) is not int for n in (minimum, maximum, default, headroom)) or not 0 < minimum <= default <= maximum or headroom < 0:
            raise ValueError('安装配置中的项目文件上限范围无效。')
        command = ['/usr/bin/python3', '-I', '-B', str(self.libexec/'quota-limits.py'), '--account', self.account.pw_name,
                   '--default-bytes', default, '--min-bytes', minimum, '--max-bytes', maximum, '--headroom-bytes', headroom]
        if policy.get('projectFilesEnabled') is True:
            command.append('--enabled')
        for root, workspace in dict.fromkeys((str(Path(p['root']).resolve(strict=True)), str(Path(p.get('workspacesRoot', p['root']+'/workspaces')).resolve(strict=True))) for p in self.config['profiles'].values()):
            command += ['--root', root, '--workspaces-root', workspace]
        command += self.config['dataMountPoints']
        service = ('[Unit]\nDescription=STARGATE project-files limits (off by default)\n[Service]\nType=oneshot\n'
                   'StateDirectory=stargate-quota-limits\nStateDirectoryMode=0700\nMemoryMax=512M\nNice=19\nUMask=0077\nExecStart=' + ' '.join(map(self.unit_word, command)) + '\n')
        timer = ('[Unit]\nDescription=STARGATE project-files limits\n[Timer]\nOnBootSec=20\nOnUnitActiveSec=60\n'
                 'Unit=stargate-quota-limits.service\n[Install]\nWantedBy=timers.target\n')
        files = {str(self.system_units/'stargate-quota-limits.service'): (service.encode(), 0o644, (0, 0)),
                 str(self.system_units/'stargate-quota-limits.timer'): (timer.encode(), 0o644, (0, 0))}
        return files, dict(scope='system', name='stargate-quota-limits.timer', service='stargate-quota-limits.service')

    def cdi_refresh(self):
        """Regenerate the platform's NVIDIA CDI file at boot when the loaded
        driver changed, before the service account's units start."""
        specs = dict.fromkeys(str(p.get('personalOci', {}).get('cdiSpec') or '/etc/gpuq-console/cdi/gpuq-nvidia.json')
                              for p in self.config['profiles'].values())
        command = ['/usr/bin/python3', '-I', '-B', str(self.libexec/'cdi-refresh.py'),
                   *[word for spec in specs for word in ('--spec', spec)]]
        service = ('[Unit]\nDescription=STARGATE NVIDIA CDI refresh\n'
                   'After=systemd-modules-load.service nvidia-persistenced.service\n'
                   f'Before=user@{self.owner[0]}.service\n'
                   '[Service]\nType=oneshot\nRemainAfterExit=yes\nTimeoutStartSec=120\nUMask=0022\n'
                   'ExecStart=' + ' '.join(map(self.unit_word, command)) + '\n'
                   '[Install]\nWantedBy=multi-user.target\n')
        files = {str(self.system_units/'stargate-cdi-refresh.service'): (service.encode(), 0o644, (0, 0))}
        return files, dict(scope='system', name='stargate-cdi-refresh.service')

    def mig_helper(self):
        """On-demand half cards: the root helper, the root-owned list of cards it
        may switch, and one sudoers rule letting the scheduler account run it.
        Off (no rule) unless gpuq.mig.auto_gpu_uuids lists cards."""
        cards = list((self.config['gpuq'].get('mig') or {}).get('auto_gpu_uuids') or [])
        files = {str(self.mig_program): (self.quota_programs['mig-helper.py'], 0o755, (0, 0)),
                 str(self.mig_cards): (encoded({'cards': cards}), 0o644, (0, 0))}
        if cards:
            rule = f'{self.account.pw_name} ALL=(root) NOPASSWD: {self.mig_program}\n'.encode()
            with tempfile.NamedTemporaryFile(prefix='stargate-mig-sudoers-') as candidate:
                candidate.write(rule)
                candidate.flush()
                try:
                    checked = self.run([self.visudo, '-cqf', candidate.name], check=False)
                except OSError:
                    checked = None
            if checked is None or checked.returncode:
                raise ValueError('切分小助手的 sudoers 规则没有通过 visudo 检查，未安装；请联系管理员。')
            files[str(self.mig_sudoers)] = (rule, 0o440, (0, 0))
        elif self.mig_sudoers.exists():
            files[str(self.mig_sudoers)] = (b'# STARGATE MIG helper: off\n', 0o440, (0, 0))
        return files

    def local_import_helper(self, console_user, inbox_path):
        """Local-import helper for nodes where the desktop console user differs
        from the node account. Not installed when single-account."""
        files = {}
        if console_user is None:
            if self.local_import_sudoers.exists():
                files[str(self.local_import_sudoers)] = (b'# STARGATE local-import helper: off\n', 0o440, (0, 0))
            if self.local_import_config.exists():
                disabled = {
                    'inboxPath': None,
                    'inboxDevice': None,
                    'inboxAvailable': False,
                    'inboxUnavailableReason': None,
                    'consoleUser': None,
                    'consoleUid': None,
                    'account': self.account.pw_name,
                    'accountUid': self.account.pw_uid,
                    'accountGid': self.account.pw_gid,
                }
                files[str(self.local_import_config)] = (encoded(disabled), 0o644, (0, 0))
            return files
        rule = f'{self.account.pw_name} ALL=(root) NOPASSWD: {self.local_import_program}\n'.encode()
        with tempfile.NamedTemporaryFile(prefix='stargate-local-import-sudoers-') as candidate:
            candidate.write(rule)
            candidate.flush()
            try:
                checked = self.run([self.visudo, '-cqf', candidate.name], check=False)
            except OSError:
                checked = None
        if checked is None or checked.returncode:
            raise ValueError('本机导入小助手的 sudoers 规则没有通过 visudo 检查，未安装；请联系管理员。')
        inbox_str = str(inbox_path) if inbox_path is not None else None
        inbox_dev = os.stat(inbox_path).st_dev if inbox_path is not None and inbox_path.exists() else None
        cfg = {
            'inboxPath': inbox_str,
            'inboxDevice': inbox_dev,
            'inboxAvailable': inbox_path is not None,
            'inboxUnavailableReason': None,
            'consoleUser': console_user.pw_name,
            'consoleUid': console_user.pw_uid,
            'account': self.account.pw_name,
            'accountUid': self.account.pw_uid,
            'accountGid': self.account.pw_gid,
        }
        files[str(self.local_import_program)] = (self.quota_programs['local-import-helper.py'], 0o755, (0, 0))
        files[str(self.local_import_config)] = (encoded(cfg), 0o644, (0, 0))
        files[str(self.local_import_sudoers)] = (rule, 0o440, (0, 0))
        return files

    def bindings(self, manifest, release=None):
        delegation = self.system_units / f'user@{self.owner[0]}.service.d/50-stargate-cpuset.conf'
        files = {str(delegation): (b'[Service]\nDelegate=cpu cpuset io memory pids\n', 0o644, (0, 0))}
        unit_dir = self.home / '.config/systemd/user'
        pool = next((p.get('memoryPool') for p in self.config['profiles'].values() if p.get('memoryPool')), None)
        if pool:
            files[str(unit_dir/'gpuq-workloads.slice.d/60-stargate-resources.conf')] = (
                ('[Slice]\nMemoryMax='+str(pool['maxBytes'])+'\n').encode(), 0o644, self.owner)
            files[str(unit_dir/'gpuq-.service.d/60-stargate-resources.conf')] = (
                b'[Service]\nSlice=gpuq-workloads.slice\n', 0o644, self.owner)
        gpu_spec = {**self.config.get('gpuqService', {}), 'gpuq': True}
        specs = [{**gpu_spec, 'name': gpu_spec.get('name', 'gpuq.service'), 'scope': 'user'},
                 *self.config.get('services', [])]
        units = []
        for spec in specs:
            scope, name = spec.get('scope', 'user'), spec['name']
            owner = self.owner if scope == 'user' else (0, 0)
            directory = unit_dir if scope == 'user' else self.system_units
            seconds = spec.get('seconds')
            command = [str(self.current / 'gpu'), 'daemon'] if spec.get('gpuq') else [
                str(arg).replace('{release}', str(self.current))
                for arg in profile_manifest(manifest, spec['profile'])['serviceCommands'][0]]
            if spec.get('action'):
                # A team profile also runs its own file lane: same command, other action.
                command[-1] = spec['action']
            service = '[Service]\n'
            if scope == 'system':
                service += 'User=' + self.account.pw_name + '\n'
            if seconds:
                service += 'Type=oneshot\n'
            else:
                service += 'Restart=on-failure\nRestartSec=2\n'
            for key, value in self.environment.items():
                service += 'Environment=' + json.dumps(f'{key}={value}').replace('%', '%%') + '\n'
            service += 'ExecStart=\nExecStart=' + ' '.join(map(self.unit_word, command)) + '\nUMask=0077\n'
            if spec.get('gpuq'):
                # This setting takes one path, including spaces, not an argv word.
                service += ('WorkingDirectory=' + str(self.config['gpuq']['root']).replace('%', '%%') +
                            '\nRuntimeDirectory=gpuq\nRuntimeDirectoryMode=0700\n')
            body = '[Unit]\nDescription=STARGATE node runtime\n' + service
            body += '[Install]\nWantedBy=' + ('default.target' if scope == 'user' else 'multi-user.target') + '\n'
            files[str(directory / name)] = (body.encode(), 0o644, owner)
            # When a current installation uses an ExecStart drop-in, update that
            # installer-provided binding too; no historical command comparison.
            if spec.get('dropin'):
                files[spec['dropin']] = (service.encode(), 0o644, owner)
            target = name
            if seconds:
                target = name.removesuffix('.service') + '.timer'
                timer = f'[Timer]\nOnBootSec=15\nOnUnitActiveSec={seconds}\nUnit={name}\n[Install]\nWantedBy=timers.target\n'
                files[str(directory / target)] = (timer.encode(), 0o644, owner)
            units.append(dict(scope=scope, name=target, service=name if seconds else None))
        sampler, unit = self.quota_sampler(release or self.current)
        files.update(sampler)
        units.append(unit)
        limits, unit = self.quota_limits()
        files.update(limits)
        units.append(unit)
        files.update(self.mig_helper())
        pending = getattr(self, '_install_console', None)
        if pending is not None:
            console_user, inbox_path = pending
        else:
            console_user, _ = self.resolve_console_user()
            inbox_path = self.primary_inbox()
        files.update(self.local_import_helper(console_user, inbox_path))
        refresh, unit = self.cdi_refresh()
        files.update(refresh)
        units.append(unit)
        gpu_command = Path(self.config.get('gpuCommand', self.home / 'bin/gpu'))
        files[str(gpu_command)] = (('#!/bin/sh\nexec ' + shlex.quote(str(self.current / 'gpu')) + ' "$@"\n').encode(), 0o700, self.owner)
        if 'authorizedKeys' in self.config:
            path = self.home / '.ssh/authorized_keys'
            text = path.read_text() if path.exists() else ''
            keys = self.config['authorizedKeys']
            identities = [' '.join(entry['publicKey'].split()[:2]) for entry in keys]
            lines, inside = [], False
            for line in text.splitlines():
                if line == '# BEGIN STARGATE':
                    inside = True
                elif line == '# END STARGATE':
                    inside = False
                elif not inside and not any(key in line for key in identities):
                    lines.append(line)
            lines.append('# BEGIN STARGATE')
            for entry in keys:
                profile = entry['profile']
                env = ['/usr/bin/env', *[f'{k}={v}' for k, v in self.environment.items()]]
                if entry.get('collector'):
                    command = [*env, 'STARGATE_CORE_PROFILE=' + profile, '/usr/bin/python3', '-I', '-B',
                               str(self.current / 'node/node-probe.py')]
                else:
                    command = [*env, *[arg.replace('{release}', str(self.current))
                                       for arg in profile_manifest(manifest, profile)['entryCommand']]]
                forced = shlex.join(command).replace('\\', '\\\\').replace('"', '\\"')
                lines.append('restrict,command="' + forced + '" ' + entry['publicKey'].strip())
            files[str(path)] = (('\n'.join([*lines, '# END STARGATE']) + '\n').encode(), 0o600, self.owner)
        if not self.policy.exists():
            files[str(self.policy)] = (b'{"default":[{"type":"insecureAcceptAnything"}]}\n', 0o644, (0, 0))
        return files, units

    def capture(self, files, units):
        saved = []
        for name in files:
            path = Path(name)
            if path.exists():
                info = path.stat()
                saved.append(dict(path=name, data=base64.b64encode(path.read_bytes()).decode(),
                                  mode=stat.S_IMODE(info.st_mode), uid=info.st_uid, gid=info.st_gid))
            else:
                saved.append(dict(path=name, data=None))
        states = []
        for unit in units:
            scope, name = unit['scope'], unit['name']
            states.append(dict(**unit, active=self.systemctl(scope, 'is-active', '--quiet', name, check=False).returncode == 0,
                               enabled=self.systemctl(scope, 'is-enabled', '--quiet', name, check=False).returncode == 0))
        return dict(previous=os.readlink(self.current) if self.current.is_symlink() else None, files=saved, units=states)

    def reload(self, units):
        for scope in sorted({'system', *[u['scope'] for u in units]}):
            self.systemctl(scope, 'daemon-reload')

    def stop(self, units):
        for unit in reversed(units):
            for name in filter(None, (unit['name'], unit.get('service'))):
                stopped = self.systemctl(unit['scope'], 'stop', name, check=False)
                if stopped.returncode:
                    loaded = self.systemctl(unit['scope'], 'show', '--property=LoadState', '--value', name, check=False)
                    if loaded.stdout.strip() not in ('not-found', 'bad-setting', 'error'):
                        raise RuntimeError('节点服务未停止，未继续切换；请在节点查看服务日志。')

    def healthy(self, units):
        for attempt in range(self.health_attempts):
            active = all(self.systemctl(u['scope'], 'is-active', '--quiet', u['name'], check=False).returncode == 0 for u in units)
            gpu = self.run(['/usr/bin/nvidia-smi', '--query-gpu=uuid', '--format=csv,noheader'], user=True,
                           check=False, timeout=self.config['gpuq'].get('nvidia_timeout_seconds', 5))
            if active and gpu.returncode == 0 and gpu.stdout.strip():
                return
            if attempt + 1 < self.health_attempts:
                time.sleep(self.health_delay)
        raise RuntimeError('节点服务未启动或读不到 GPU，已停止切换；请查看服务日志后重试。')

    def restore(self, record):
        try:
            self.stop(record['units'])
        except Exception:
            # Repair files and the selector even if the broken unit cannot stop.
            pass
        # Keep --clear only when the old release had no applier/unit. Existing
        # root helpers, including an old applier, must roll back with their units.
        for item in reversed(record['files']):
            if Path(item['path'])==self.libexec/'quota-limits.py' and item['data'] is None:continue
            if item['data'] is None:
                Path(item['path']).unlink(missing_ok=True)
            else:
                atomic(item['path'], base64.b64decode(item['data']), item['mode'], (item['uid'], item['gid']))
        self.select(record['previous'])
        self.reload(record['units'])
        active = []
        for unit in record['units']:
            self.systemctl(unit['scope'], 'enable' if unit['enabled'] else 'disable', unit['name'], check=unit['enabled'])
            if unit['active']:
                # Restart also replaces a new process left alive by a failed stop.
                self.systemctl(unit['scope'], 'restart', unit['name'])
                active.append(unit)
        if active:
            self.healthy(active)

    def install(self, package):
        release, manifest = self.stage(package)
        console_user, console_reason = self.resolve_console_user()
        inbox = self.primary_inbox()
        print(f'local-import: {console_reason}', file=sys.stderr)
        self._install_console = (console_user, inbox)
        try:
            files, units = self.bindings(manifest, release)
        finally:
            self._install_console = None
        self.run(['/usr/bin/loginctl', 'enable-linger', self.account.pw_name])
        self.run(['/usr/bin/systemctl', 'start', f'user@{self.owner[0]}.service'])
        record = self.capture(files, units)
        atomic(release / 'rollback.json', encoded(record))
        acl_ok, acl_reason = True, None
        try:
            self.stop(units)
            for name, (data, mode, owner) in files.items():
                self.directory(Path(name).parent, owner=owner, mode=0o755 if owner == (0, 0) else 0o700)
                atomic(name, data, mode, owner)
            self.select(str(release))
            acl_ok, acl_reason = self.apply_inbox_acls(inbox, console_user)
            if console_user is not None and inbox is not None and not acl_ok:
                print(f'local-import: {acl_reason}', file=sys.stderr)
                updated_cfg = json.loads(self.local_import_config.read_text())
                updated_cfg['inboxAvailable'] = False
                updated_cfg['inboxUnavailableReason'] = acl_reason
                atomic(self.local_import_config, encoded(updated_cfg), 0o644, (0, 0))
            self.desktop_links(inbox, console_user=console_user if acl_ok else None)
            self.reload(units)
            if not Path(self.config['gpuq']['db_path']).exists():
                self.run([str(release / 'gpu'), '_init'], user=True)
            profile = next(iter(self.config['profiles']))
            self.run(['/usr/bin/python3', '-I', '-B', str(release/'node/refresh-resources.py'),
                      str(release/'profiles'/profile/'node-config.json')], user=True)
            for unit in units:
                self.systemctl(unit['scope'], 'enable', unit['name'])
                self.systemctl(unit['scope'], 'start', unit['name'])
            self.healthy(units)
        except BaseException:
            self.restore(record)
            raise
        local_import = {'consoleUser': console_user.pw_name if console_user is not None else None,
                        'note': console_reason}
        if console_user is not None and inbox is not None:
            local_import['inboxAvailable'] = acl_ok
            if not acl_ok:
                local_import['inboxUnavailableReason'] = acl_reason
        return dict(state='INSTALLED', release=str(release), localImport=local_import)

    def rollback(self):
        record = json.loads((self.current.resolve(strict=True) / 'rollback.json').read_text())
        if record['previous'] is None:
            raise ValueError('没有上一版发布目录，当前版本未改变。')
        self.restore(record)
        return dict(state='ROLLED_BACK', release=str(self.current.resolve()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', nargs='?', type=Path)
    parser.add_argument('--config', required=True, type=Path, help='Node-local administrator JSON; never commit it')
    parser.add_argument('--rollback', action='store_true')
    args = parser.parse_args()
    if not args.rollback and args.package is None:
        parser.error('安装时需要节点包路径')
    os.umask(0o077)
    installer = Installer(json.loads(args.config.read_text()))
    data_path(installer.root, installer.config['dataMountPoints'])
    installer.directory(installer.root)
    with (installer.root / '.install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        result = installer.rollback() if args.rollback else installer.install(args.package)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
