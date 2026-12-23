"""A borrowed GPU terminal outlives the cards it borrowed.

When the owning team takes its cards back, only the terminal's GPU processes
stop and the cards go back at once; the terminal keeps running and gets the
same cards again once the team leaves them idle.  Its container still sees
those cards, so any GPU process it starts meanwhile is stopped on the next pass.
"""

from __future__ import annotations

import os
import signal
import stat
import subprocess
from typing import Any, Iterable

from .constants import ACTIVE_ATTEMPT_STATES, AttemptState
from .policy import is_guest
from .store import StoreNotFoundError
from .util import read_cgroup_tree_processes

KEEPS = "keeps-terminal:"  # job id -> True: a borrowed GPU terminal
RETURNED = "returned-gpus:"  # attempt id -> its [[gpu uuid, gpu index], ...]
RETURNED_NOTE = "\r\n[STARGATE] 对方团队收回了显卡：用显卡的程序已停止，终端保留；显卡空出来后会自动接回。\r\n"
WAIT_NOTE = "\r\n[STARGATE] 显卡还在对方团队使用，暂时不能用显卡；空出来后会自动接回。\r\n"
BACK_NOTE = "\r\n[STARGATE] 显卡已接回，可以继续使用。\r\n"


IDLE_WARNING = "这个终端 25 分钟没用显卡，再过 5 分钟会释放显卡，终端保留"
IDLE_RELEASE = "已释放显卡，终端保留，本次不会自动接回。需要显卡请另开带显卡的终端。"


def idle_note(c, aid, text):
    # Existing and new shells both use a PTY. tell skips pipes and log files.
    tell(_terminal_pids(c, aid), "\r\n[STARGATE] " + text + "\r\n")


def returned(store: Any) -> dict[str, list[list[Any]]]:
    """Terminals whose cards went back: attempt id -> the cards to take again."""
    return {key[len(RETURNED):]: value for key, value in store.list_settings().items() if key.startswith(RETURNED)}


def keeps_terminal(store: Any, job: dict[str, Any]) -> bool:
    return is_guest(job) and store.get_setting(KEEPS + job["id"]) is True


def _within(group: str | None, root: str) -> bool:
    return bool(group) and (group == root or group.startswith(root + "/"))


def _terminal_pids(coordinator: Any, attempt_id: str) -> list[int]:
    status = coordinator._statuses.get(attempt_id)
    try:
        return read_cgroup_tree_processes(status.control_group) if status and status.control_group else []
    except Exception:  # A note is best effort; it never blocks returning the cards.
        return []


def tell(pids: Iterable[int], text: str) -> None:
    """Print a line once on each terminal these processes write to."""
    seen = set()
    for pid in pids:
        path = f"/proc/{pid}/fd/2"
        try:
            if not os.readlink(path).startswith("/dev/pts/"):
                continue
            fd = os.open(path, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
        except OSError:
            continue
        try:
            info = os.fstat(fd)
            if stat.S_ISCHR(info.st_mode) and info.st_rdev not in seen:
                seen.add(info.st_rdev)
                os.write(fd, text.encode())
        except OSError:
            pass
        finally:
            os.close(fd)


def stop(coordinator: Any, attempt_id: str, pids: Iterable[int]) -> None:
    """Kill the terminal's GPU processes, checking each still runs in the terminal."""
    status = coordinator._statuses.get(attempt_id)
    root = status.control_group if status else None
    if not root:
        return
    for pid in sorted(pids):
        if not _within(coordinator.cgroup_for_pid(pid), root):
            continue
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            continue
        except PermissionError:
            # Other users inside the container map to subordinate ids.
            subprocess.run(["/usr/bin/podman", "unshare", "kill", "-KILL", str(pid)],
                           capture_output=True, timeout=10, check=False)


def give_back(coordinator: Any, attempt: dict[str, Any], job: dict[str, Any]) -> None:
    """The team takes the cards now; the terminal stays open."""
    with coordinator.store.transaction() as tx:
        tx.set_setting(RETURNED + attempt["id"], [list(card) for card in zip(attempt["gpu_uuids"], attempt["gpu_indices"])])
        tx.release_leases(attempt_id=attempt["id"], reason="borrowed GPUs returned; terminal kept")
        tx.append_event("GPUS_RETURNED", job_id=job["id"], attempt_id=attempt["id"],
                        payload={"gpu_uuids": list(attempt["gpu_uuids"])})
    pids = [pid for pid, owner in coordinator._process_owners.items() if owner == attempt["id"]]
    tell(pids or _terminal_pids(coordinator, attempt["id"]), RETURNED_NOTE)
    stop(coordinator, attempt["id"], pids)


def settle(coordinator: Any, stray: dict[int, str]) -> None:
    """Forget ended terminals and stop GPU use by terminals without cards."""
    store = coordinator.store
    for attempt_id in returned(store):
        try:
            active = store.get_attempt(attempt_id)["state"] in ACTIVE_ATTEMPT_STATES
        except StoreNotFoundError:
            active = False
        if not active:
            store.delete_setting(RETURNED + attempt_id)
    by_attempt: dict[str, list[int]] = {}
    for pid, attempt_id in stray.items():
        by_attempt.setdefault(attempt_id, []).append(pid)
    for attempt_id, pids in by_attempt.items():
        tell(pids, WAIT_NOTE)
        stop(coordinator, attempt_id, pids)


def reattach(coordinator: Any) -> None:
    """Give a kept terminal its cards back once the team leaves them idle."""
    store, config = coordinator.store, coordinator.config
    cards = returned(store)
    if not cards or any(not is_guest(job) for job in coordinator._ready_pending_jobs()):
        return
    leased = {lease["gpu_uuid"] for lease in store.list_leases()}
    split = coordinator._mig_uuids  # never back onto a card now in MIG mode
    for attempt_id, gpus in cards.items():
        attempt = store.get_attempt(attempt_id)
        uuids = [uuid for uuid, _ in gpus]
        if attempt["state"] != AttemptState.RUNNING.value or any(
            uuid in leased or uuid in coordinator._quarantines or coordinator._external.get(uuid)
            or uuid in split or uuid in coordinator.gpu_guard.blocked
            or coordinator._idle_counts.get(uuid, 0) < config.idle_confirmations
            for uuid in uuids
        ):
            continue
        job = store.get_job(attempt["job_id"])
        capacity = None
        if job.get("share_gpu"):
            capacity = next(d.memory_total_mib for d in coordinator._snapshot if d.uuid == uuids[0]) - config.max_idle_memory_mb
        with store.transaction() as tx:
            tx.acquire_leases(job["id"], attempt_id, {uuid: index for uuid, index in gpus},
                              lease_token=attempt_id, memory_capacity_mb=capacity)
            tx.delete_setting(RETURNED + attempt_id)
            tx.append_event("GPUS_REATTACHED", job_id=job["id"], attempt_id=attempt_id, payload={"gpu_uuids": uuids})
        leased.update(uuids)
        tell(_terminal_pids(coordinator, attempt_id), BACK_NOTE)
