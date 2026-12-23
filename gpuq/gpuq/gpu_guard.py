"""Contain later GPU use by a run that permanently returned its allocation."""
from __future__ import annotations

import os
import signal
import stat
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import mig

RELEASED = "已释放显卡：30 分钟没有用到显卡，任务继续以仅 CPU 运行。"
STOPPED = "本次任务已释放显卡，后来使用显卡的程序已停止。需要显卡请另提任务。"
PENDING = "本次任务已释放显卡，后来使用显卡的程序尚未确认停止，等待复查。"


def note(attempt, message):
    path = attempt.get("log_path")
    if not path:
        return
    try:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            if stat.S_ISREG(os.fstat(fd).st_mode):
                os.write(fd, f"\n[STARGATE] {message}\n".encode())
        finally:
            os.close(fd)
    except OSError:
        pass  # The durable event survives log rotation or a full disk.


# A subordinate UID may need the same user namespace as the container. Pin
# again inside it, requiring the same process start and cgroup before signaling.
_MAPPED = """
import os, signal, sys
from pathlib import Path
pid, start, root = sys.argv[1:]
fd = os.pidfd_open(int(pid))
proc = Path('/proc') / pid
if proc.joinpath('stat').read_bytes().rsplit(b')', 1)[1].split()[19] != start.encode():
    sys.exit(1)
groups = proc.joinpath('cgroup').read_text().splitlines()
if not any(line == '0::'+root or line.startswith('0::'+root+'/') for line in groups):
    sys.exit(1)
signal.pidfd_send_signal(fd, signal.SIGKILL)
"""


def stop(pid, root, sampled_at, clock, gap):
    """A delayed XML result may name a PID already reused within the same unit."""
    try:
        if not 0 <= clock() - sampled_at <= gap:
            return False
        fd = os.pidfd_open(pid)
        try:
            proc = Path("/proc") / str(pid)
            start = (proc / "stat").read_bytes().rsplit(b")", 1)[1].split()[19]
            # Reject even the sampling clock tick, including any ambiguous reuse.
            if (int(start) + 1) / os.sysconf("SC_CLK_TCK") > sampled_at:
                return False
            if not any(line == "0::" + root or line.startswith("0::" + root + "/")
                       for line in (proc / "cgroup").read_text().splitlines()):
                return False
            try:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
            except PermissionError:
                result = subprocess.run(["/usr/bin/podman", "unshare", "/usr/bin/python3", "-I", "-B",
                                         "-c", _MAPPED, str(pid), start.decode(), root],
                                        capture_output=True, timeout=5, check=False)
                return result.returncode == 0
            return True
        finally:
            os.close(fd)
    except (AttributeError, OSError, ValueError, IndexError, subprocess.SubprocessError):
        return False


class Guard:
    def __init__(self):
        self.cards = self.whole = ()
        self.runs = {}
        self.blocked = set()
        self.clean = {}
        self.last_busy = {}
        self.found = {}
        self.reported = {}
        self.pending = {}
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gpu-guard")

    def begin(self, attempts, physical, stamp):
        self.runs = {a["id"]: a for a in attempts if a.get("gpu_release")}
        self.sampled_at = stamp
        self.found.clear()
        self.blocked.clear()
        indices = {mig.card_index(i) for a in self.runs.values() for i in a["gpu_release"]["gpu_indices"]}
        uuids = {u for a in self.runs.values() for u in a["gpu_release"]["gpu_uuids"]}
        self.cards = tuple(d.uuid for d in physical if d.index in indices or d.uuid in uuids)
        self.whole = tuple(d.uuid for d in physical if d.uuid in self.cards and not d.mig_enabled)
        self.last_busy = {u: t for u, t in self.last_busy.items() if u in self.whole}
        self.clean = {u: t for u, t in self.clean.items() if u in self.whole}

    def busy(self, uuid, pid, owner, stamp):
        self.blocked.add(uuid)
        self.clean.pop(uuid, None)
        self.last_busy[uuid] = self.sampled_at
        if owner in self.runs:
            self.found.setdefault((owner, pid), stamp)

    def collect(self, c, ready, tables, stamps, gap):
        """Never clear a busy card on WAIT or on a missing/late process table."""
        if not self.runs:
            return
        lookup = mig.owner_lookup(c, c._statuses)
        slots = {}
        for d in c._snapshot:
            if d.mig_parent and (item := mig.live_slice(c, d.uuid)):
                slots[item.card_uuid, item.gi, item.ci] = d.uuid
        now = c.monotonic()
        for card in self.cards:
            whole = card in self.whole
            if whole and None not in ready:
                if card not in self.clean or not 0 <= now - self.clean[card] <= gap:
                    self.blocked.add(card)
                continue
            rows = (ready[None] if whole else tables).get(card)
            stamp = stamps.get(None, self.sampled_at) if whole else self.sampled_at
            if rows is None or not 0 <= now - stamp <= gap:
                self.busy(card, None, None, stamp)
                continue
            for gi, ci, pid, _, draws in rows:
                if mig.desktop(c, pid, draws):
                    continue
                owner = c._process_owners.get(pid) or lookup(pid)
                if not owner or owner in self.runs:
                    self.busy(slots.get((card, gi, ci), card), pid, owner, stamp)
            if whole and card not in self.blocked:
                if stamp <= self.last_busy.get(card, -1):
                    self.blocked.add(card)
                else:
                    self.clean[card] = stamp
        self.blocked.update(d.uuid for d in c._snapshot if d.mig_parent in self.blocked)

    def settle(self, c):
        # Podman stays off the scheduler thread. Each worker rejects stale samples.
        for key, (future, attempt) in list(self.pending.items()):
            if future.done():
                self.report(key, attempt, not future.exception() and future.result())
                del self.pending[key]
        self.reported = {k: v for k, v in self.reported.items() if k in self.found}
        for key, stamp in self.found.items():
            aid, pid = key
            attempt, status = self.runs[aid], c._statuses.get(aid)
            if (not status or not status.control_group or not attempt["invocation_id"]
                    or status.invocation_id != attempt["invocation_id"] or status.active_state != "active"
                    or not 0 <= c.monotonic() - stamp <= c.gpu_idle.max_gap):
                self.report(key, attempt, False)
            elif key not in self.pending and len(self.pending) < 32:
                self.pending[key] = self.pool.submit(stop, pid, status.control_group, stamp,
                                                     c.monotonic, c.gpu_idle.max_gap), attempt

    def report(self, key, attempt, stopped):
        if self.reported.get(key) != stopped:
            note(attempt, STOPPED if stopped else PENDING)
            self.reported[key] = stopped
