"""Observe a running allocation as a group. No lease or process actions here."""
from __future__ import annotations

import logging
import math
from dataclasses import asdict, dataclass
from typing import Any

from . import mig
from .constants import ACTIVE_SCALE_UP_STATES, AttemptState, JobState

LOGGER = logging.getLogger(__name__)
SETTING = "gpu-idle-observation"
IDLE_SECONDS = 30 * 60
FLUSH_SECONDS = 5


@dataclass(frozen=True)
class Window:
    sampled_at: float  # monotonic, comparable only within one boot
    seconds: float
    used: bool
    last_used: float | None  # wall time for display only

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


def _whole_cards(c, cards, tables):
    # MIG's -q -x already covers its own parents. One bounded query for
    # all remaining whole cards, regardless of the number of tenants.
    if not cards:
        return
    try:
        text = c.gpu_provider.read_text(
            ["-q", "-x", "-i", ",".join(str(d.index) for d in cards)],
            "nvidia-smi GPU process table")
        extra: dict[str, Any] = {}
        mig.parse_query(text, tables=extra)
    except Exception:  # A missing supplemental table affects only these windows.
        return
    for d in cards:
        tables[d.uuid] = extra.get(d.uuid)


def _activity(c, physical, tables, active):
    targets = {uuid for a in active for uuid in a["gpu_uuids"]}
    _whole_cards(c, [d for d in physical if d.uuid in targets and not d.mig_enabled], tables)
    devices = {d.uuid: d for d in c._snapshot}
    parents = {d.uuid: d for d in physical}
    owners = dict(c._process_owners)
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
        rows = tables.get(parent)
        unknown = rows is None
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
        for gi, ci, pid, _ in rows or ():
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
        return None if unknown else False

    result = {}
    for a in active:
        samples = [device_used(a["id"], uuid) for uuid in a["gpu_uuids"]]
        if any(samples):
            result[a["id"]] = True
        elif samples and None not in samples:
            result[a["id"]] = False
    return result


class Observer:
    """An absent window means ineligible or unknown. Never bridge a gap."""

    def __init__(self, coordinator):
        self.c = coordinator
        self.windows: dict[str, Window] = {}
        self._last_flush = None
        self._dirty = False
        try:
            saved = self.c.store.get_setting(SETTING)
            if saved:
                if saved["boot_id"] == self.c.boot_id:
                    self.windows = {key: Window(**row) for key, row in saved["windows"].items()}
                else:
                    self.interrupt(discard_saved=True)
        except Exception:
            LOGGER.exception("GPU observation unavailable at startup")
            self.interrupt(discard_saved=True)

    @property
    def max_gap(self) -> float:
        config = self.c.config
        return max(3 * config.tick_seconds, config.tick_seconds + 2 * config.nvidia_timeout_seconds)

    def observe(self, sampled_at, attempts, leases, physical, tables):
        try:
            active = _eligible(self.c, attempts, leases)
            usage = _activity(self.c, physical, tables, active) if active else {}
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
        changed = self.windows.keys() != usage.keys()
        for aid, used in usage.items():
            previous = self.windows.get(aid)
            seconds = 0.
            last_used = previous.last_used if previous else None
            if previous:
                gap = sampled_at - previous.sampled_at
                if not (0 <= gap <= self.max_gap and math.isfinite(previous.seconds)
                        and previous.seconds >= 0):
                    changed = True
                elif not used:
                    # First scan connects to the saved sample. Never add
                    # downtime, or time before recovery has completed.
                    seconds = previous.seconds
                    if self.c._recovery_scans > 2:
                        seconds += gap
            window = Window(sampled_at, seconds, used, wall if used else last_used)
            next_windows[aid] = window
            if previous and (previous.used != used or previous.due != window.due):
                changed = True
        self.windows = next_windows
        self._dirty |= bool(self.windows) or changed
        if changed or self._last_flush is None or now - self._last_flush >= FLUSH_SECONDS:
            self.flush()

    def interrupt(self, *, discard_saved=False):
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
                    "windows": {key: asdict(value) for key, value in self.windows.items()},
                })
            else:
                self.c.store.delete_setting(SETTING)
            self._dirty = False
            self._last_flush = self.c.monotonic()
        except Exception:
            # Even if storage stays unavailable, don't publish a due window.
            self.windows = {}
            self._last_flush = None
            LOGGER.exception("GPU observation could not be saved")
