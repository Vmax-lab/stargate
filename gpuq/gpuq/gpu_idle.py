"""Observe a running allocation as a group. No lease or process actions here."""
from __future__ import annotations

import logging
import math
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from typing import Any

from . import mig
from .constants import ACTIVE_SCALE_UP_STATES, AttemptState, JobState

LOGGER = logging.getLogger(__name__)
SETTING = "gpu-idle-observation"
IDLE_SECONDS = 30 * 60
FLUSH_SECONDS = 5
QUERY_SECONDS = 5
WAIT = object()  # No new sample scheduled or completed yet. Not an empty table.


@dataclass(frozen=True)
class Window:
    sampled_at: float  # monotonic, comparable only within one boot
    seconds: float
    used: bool
    last_used: float | None  # wall time for display only
    warned: bool = False

    @property
    def due(self) -> bool:
        return not self.used and self.seconds >= IDLE_SECONDS


def _eligible(c, attempts, leases):
    held = {row["attempt_id"] for row in leases}  # bundles were checked by _audit_gpu_fences
    active = [a for a in attempts if a["id"] in held and a["state"] == AttemptState.RUNNING
              and a["boot_id"] == c.boot_id and not c._attempt_is_quarantine_affected(a)]
    if not active:
        return []
    scaling = {p["source_attempt_id"] for p in c.store.list_scale_up_plans(states=ACTIVE_SCALE_UP_STATES)}
    running = {job["id"] for job in c.store.list_jobs(states=[JobState.RUNNING], limit=10_000)}
    result = []
    for a in active:
        status = c._statuses.get(a["id"])
        if (a["id"] not in scaling and status and status.control_group
                and status.active_state == "active" and not status.is_cleanup_ready
                and a["invocation_id"] and status.invocation_id == a["invocation_id"]
                and a["job_id"] in running):
            result.append(a)
    return result


def _whole_cards(provider, indices):
    tables: dict[str, Any] = {}
    try:
        text = provider.read_text(["-q", "-x", "-i", indices], "nvidia-smi GPU process table")
        mig.parse_query(text, tables=tables)
    except Exception:  # A missing supplemental table affects only these windows.
        return {}
    return tables


class WholeCards:
    """One bounded XML query in flight. Only the scheduler touches the result."""

    def __init__(self):
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gpu-processes")
        self.future = None
        self.started = None
        self.targets = {}
        self.observed_at = {}

    def poll(self, c, targets, physical, max_gap):
        now = c.monotonic()
        self.observed_at = {}
        self.targets = {aid: cards for aid, cards in self.targets.items() if targets.get(aid) == cards}
        ready = {}
        if self.future is not None:
            age = now - self.started
            done = self.future.done()
            if not 0 <= age <= max_gap or (not done and age > c.config.nvidia_timeout_seconds):
                # A late answer cannot become evidence after the gap.
                ready = {aid: {} for aid in self.targets}
                self.targets.clear()
            if not done:
                return ready
            completed, self.future = self.future, None
            tables = completed.result()
            self.observed_at = dict.fromkeys(self.targets, self.started)
            ready.update(dict.fromkeys(self.targets, tables))
            self.targets = {}
        if targets and (self.started is None or not 0 <= now - self.started < QUERY_SECONDS):
            uuids = {uuid for cards in targets.values() for uuid in cards}
            indices = ",".join(str(d.index) for d in physical if d.uuid in uuids)
            self.started = now
            self.future = self.pool.submit(_whole_cards, c.gpu_provider, indices)
            self.targets = targets
        return ready


def _activity(c, physical, tables, active, sampler, max_gap):
    devices = {d.uuid: d for d in c._snapshot}
    parents = {d.uuid: d for d in physical}
    owners = dict(c._process_owners)
    targets = {a["id"]: tuple(a["gpu_uuids"]) for a in active if not mig.holds_slice(a)
               and not any(owners.get(pid) == a["id"] for uuid in a["gpu_uuids"]
                           for pid in devices[uuid].compute_pids)}
    guard = c.gpu_guard
    if guard.whole:
        targets[None] = guard.whole  # One shared XML query, even after the last lease ends.
    ready = sampler.poll(c, targets, physical, max_gap)
    guard.collect(c, ready, tables, sampler.observed_at, max_gap)
    if not active:
        return {}
    lookup = mig.owner_lookup(c, c._statuses)

    def owner(pid):
        if pid not in owners:
            owners[pid] = lookup(pid)
        return owners[pid]

    def device_used(aid, uuid):
        device = devices.get(uuid)
        if device is None or device.mig_enabled:
            return None
        item = None
        if uuid.startswith("MIG-"):
            item = mig.live_slice(c, uuid)
            if (not item or item.gi is None or item.ci is None or item.memory_total_mib is None
                    or item.card_uuid != device.mig_parent or item.card_uuid not in parents
                    or item.card_uuid in c._quarantines):
                return None
        parent = item.card_uuid if item else uuid
        rows = (tables if item else ready.get(aid, {})).get(parent)
        waiting = not item and aid not in ready
        unknown = rows is None and not waiting
        pids = set(device.compute_pids)
        # A compute PID reported on a MIG parent can be disambiguated by
        # either MIG UUID or GI/CI. Never assign a neighbour's PID to us.
        located = set()
        if item:
            # Only a driver-reported slice identity disambiguates a sibling,
            # not the fallback in expand that routes a parent PID by owner.
            reported = getattr(c.gpu_provider, "mig_processes", None)
            if isinstance(reported, dict):
                for peer, pids_on_peer in reported.items():
                    other = mig.live_slice(c, peer)
                    if other and other.card_uuid == parent:
                        located.update(pids_on_peer)
        for gi, ci, pid, _, draws in rows or ():
            if mig.desktop(c, pid, draws):
                continue
            if item:
                if gi is None or ci is None:
                    if owner(pid) == aid:
                        return True
                    if pid not in located:
                        unknown = True
                    continue
                located.add(pid)
                if (gi, ci) != (item.gi, item.ci):
                    continue
            pids.add(pid)
        if item:
            for pid in set(parents[parent].compute_pids) - located:
                if owner(pid) == aid:
                    return True
                unknown = True
        for pid in pids:
            who = owner(pid)
            if who == aid:
                return True
            if who is None:
                unknown = True
        if unknown:
            return None
        return WAIT if waiting else False

    result = {}
    for a in active:
        samples = [device_used(a["id"], uuid) for uuid in a["gpu_uuids"]]
        if True in samples:
            result[a["id"]] = True
        elif samples and None not in samples:
            result[a["id"]] = WAIT if WAIT in samples else False
    return result


class Observer:
    """An absent window means ineligible or unknown. Never bridge a gap."""

    def __init__(self, coordinator):
        self.c = coordinator
        self.whole = WholeCards()
        self.restoring = set()
        self.fresh_due: set[str] = set()
        self.warnings: set[str] = set()
        self.windows: dict[str, Window] = {}
        self._last_flush = None
        self._dirty = False
        try:
            saved = self.c.store.get_setting(SETTING)
            if saved:
                # Observation-only time never counts toward a release, even on the same boot.
                if (saved["boot_id"] == self.c.boot_id
                        and saved.get("release_enabled", False) is self.release_enabled):
                    self.windows = {key: Window(**row) for key, row in saved["windows"].items()}
                    self.restoring = set(self.windows)
                else:
                    self.interrupt(discard_saved=True)
        except Exception:
            LOGGER.exception("GPU observation unavailable at startup")
            self.interrupt(discard_saved=True)

    @property
    def release_enabled(self) -> bool:
        return self.c.config.release_idle_gpus is True and not self.c._observe_only

    @property
    def max_gap(self) -> float:
        config = self.c.config
        tick, timeout = config.tick_seconds, config.nvidia_timeout_seconds
        return max(3 * tick, tick + 2 * timeout, tick + QUERY_SECONDS + timeout)

    def observe(self, sampled_at, attempts, leases, physical, tables):
        try:
            active = _eligible(self.c, attempts, leases)
            usage = _activity(self.c, physical, tables, active, self.whole, self.max_gap)
            self.record(sampled_at, usage)
        except Exception:
            LOGGER.exception("GPU observation interrupted")
            self.interrupt()

    def record(self, sampled_at, usage):
        now = self.c.monotonic()
        if not 0 <= now - sampled_at <= self.max_gap:
            self.interrupt()
            return
        wall = self.c.clock()
        next_windows = {}
        self.warnings.clear()
        changed = False
        for aid, used in usage.items():
            previous = self.windows.get(aid)
            if used is WAIT:
                if previous and 0 <= now - previous.sampled_at <= self.max_gap:
                    next_windows[aid] = previous
                continue
            # A delayed reply does not prove idleness up to its delivery time.
            stamp = sampled_at if used else self.whole.observed_at.get(aid, sampled_at)
            if not 0 <= now - stamp <= self.max_gap:
                continue
            seconds = 0.
            warned = False
            last_used = previous.last_used if previous else None
            if previous:
                gap = stamp - previous.sampled_at
                if not (0 <= gap <= self.max_gap and math.isfinite(previous.seconds)
                        and previous.seconds >= 0):
                    changed = True
                elif not used:
                    # First scan connects to the saved sample. Never add
                    # downtime, or time before recovery has completed.
                    seconds = previous.seconds
                    warned = previous.warned
                    if self.c._recovery_scans > 2 and aid not in self.restoring:
                        seconds += gap
            if (not warned and 25 * 60 <= seconds < IDLE_SECONDS
                    and self.release_enabled and self.c._recovery_scans >= 2):
                self.warnings.add(aid)
                changed = warned = True  # Persist before any terminal output.
            window = Window(stamp, seconds, used, wall if used else last_used, warned)
            next_windows[aid] = window
            if previous and (previous.used != used or previous.due != window.due):
                changed = True
        self.restoring.intersection_update(key for key in next_windows if usage[key] is WAIT)
        self.whole.targets = {k: v for k, v in self.whole.targets.items() if k is None or k in usage}
        changed |= self.windows.keys() != next_windows.keys()
        self._dirty |= self.windows != next_windows
        self.windows = next_windows
        if changed or self._last_flush is None or now - self._last_flush >= FLUSH_SECONDS:
            self.flush()
        # WAIT, restored counters and failed writes do not authorize a handoff.
        self.fresh_due = {aid for aid, window in self.windows.items() if window.due and usage[aid] is False}

    def interrupt(self, *, discard_saved=False):
        guard = self.c.gpu_guard
        guard.clean.clear()
        if guard.cards:
            guard.blocked.update(d.uuid for d in self.c._snapshot
                                 if d.uuid in guard.cards or d.mig_parent in guard.cards)
        self.whole.targets.clear()
        self.restoring.clear()
        self.fresh_due.clear()
        self.warnings.clear()
        self._dirty |= discard_saved or bool(self.windows)
        self.windows = {}
        self.flush()

    def flush(self):
        if not self._dirty:
            return
        try:
            if self.windows:
                self.c.store.set_setting(SETTING, {
                    "boot_id": self.c.boot_id,
                    "release_enabled": self.release_enabled,
                    "windows": {key: asdict(value) for key, value in self.windows.items()},
                })
            else:
                self.c.store.delete_setting(SETTING)
            self._dirty = False
            self._last_flush = self.c.monotonic()
        except Exception:
            # Even if storage stays unavailable, don't publish a due window.
            self.windows = {}
            self.fresh_due.clear()
            self.warnings.clear()
            self._last_flush = None
            LOGGER.exception("GPU observation could not be saved")
