#!/usr/bin/python3 -IB
"""STARGATE local-import root helper for separate console desktop users.

Installed by deploy/node/install.py as /usr/local/sbin/stargate-local-import
(root, 0755) only when the node has a console desktop user distinct from the
node account. The node account may run it through one sudoers rule. It never
runs a shell, never trusts paths from argv, and only knows two operations:

  adopt <folder-name>  chown entries owned by consoleUser under the configured
                       inbox folder to the node account (no symlink following,
                       no cross-device traversal, no permission/move/delete)
  usb-access           grant the node account r-x ACL on existing root-owned
                       /media/<consoleUser> and /run/media/<consoleUser> dirs

Output is always one JSON line.
"""
import contextlib
import errno
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

CONFIG = Path('/etc/stargate/local-import.json')
SETFACL = '/usr/bin/setfacl'
MEDIA_BASES = (Path('/media'), Path('/run/media'))
TIMEOUT = 15
MAX_OTHER_PATHS = 20
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
REG_OPEN_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC
USERNAME_RE = re.compile(r'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$')


class Refused(Exception):
    pass


def reply(value, code=0):
    print(json.dumps(value, ensure_ascii=False))
    raise SystemExit(code)


def valid_folder_name(value):
    if (not isinstance(value, str) or not value or value in ('.', '..')
            or value.startswith('.') or len(value.encode('utf-8')) > 255
            or re.search(r'[/\\\x00-\x1f\x7f]', value)):
        raise Refused('文件夹名称无效，不能包含路径分隔符、控制字符或以点开头。')
    return value


def valid_username(value, label):
    if not isinstance(value, str) or not USERNAME_RE.fullmatch(value):
        raise Refused(f'本机导入配置中的 {label} 无效，请联系管理员重新安装节点。')
    return value


def load_config(config_path=None, *, fstat_fn=os.fstat):
    path = CONFIG if config_path is None else Path(config_path)
    try:
        fd = os.open(path, FILE_FLAGS)
    except OSError as error:
        raise Refused('读不到本机导入配置，请联系管理员重新安装节点。') from error
    try:
        info = fstat_fn(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or (info.st_mode & 0o022):
            raise Refused('本机导入配置的权限不对，请联系管理员重新安装节点。')
        with os.fdopen(fd, 'r', encoding='utf-8') as stream:
            fd = -1
            data = json.load(stream)
    except Refused:
        raise
    except (OSError, ValueError) as error:
        raise Refused('本机导入配置格式不对，请联系管理员重新安装节点。') from error
    finally:
        if fd >= 0:
            with contextlib.suppress(OSError):
                os.close(fd)
    if not isinstance(data, dict):
        raise Refused('本机导入配置格式不对，请联系管理员重新安装节点。')
    account = valid_username(data.get('account'), '节点账号')
    console_user = valid_username(data.get('consoleUser'), '机房桌面用户')
    if account == console_user:
        raise Refused('本机导入配置中的桌面用户与节点账号相同，无需调用小助手。')
    account_uid = data.get('accountUid')
    account_gid = data.get('accountGid')
    console_uid = data.get('consoleUid')
    if (type(account_uid) is not int or account_uid <= 0
            or type(account_gid) is not int or account_gid < 0
            or type(console_uid) is not int or console_uid <= 0
            or console_uid == account_uid):
        raise Refused('本机导入配置中的账号编号无效，请联系管理员重新安装节点。')
    return {
        'inboxPath': data.get('inboxPath'),
        'inboxDevice': data.get('inboxDevice'),
        'inboxAvailable': data.get('inboxAvailable', True),
        'inboxUnavailableReason': data.get('inboxUnavailableReason'),
        'consoleUser': console_user,
        'consoleUid': console_uid,
        'account': account,
        'accountUid': account_uid,
        'accountGid': account_gid,
    }


def open_directory_nofollow(raw_path):
    if (not isinstance(raw_path, str) or not raw_path
            or re.search(r'[\x00-\x1f\x7f]', raw_path)):
        raise Refused('本机导入配置中的入口路径无效，请联系管理员重新安装节点。')
    path = Path(raw_path)
    if not path.is_absolute() or '..' in path.parts:
        raise Refused('本机导入配置中的入口路径无效，请联系管理员重新安装节点。')
    fd = os.open('/', DIR_FLAGS)
    try:
        for part in path.parts[1:]:
            child = os.open(part, DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def default_setfacl(argv):
    try:
        return subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              timeout=TIMEOUT, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    except subprocess.TimeoutExpired as error:
        raise Refused('setfacl 执行超时，请稍后重试。') from error
    except OSError as error:
        raise Refused('找不到 setfacl 命令，请联系管理员安装 acl 工具。') from error


def adopt(folder_name, cfg, *, chown_fn=os.chown, fchown_fn=os.fchown,
          stat_fn=os.stat, fstat_fn=os.fstat, open_fn=os.open):
    valid_folder_name(folder_name)
    if cfg.get('inboxAvailable') is False:
        reason = cfg.get('inboxUnavailableReason') or '本节点的数据集入口暂未对桌面用户启用，请联系管理员。'
        raise Refused(str(reason))
    inbox_path = cfg.get('inboxPath')
    inbox_device = cfg.get('inboxDevice')
    if not isinstance(inbox_path, str) or not inbox_path or type(inbox_device) is not int:
        raise Refused('本节点未配置可用的数据集入口，请联系管理员重新安装节点。')

    try:
        inbox_fd = open_directory_nofollow(inbox_path)
    except Refused:
        raise
    except OSError as error:
        raise Refused('数据集入口目录不可访问或包含软链接，已拒绝。') from error

    try:
        inbox_info = fstat_fn(inbox_fd)
        if not stat.S_ISDIR(inbox_info.st_mode):
            raise Refused('数据集入口不是目录，已拒绝。')
        if inbox_info.st_uid != cfg['accountUid']:
            raise Refused('数据集入口目录属主与配置不一致，已拒绝。')
        if inbox_info.st_dev != inbox_device:
            raise Refused('数据集入口所在设备与配置不一致，已拒绝。')

        try:
            folder_fd = open_fn(folder_name, DIR_FLAGS, dir_fd=inbox_fd)
        except FileNotFoundError as error:
            raise Refused(f'数据集入口里找不到文件夹 {folder_name}。') from error
        except OSError as error:
            if error.errno == errno.ELOOP:
                raise Refused(f'入口里的 {folder_name} 是软链接，不是真实目录，已拒绝。') from error
            if error.errno == errno.ENOTDIR:
                raise Refused(f'入口里的 {folder_name} 不是真实目录，已拒绝。') from error
            raise Refused(f'无法打开入口文件夹 {folder_name}：{error.strerror or error}') from error

        console_uid = cfg['consoleUid']
        account_uid = cfg['accountUid']
        account_gid = cfg['accountGid']
        adopted = 0
        already_owned = 0
        other_owner_count = 0
        other_owner_paths = []
        hardlinked_count = 0
        hardlinked_paths = []
        skipped_cross_device = 0
        skipped_special = 0

        def handle_fd_owner(uid, rel_path, target_fd):
            nonlocal adopted, already_owned, other_owner_count
            if uid == console_uid:
                try:
                    fchown_fn(target_fd, account_uid, account_gid)
                except OSError as error:
                    raise Refused(f'修改 {rel_path} 属主失败：{error.strerror or error}') from error
                adopted += 1
            elif uid == account_uid:
                already_owned += 1
            else:
                other_owner_count += 1
                if len(other_owner_paths) < MAX_OTHER_PATHS:
                    other_owner_paths.append(rel_path)

        def handle_symlink_owner(uid, rel_path, entry_name, parent_fd):
            nonlocal adopted, already_owned, other_owner_count
            if uid == console_uid:
                try:
                    chown_fn(entry_name, account_uid, account_gid,
                             dir_fd=parent_fd, follow_symlinks=False)
                except FileNotFoundError:
                    return
                except OSError as error:
                    raise Refused(f'修改 {rel_path} 属主失败：{error.strerror or error}') from error
                adopted += 1
            elif uid == account_uid:
                already_owned += 1
            else:
                other_owner_count += 1
                if len(other_owner_paths) < MAX_OTHER_PATHS:
                    other_owner_paths.append(rel_path)

        stack = []
        try:
            folder_info = fstat_fn(folder_fd)
            if folder_info.st_dev != inbox_device:
                raise Refused('目标文件夹跨出了入口所在设备，已拒绝。')
            handle_fd_owner(folder_info.st_uid, folder_name, folder_fd)
            stack.append((folder_fd, iter(sorted(os.listdir(folder_fd))), folder_name))
            folder_fd = -1

            while stack:
                cur_fd, entries, prefix = stack[-1]
                try:
                    entry_name = next(entries)
                except StopIteration:
                    stack.pop()
                    os.close(cur_fd)
                    continue
                rel = f'{prefix}/{entry_name}'
                try:
                    info = stat_fn(entry_name, dir_fd=cur_fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                except OSError as error:
                    raise Refused(f'读取 {rel} 属性失败：{error.strerror or error}') from error
                if info.st_dev != inbox_device:
                    skipped_cross_device += 1
                    continue
                if stat.S_ISLNK(info.st_mode):
                    handle_symlink_owner(info.st_uid, rel, entry_name, cur_fd)
                    continue
                if stat.S_ISDIR(info.st_mode):
                    try:
                        child_fd = open_fn(entry_name, DIR_FLAGS, dir_fd=cur_fd)
                    except FileNotFoundError:
                        continue
                    except OSError as error:
                        if error.errno in (errno.ELOOP, errno.ENOTDIR):
                            continue
                        raise Refused(f'无法进入目录 {rel}：{error.strerror or error}') from error
                    try:
                        cinfo = fstat_fn(child_fd)
                        if not stat.S_ISDIR(cinfo.st_mode):
                            os.close(child_fd)
                            continue
                        if cinfo.st_dev != inbox_device:
                            skipped_cross_device += 1
                            os.close(child_fd)
                            continue
                        handle_fd_owner(cinfo.st_uid, rel, child_fd)
                        child_entries = iter(sorted(os.listdir(child_fd)))
                    except BaseException:
                        os.close(child_fd)
                        raise
                    stack.append((child_fd, child_entries, rel))
                    continue
                if stat.S_ISREG(info.st_mode):
                    try:
                        file_fd = open_fn(entry_name, REG_OPEN_FLAGS, dir_fd=cur_fd)
                    except FileNotFoundError:
                        continue
                    except OSError as error:
                        if error.errno in (errno.ELOOP, errno.EISDIR, errno.ENXIO):
                            continue
                        raise Refused(f'无法打开文件 {rel}：{error.strerror or error}') from error
                    try:
                        finfo = fstat_fn(file_fd)
                        if finfo.st_dev != inbox_device:
                            skipped_cross_device += 1
                            continue
                        if not stat.S_ISREG(finfo.st_mode):
                            if not stat.S_ISDIR(finfo.st_mode):
                                skipped_special += 1
                            continue
                        if finfo.st_nlink > 1:
                            hardlinked_count += 1
                            if len(hardlinked_paths) < MAX_OTHER_PATHS:
                                hardlinked_paths.append(rel)
                            continue
                        handle_fd_owner(finfo.st_uid, rel, file_fd)
                    finally:
                        with contextlib.suppress(OSError):
                            os.close(file_fd)
                    continue
                # FIFO, socket, block/char device: never chown; count and report.
                skipped_special += 1
        finally:
            if folder_fd >= 0:
                with contextlib.suppress(OSError):
                    os.close(folder_fd)
            while stack:
                fd_to_close, _, _ = stack.pop()
                with contextlib.suppress(OSError):
                    os.close(fd_to_close)
    finally:
        with contextlib.suppress(OSError):
            os.close(inbox_fd)

    failed = other_owner_count > 0 or hardlinked_count > 0
    summary = {
        'ok': not failed,
        'operation': 'adopt',
        'folder': folder_name,
        'adopted': adopted,
        'alreadyOwned': already_owned,
        'otherOwnerCount': other_owner_count,
        'otherOwnerPaths': other_owner_paths,
        'hardlinkedCount': hardlinked_count,
        'hardlinkedPaths': hardlinked_paths,
        'skippedCrossDevice': skipped_cross_device,
        'skippedSpecial': skipped_special,
    }
    if failed:
        reasons = []
        if hardlinked_count > 0:
            sample = '、'.join(hardlinked_paths[:5])
            extra = f' 等共 {hardlinked_count} 项' if hardlinked_count > 5 else ''
            reasons.append(f'入口里有硬链接文件，已拒绝修改（例如：{sample}{extra}）')
        if other_owner_count > 0:
            sample = '、'.join(other_owner_paths[:5])
            extra = f' 等共 {other_owner_count} 项' if other_owner_count > 5 else ''
            reasons.append(
                f'入口文件夹 {folder_name} 中有 {other_owner_count} 个条目不属于桌面用户 '
                f'{cfg["consoleUser"]} 或节点账号 {cfg["account"]}，未修改它们（例如：{sample}{extra}）'
            )
        summary['error'] = '；'.join(reasons) + '。'
        return summary, 1
    return summary, 0


def usb_access(cfg, *, setfacl_fn=default_setfacl, lstat_fn=os.lstat, media_bases=MEDIA_BASES):
    console_user = cfg['consoleUser']
    account = cfg['account']
    updated = []
    skipped = []
    for base in media_bases:
        base_path = Path(base)
        try:
            base_info = lstat_fn(base_path)
        except OSError:
            continue
        if (stat.S_ISLNK(base_info.st_mode) or not stat.S_ISDIR(base_info.st_mode)
                or base_info.st_uid != 0 or (base_info.st_mode & 0o022)):
            skipped.append(str(base_path / console_user))
            continue
        target = base_path / console_user
        try:
            info = lstat_fn(target)
        except FileNotFoundError:
            continue
        except OSError:
            skipped.append(str(target))
            continue
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != 0:
            skipped.append(str(target))
            continue
        result = setfacl_fn([SETFACL, '-m', f'u:{account}:r-x', str(target)])
        if result.returncode:
            detail = (result.stderr or result.stdout or '').strip()
            line = next((part.strip() for part in detail.splitlines() if part.strip()), f'返回码 {result.returncode}')
            raise Refused(f'为 {target} 设置 ACL 失败：{line[:160]}')
        updated.append(str(target))
    return {'ok': True, 'operation': 'usb-access', 'updated': updated, 'skipped': skipped}, 0


def run(argv, *, config_path=None, chown_fn=os.chown, fchown_fn=os.fchown,
        setfacl_fn=default_setfacl, stat_fn=os.stat, fstat_fn=os.fstat,
        lstat_fn=os.lstat, open_fn=os.open, media_bases=MEDIA_BASES):
    if not argv:
        raise Refused('用法：adopt <文件夹名> | usb-access')
    operation, arguments = argv[0], argv[1:]
    if operation == 'adopt':
        if len(arguments) != 1:
            raise Refused('用法：adopt <文件夹名>')
        cfg = load_config(config_path, fstat_fn=fstat_fn)
        return adopt(arguments[0], cfg, chown_fn=chown_fn, fchown_fn=fchown_fn,
                     stat_fn=stat_fn, fstat_fn=fstat_fn, open_fn=open_fn)
    if operation == 'usb-access':
        if arguments:
            raise Refused('usb-access 不接受额外参数。')
        cfg = load_config(config_path, fstat_fn=fstat_fn)
        return usb_access(cfg, setfacl_fn=setfacl_fn, lstat_fn=lstat_fn, media_bases=media_bases)
    raise Refused('不认识的操作，只支持 adopt 和 usb-access。')


def main():
    os.umask(0o022)
    try:
        payload, code = run(sys.argv[1:])
        reply(payload, code)
    except Refused as error:
        reply({'ok': False, 'error': str(error)}, 1)


if __name__ == '__main__':
    main()
