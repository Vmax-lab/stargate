"""MIG slices ("半张卡"): one GPU instance plus one compute instance covering it.

Whole cards are scheduled exactly as before.  A card in MIG mode that the node
config lists under ``mig.manual_gpu_uuids`` was split by an administrator; its
instances are offered to slice jobs, one slice per job.  Each instance becomes
one more device in the coordinator snapshot, so leases, idle checks, process
audit and release work unchanged.  A slice's index is synthetic (card, GI, CI)
and is shown as its card's index everywhere outside the scheduler.

Slice jobs never preempt whole-card work: they only wait for, or preempt, other
slices.  Guests (borrowed work) on a slice leave when the server's own team
waits for a slice.

Cards under ``mig.auto_gpu_uuids`` are split and made whole again on demand by
gpuq.mig_auto; their platform-made slices are offered here the same way.
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ElementTree
from dataclasses import dataclass, field, replace
from typing import Any, Iterable

from .backends import GpuDevice
from .gpu_metrics import observe as observe_gpu_metrics
from .policy import can_reclaim, VictimCandidate, is_guest, select_victims

REQUEST_KEY = "job-slice:"
CAPABILITY = "mig-slice-v1"
INDEX_BASE = 1000
DEFAULT_PROFILE = "1g.42gb"
# 41.38 GiB: the 6000D 1g.42gb size from `nvidia-smi mig -lgip`. Used only when
# nvidia-smi does not report a slice's memory.
DEFAULT_SLICE_MEMORY_MIB = 42373
# `nvidia-smi mig -lgip`: profile ID 9 is 1g.42gb on the 6000D, two per card.
DEFAULT_PROFILE_ID = 9
RESERVED_ENV = ("GPUQ_MIG_PARENT_UUID", "GPUQ_MIG_GI", "GPUQ_MIG_CI", "GPUQ_MIG_MEMORY_MIB")
_GPU_UUID = re.compile(r"^GPU-[A-Za-z0-9][A-Za-z0-9-]*$")
_GPU_LINE = re.compile(r"^GPU\s+(\d+):.*\(UUID:\s*(GPU-[^)\s]+)\)\s*$")
_MIG_LINE = re.compile(r"^\s+MIG\s+(\S+)\s+Device\s+(\d+):\s*\(UUID:\s*(MIG-[^)\s]+)\)\s*$")
_OLD_MIG_UUID = re.compile(r"^MIG-GPU-[^/]+/(\d+)/(\d+)$")


@dataclass(frozen=True)
class MigSettings:
    """The ``mig`` section of the scheduler config; absent means no slices."""

    manual_gpu_uuids: tuple[str, ...] = ()
    profile: str = DEFAULT_PROFILE
    slice_memory_mib: int = DEFAULT_SLICE_MEMORY_MIB
    # On-demand splitting (gpuq.mig_auto): off unless cards are listed.
    auto_gpu_uuids: tuple[str, ...] = ()
    profile_id: int = DEFAULT_PROFILE_ID
    slices_per_card: int = 2

    @property
    def enabled(self) -> bool:
        return bool(self.manual_gpu_uuids or self.auto_gpu_uuids)


def parse_settings(raw: Any) -> MigSettings | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("mig must be an object")
    lists = {}
    for name in ("manual_gpu_uuids", "auto_gpu_uuids"):
        value = raw.get(name, [])
        if not isinstance(value, list) or any(
            not isinstance(item, str) or not _GPU_UUID.fullmatch(item) for item in value
        ) or len(set(value)) != len(value):
            raise ValueError(f"mig.{name} must be distinct GPU UUIDs")
        lists[name] = tuple(value)
    if set(lists["manual_gpu_uuids"]) & set(lists["auto_gpu_uuids"]):
        raise ValueError("a card is either split by hand (manual) or on demand (auto), not both")
    numbers = {}
    for name, default, top in (("profile_id", DEFAULT_PROFILE_ID, 99), ("slices_per_card", 2, 7)):
        value = raw.get(name, default)
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= top:
            raise ValueError(f"mig.{name} must be an integer from 0 to {top}")
        numbers[name] = value
    profile = raw.get("profile", DEFAULT_PROFILE)
    if not isinstance(profile, str) or not re.fullmatch(r"[0-9]+g\.[0-9]+gb", profile):
        raise ValueError("mig.profile must look like 1g.42gb")
    memory = raw.get("slice_memory_mib", DEFAULT_SLICE_MEMORY_MIB)
    if isinstance(memory, bool) or not isinstance(memory, int) or not 0 < memory < 2**31:
        raise ValueError("mig.slice_memory_mib must be a positive integer")
    return MigSettings(lists["manual_gpu_uuids"], profile, memory, lists["auto_gpu_uuids"],
                       numbers["profile_id"], max(1, numbers["slices_per_card"]))


def request(value: Any) -> dict[str, int] | None:
    """Canonical slice request of a submission: ``{"min_memory_mib": N}``."""
    if value is None or value is False:
        return None
    if value is True:
        value = {}
    if not isinstance(value, dict):
        raise ValueError("slice must be an object")
    minimum = value.get("min_memory_mib", 0)
    if isinstance(minimum, bool) or not isinstance(minimum, int) or not 0 <= minimum < 2**31:
        raise ValueError("slice.min_memory_mib must be a non-negative integer")
    return {"min_memory_mib": minimum}


def validate_submission(slice_request: dict[str, int] | None, *, gpu_count: int,
                        elastic: bool, share_gpu: bool, placement: str) -> None:
    if not slice_request:
        return
    if gpu_count != 1 or elastic:
        raise ValueError("切片任务只能用一个切片；要多卡请用整卡")
    if share_gpu or placement != "any":
        raise ValueError("半张卡任务不能指定显卡，也不能和共用整卡一起用")


# ------------------------------------------------------------------ indices

def slice_index(card: int, gi: int, ci: int) -> int:
    return (card + 1) * INDEX_BASE + gi * 16 + ci


def card_index(index: int) -> int:
    return index // INDEX_BASE - 1 if index >= INDEX_BASE else index


def slice_ids(index: int) -> tuple[int, int]:
    rest = index % INDEX_BASE
    return rest // 16, rest % 16


def holds_slice(attempt: dict[str, Any]) -> bool:
    return any(str(item).startswith("MIG-") for item in attempt.get("gpu_uuids") or ())


def slice_uuids(devices: Iterable[GpuDevice]) -> set[str]:
    return {device.uuid for device in devices if getattr(device, "mig_parent", None)}


# ------------------------------------------------------------------ reading

@dataclass(frozen=True)
class Slice:
    uuid: str
    card_uuid: str
    card_index: int
    profile: str
    gi: int | None
    ci: int | None
    memory_total_mib: int | None
    memory_used_mib: int | None
    usable: bool


@dataclass
class _State:
    slices: dict[str, Slice] = field(default_factory=dict)
    last: dict[str, GpuDevice] = field(default_factory=dict)
    problems: dict[str, str] = field(default_factory=dict)
    # On-demand bookkeeping for this tick (gpuq.mig_auto).
    gone: set[str] = field(default_factory=set)
    growing: bool = False
    auto_reason: str | None = None
    reconciled: bool = False


def _state(coordinator: Any) -> _State:
    state = coordinator.__dict__.get("_mig_state")
    if state is None:
        state = coordinator.__dict__["_mig_state"] = _State()
    return state


def settings(coordinator: Any) -> MigSettings:
    return getattr(coordinator.config, "mig", None) or MigSettings()


def manual_cards(coordinator: Any) -> set[str]:
    return set(settings(coordinator).manual_gpu_uuids) & set(coordinator.config.managed_gpu_uuids)


def read_cards(coordinator: Any) -> set[str]:
    """Cards whose instances are read each tick: split by hand or on demand."""
    return manual_cards(coordinator) | set(getattr(settings(coordinator), "auto_gpu_uuids", ())) & set(
        coordinator.config.managed_gpu_uuids)


def _offered(coordinator: Any, card: str, gi: int | None) -> bool:
    if card in manual_cards(coordinator):
        return True
    from . import mig_auto

    return mig_auto.offers(coordinator, card, gi)


def parse_list(text: str) -> dict[str, list[tuple[int, str, str, int | None, int | None]]]:
    """Card UUID -> [(MIG device index, profile, MIG UUID, GI, CI)] from ``nvidia-smi -L``.

    GI/CI are known here only from the old ``MIG-GPU-<card>/<GI>/<CI>`` names.
    """
    result: dict[str, list[tuple[int, str, str, int | None, int | None]]] = {}
    card = None
    for line in text.splitlines():
        found = _GPU_LINE.match(line)
        if found:
            card = found.group(2)
            result[card] = []
            continue
        found = _MIG_LINE.match(line)
        if found and card:
            profile, device, uuid_value = found.group(1), int(found.group(2)), found.group(3)
            old = _OLD_MIG_UUID.match(uuid_value)
            gi, ci = (int(old.group(1)), int(old.group(2))) if old else (None, None)
            result[card].append((device, profile.removeprefix("MIG-"), uuid_value, gi, ci))
    return result


def _number(text: str | None) -> int | None:
    found = re.match(r"\s*(\d+)", text or "")
    return int(found.group(1)) if found else None


def _complete_processes(gpu: Any, rows: list[Any]) -> bool:
    # Only a present, readable table can establish absence. In particular,
    # <processes>N/A</processes> and a dropped process row aren't empty.
    tables = gpu.findall("processes")
    if len(tables) != 1 or (tables[0].text or "").strip() or len(tables[0]) != len(rows):
        return False
    for item, (gi, ci, pid, _) in zip(tables[0], rows):
        if item.tag != "process_info" or (item.tail or "").strip() or (item.text or "").strip():
            return False
        for name, value in (("pid", pid), ("gpu_instance_id", gi), ("compute_instance_id", ci)):
            if value is not None and (item.findtext(name) or "").strip() != str(value):
                return False
    return True


def parse_query(text: str, *, tables: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    """Card UUID -> {"devices": {MIG device index: (GI, CI, total, used)},
    "processes": [(GI, CI, pid, used MiB)]} from ``nvidia-smi -q -x``.
    Rows in ``tables`` also say whether the process only draws (type G)."""
    result: dict[str, dict[str, Any]] = {}
    root = ElementTree.fromstring(text)
    for gpu in root.iter("gpu"):
        card = (gpu.findtext("uuid") or "").strip()
        devices, processes, drawing = {}, [], []
        found = gpu.find("mig_devices")
        for device in (found if found is not None else ()):
            index = _number(device.findtext("index"))
            if index is not None:
                devices[index] = (
                    _number(device.findtext("gpu_instance_id")),
                    _number(device.findtext("compute_instance_id")),
                    _number(device.findtext("fb_memory_usage/total")),
                    _number(device.findtext("fb_memory_usage/used")),
                )
        found = gpu.find("processes")
        for process in (found if found is not None else ()):
            pid = _number(process.findtext("pid"))
            if pid:
                processes.append((
                    _number(process.findtext("gpu_instance_id")),
                    _number(process.findtext("compute_instance_id")),
                    pid,
                    _number(process.findtext("used_memory")),
                ))
                drawing.append((process.findtext("type") or "").strip() == "G")
        if tables is not None:
            tables[card] = ([(*row, draws) for row, draws in zip(processes, drawing)]
                            if card not in result and _complete_processes(gpu, processes) else None)
        result[card] = {"devices": devices, "processes": processes}
    return result


def _read(coordinator: Any, cards: list[GpuDevice], tables: dict[str, Any] | None) -> tuple[dict[str, Slice], dict[tuple[str, int, int], dict[int, int | None]], dict[str, str]]:
    """Every instance on these cards; pids by (card, GI, CI); per-card problems."""
    provider = coordinator.gpu_provider
    config = settings(coordinator)
    problems: dict[str, str] = {}
    try:
        listing = parse_list(provider.read_text(["-L"], "nvidia-smi MIG list"))
    except Exception:  # noqa: BLE001 - one unreadable listing affects only slices
        return {}, {}, {card.uuid: "读不到这张卡上的切片，暂不派半张卡任务" for card in cards}
    wanted = [card for card in cards if listing.get(card.uuid)]
    details: dict[str, dict[str, Any]] = {}
    if wanted:
        try:
            details = parse_query(provider.read_text(
                ["-q", "-x", "-i", ",".join(str(card.index) for card in wanted)],
                "nvidia-smi MIG query"), tables=tables)
        except Exception:  # noqa: BLE001 - slices stay unknown, never free
            problems.update({card.uuid: "读不到切片的显存和编号，暂不派半张卡任务" for card in wanted})
    slices: dict[str, Slice] = {}
    pids: dict[tuple[str, int, int], dict[int, int | None]] = {}
    for card in cards:
        detail = details.get(card.uuid, {})
        for gi, ci, pid, used in detail.get("processes", []):
            if gi is not None and ci is not None:
                pids.setdefault((card.uuid, gi, ci), {})[pid] = used
        for device, profile, uuid_value, gi, ci in listing.get(card.uuid, []):
            found = detail.get("devices", {}).get(device)
            total = used = None
            if found is not None:
                gi = found[0] if found[0] is not None else gi
                ci = found[1] if found[1] is not None else ci
                total, used = found[2], found[3]
            if total is None and profile == config.profile:
                total = config.slice_memory_mib
            known = gi is not None and ci is not None and 0 <= gi < 62 and 0 <= ci < 16
            slices[uuid_value] = Slice(
                uuid=uuid_value, card_uuid=card.uuid, card_index=card.index, profile=profile,
                gi=gi, ci=ci, memory_total_mib=total, memory_used_mib=used,
                usable=known and profile == config.profile and total is not None and _offered(coordinator, card.uuid, gi),
            )
    return slices, pids, problems


def expand(coordinator: Any, devices: tuple[GpuDevice, ...], statuses: dict[str, Any] | None = None,
           leases: list[dict[str, Any]] | None = None, *,
           tables: dict[str, Any] | None = None) -> tuple[GpuDevice, ...]:
    """Add one device per usable slice (and per leased slice) to a snapshot.

    Unchanged when no card is given to slices and no slice is leased.
    """
    state = _state(coordinator)
    leases = coordinator.store.list_leases() if leases is None else leases
    leased = {str(lease["gpu_uuid"]): lease for lease in leases if str(lease["gpu_uuid"]).startswith("MIG-")}
    managed = set(coordinator.config.managed_gpu_uuids)
    manual = read_cards(coordinator)
    state.gone = set()
    cards = [device for device in devices if getattr(device, "mig_enabled", False) and device.uuid in managed
             and (device.uuid in manual or any(state.last.get(uuid_value, device).mig_parent == device.uuid
                                               for uuid_value in leased))]
    if not cards and not leased:
        state.slices, state.problems = {}, {}
        return devices
    slices, pids, problems = _read(coordinator, cards, tables)
    state.slices, state.problems = slices, problems
    # A process belongs to a slice when nvidia-smi says so (GI/CI or MIG UUID).
    by_slice: dict[str, dict[int, int | None]] = {}
    for item in slices.values():
        found = dict(pids.get((item.card_uuid, item.gi, item.ci), {}))
        reported = getattr(coordinator.gpu_provider, "mig_processes", None)
        if isinstance(reported, dict):
            found.update(reported.get(item.uuid, {}))
        by_slice[item.uuid] = found
    claimed = {pid for found in by_slice.values() for pid in found}
    owner = owner_lookup(coordinator, statuses)
    holder = {str(lease["attempt_id"]): uuid_value for uuid_value, lease in leased.items()}
    result: list[GpuDevice] = []
    for device in devices:
        if device.uuid not in {card.uuid for card in cards}:
            result.append(device)
            continue
        # Reported on the card itself: a scheduled job's process goes to its slice.
        kept: dict[int, int | None] = {}
        for pid, memory in device.compute_memory_mib.items():
            if pid in claimed:
                continue
            target = holder.get(owner(pid) or "")
            if target in slices and slices[target].card_uuid == device.uuid:
                by_slice[target][pid] = memory
            else:
                kept[pid] = memory
        result.append(replace(device, compute_pids=tuple(sorted(kept)), compute_memory_mib=kept))
    added: dict[str, GpuDevice] = {}
    for item in slices.values():
        if not (item.usable or item.uuid in leased) or item.gi is None or item.ci is None or item.memory_total_mib is None:
            continue
        found = by_slice[item.uuid]
        used = item.memory_used_mib
        if used is None:
            # Unknown memory is never idle memory.
            used = item.memory_total_mib if not found or None in found.values() else sum(found.values())
        used = min(used, item.memory_total_mib)
        added[item.uuid] = GpuDevice(
            index=slice_index(item.card_index, item.gi, item.ci), uuid=item.uuid,
            memory_total_mib=item.memory_total_mib, memory_used_mib=used,
            memory_free_mib=item.memory_total_mib - used, utilization_percent=None,
            compute_pids=tuple(sorted(found)), compute_memory_mib=found, mig_parent=item.card_uuid,
        )
    for uuid_value, lease in leased.items():
        if uuid_value not in added:
            # Gone while leased: keep the lease checkable; the run ends on its own.
            last = state.last.get(uuid_value)
            added[uuid_value] = GpuDevice(
                index=int(lease["gpu_index"]), uuid=uuid_value,
                memory_total_mib=last.memory_total_mib if last else 0, memory_used_mib=0,
                memory_free_mib=last.memory_total_mib if last else 0, utilization_percent=None,
                compute_pids=(), compute_memory_mib={}, mig_parent=last.mig_parent if last else "",
            )
    state.last = {**{key: value for key, value in state.last.items() if key in leased}, **added}
    expanded = tuple(result) + tuple(sorted(added.values(), key=lambda device: device.index))
    if statuses is not None:
        now = coordinator.clock()
        for attempt_id in holder:
            try:
                observe_gpu_metrics(coordinator.store.get_attempt(attempt_id), expanded, now)
            except Exception:  # noqa: BLE001 - diagnostics only
                pass
    return expanded


def live_slice(coordinator: Any, uuid_value: str) -> Slice | None:
    # expand also emits placeholder devices for leases no longer in -L.
    state = _state(coordinator)
    item = state.slices.get(uuid_value)
    if item and item.card_uuid not in state.problems and uuid_value not in state.gone:
        return item
    return None


_LOGIN_SESSION = re.compile(r"/user\.slice/user-\d+\.slice/session-[^/]+\.scope(?:/.*)?")


def desktop(coordinator: Any, pid: int, draws: bool) -> bool:
    """The machine's own display server. It sits on every card and no run owns it.

    Runs never live in a login session; an unreadable owner stays unknown.
    """
    if not draws:
        return False
    try:
        group = coordinator.cgroup_for_pid(pid)
    except Exception:  # noqa: BLE001 - an unknown owner stays on the card
        return False
    return isinstance(group, str) and _LOGIN_SESSION.fullmatch(group) is not None


def owner_lookup(coordinator: Any, statuses: dict[str, Any] | None) -> Any:
    """pid -> attempt ID through the run's cgroup, as the process audit does."""
    if statuses is None:
        return lambda pid: None
    from .coordinator import _canonical_control_group, _control_group_owners

    groups = _control_group_owners(statuses)

    def owner(pid: int) -> str | None:
        try:
            group = coordinator.cgroup_for_pid(pid)
        except Exception:  # noqa: BLE001 - an unknown owner stays on the card
            return None
        if not _canonical_control_group(group):
            return None
        while group:
            if group in groups:
                return groups[group]
            group = group.rpartition("/")[0]
        return None

    return owner


# --------------------------------------------------------------- scheduling

def free_slices(coordinator: Any) -> list[GpuDevice]:
    state = _state(coordinator)
    leased = {lease["gpu_uuid"] for lease in coordinator.store.list_leases()}
    closing: set[str] = set()
    if settings(coordinator).auto_gpu_uuids:
        from . import mig_auto

        closing = mig_auto.closing_cards(coordinator)
    result = []
    for device in coordinator._snapshot:
        item = state.slices.get(device.uuid)
        if (
            device.mig_parent
            and item is not None and item.usable
            and device.uuid not in state.gone
            and device.mig_parent not in closing
            and device.uuid not in leased
            and device.uuid not in coordinator.gpu_guard.blocked
            and device.uuid not in coordinator._quarantines
            and not coordinator._external.get(device.uuid)
            # A process on the card that no slice claims could be on any of them.
            and not coordinator._external.get(device.mig_parent)
            and not device.compute_pids
            and device.memory_used_mib <= coordinator.config.max_idle_memory_mb
            and coordinator._idle_counts.get(device.uuid, 0) >= coordinator.config.idle_confirmations
        ):
            result.append(device)
    return result


def _best(free: list[GpuDevice], need: int) -> GpuDevice | None:
    fits = [device for device in free if device.memory_total_mib >= need]
    if not fits:
        return None
    per_card: dict[str, int] = {}
    for device in free:
        per_card[device.mig_parent or ""] = per_card.get(device.mig_parent or "", 0) + 1
    # Fill a card that is already partly used before an empty one.
    return min(fits, key=lambda device: (per_card[device.mig_parent or ""], device.memory_total_mib, device.index))


def _candidates(coordinator: Any, need: int, requester: dict[str, Any] | None = None) -> list[VictimCandidate]:
    """Running slice jobs big enough for this request, as preemption candidates."""
    from .constants import AttemptState
    from . import kept_terminals

    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    kept = kept_terminals.returned(coordinator.store)
    result = []
    for attempt in coordinator.store.list_attempts(states=[AttemptState.RUNNING], limit=10_000):
        device = by_uuid.get(attempt["gpu_uuids"][0]) if len(attempt["gpu_uuids"]) == 1 else None
        if (device is None or not device.mig_parent or device.memory_total_mib < need
                or attempt["id"] in kept or coordinator._attempt_is_quarantine_affected(attempt)):
            continue
        job = coordinator.store.get_job(attempt["job_id"])
        if job["id"] in getattr(coordinator, "_cap_migrated", ()) or requester and not can_reclaim(requester, job):
            continue
        result.append(VictimCandidate(
            attempt_id=attempt["id"], job_id=job["id"], priority=job["priority"], gpu_count=1,
            checkpoint_capability=job["checkpoint_capability"],
            yield_policy=job.get("yield_policy", "legacy"), restart_policy=job["restart_policy"],
            preempt_idle_only=job.get("preempt_idle_only", False), state=attempt["state"],
            gpu_uuids=(device.uuid,),
        ))
    return result


def _leaving_for(coordinator: Any, job: dict[str, Any]) -> bool:
    from .constants import ACTIVE_ATTEMPT_STATES

    return any(
        attempt.get("preempt_requested_by_job_id") == job["id"] and holds_slice(attempt)
        for attempt in coordinator.store.list_attempts(states=ACTIVE_ATTEMPT_STATES, limit=10_000)
    )


def schedule(coordinator: Any) -> None:
    """Start waiting slice jobs on free slices, in queue order; or make room by
    splitting an idle card (on-demand cards) or preempting a lower-priority
    slice under the existing rules."""
    state = _state(coordinator)
    state.auto_reason = None
    on_demand = bool(getattr(settings(coordinator), "auto_gpu_uuids", ()))
    if on_demand:
        from . import mig_auto

        mig_auto.step(coordinator)
    jobs = [job for job in coordinator._ready_pending_jobs() if job.get("slice")]
    if not jobs:
        return
    free = free_slices(coordinator)
    known = [item for item in state.slices.values() if item.usable]
    pending = coordinator._ready_pending_jobs()
    from . import server_cap
    for job in server_cap.ordered(coordinator, jobs):
        need = int(job["slice"].get("min_memory_mib") or 0)
        device = _best(free, need)
        if device is not None:
            started = mig_auto.fill(coordinator, job, device, pending) if on_demand else None
            if started is None:
                coordinator._plan_start(job, [device])
            if started is not False:
                free.remove(device)
            continue
        if state.growing or (on_demand and not known):
            coordinator._waiting_reason(job, state.auto_reason or "正在切出半张卡，稍后开始")
            continue
        if not known:
            coordinator._waiting_reason(job, "这台服务器现在没有可用的半张卡；等管理员切好后自动开始")
            continue
        if not any((item.memory_total_mib or 0) >= need for item in known):
            coordinator._waiting_reason(job, f"现有的半张卡显存不够 {need // 1024} GiB；请改用整卡")
            continue
        if _leaving_for(coordinator, job):
            coordinator._waiting_reason(job, "等待被让出的半张卡空出来")
            continue
        victims = select_victims(
            requester_priority=job["priority"], requester_gpu_count=1, free_gpu_count=0,
            dispatch_mode=job["dispatch_mode"], candidates=_candidates(coordinator, need, job),
            preempt_idle_only=bool(job.get("preempt_idle_only", False)),
            preempt_opt_in_only=bool(job.get("preempt_opt_in_only", False)),
        )
        if victims:
            coordinator._plan_preemption(job, victims)
            coordinator._waiting_reason(job, "等待被让出的半张卡空出来")
        else:
            coordinator._waiting_reason(job, f"半张卡都在用（共 {len(known)} 个）；空出来后按排队顺序开始")


def return_borrowed(coordinator: Any) -> int:
    """Borrowed work on a slice leaves when the team waits for a slice; the
    slice itself stays and goes to the team's job."""
    from .constants import ACTIVE_ATTEMPT_STATES, AttemptState, DispatchMode
    from . import kept_terminals

    whole = 0
    if settings(coordinator).auto_gpu_uuids:
        from . import mig_auto

        # Whole-card demand first: a split card held only by guests is emptied.
        whole = mig_auto.return_borrowed(coordinator)
    waiting = [job for job in coordinator._ready_pending_jobs() if job.get("slice") and not is_guest(job)]
    if not waiting:
        return whole
    guests, leaving = [], 0
    kept = kept_terminals.returned(coordinator.store)
    for attempt in coordinator.store.list_attempts(states=ACTIVE_ATTEMPT_STATES, limit=10_000):
        job = coordinator.store.get_job(attempt["job_id"])
        if not is_guest(job) or not holds_slice(attempt) or attempt["id"] in kept:
            continue
        if attempt["state"] == AttemptState.RUNNING.value:
            guests.append((attempt, job))
        elif attempt.get("preempt_nonce"):
            leaving += 1
    need = len(waiting) - len(free_slices(coordinator)) - leaving
    count = 0
    # The latest start loses the least work.
    for attempt, job in sorted(guests, key=lambda item: item[0].get("started_at") or 0, reverse=True):
        if count >= need:
            break
        coordinator._plan_preemption({**waiting[0], "dispatch_mode": DispatchMode.QUEUE.value}, [
            VictimCandidate(attempt_id=attempt["id"], job_id=job["id"], priority=job["priority"],
                            gpu_count=1, checkpoint_capability=job["checkpoint_capability"],
                            yield_policy="now")])
        count += 1
    return whole + count


def check_submission(coordinator: Any, submission: dict[str, Any], arguments: dict[str, Any]) -> None:
    if not submission.get("slice"):
        return
    if arguments.get("keep_terminal") is True:
        raise ValueError("借用的带显卡终端只能用整卡，不能用半张卡")
    if not settings(coordinator).enabled:
        raise ValueError("这台服务器没有开放半张卡；请改用整卡")


# -------------------------------------------------------------- environment

def slice_environment(attempt: dict[str, Any], snapshot: Iterable[GpuDevice]) -> dict[str, str]:
    uuids = list(attempt.get("gpu_uuids") or ())
    if len(uuids) != 1 or not uuids[0].startswith("MIG-"):
        return {}
    index = int(attempt["gpu_indices"][0])
    gi, ci = slice_ids(index)
    device = next((item for item in snapshot if item.uuid == uuids[0]), None)
    return {
        # CUDA addresses a MIG slice by its UUID; the card's index means the whole card.
        "CUDA_VISIBLE_DEVICES": uuids[0],
        "GPUQ_ASSIGNED_GPU_INDICES": str(card_index(index)),
        "GPUQ_MIG_PARENT_UUID": (device.mig_parent or "") if device else "",
        "GPUQ_MIG_GI": str(gi),
        "GPUQ_MIG_CI": str(ci),
        "GPUQ_MIG_MEMORY_MIB": str(device.memory_total_mib) if device else "",
    }


# ------------------------------------------------------------------ status

def slice_rows(coordinator: Any) -> list[dict[str, Any]]:
    state = _state(coordinator)
    holders = {lease["gpu_uuid"]: lease for lease in coordinator.store.list_leases()}
    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    free = {device.uuid for device in free_slices(coordinator)}
    rows = []
    for item in sorted(state.slices.values(), key=lambda value: (value.card_index, value.gi or 0, value.ci or 0)):
        lease = holders.get(item.uuid)
        device = by_uuid.get(item.uuid)
        rows.append({
            "card": item.card_index,
            "uuid": item.uuid,
            "profile": item.profile,
            "gi": item.gi,
            "ci": item.ci,
            "memory_total_mb": item.memory_total_mib,
            "memory_used_mb": device.memory_used_mib if device and item.memory_used_mib is not None else None,
            "job_id": lease["job_id"] if lease else None,
            "state": ("busy" if lease else "free" if item.uuid in free else
                      "unusable" if not item.usable else "other"),
        })
    return rows


def card_rows(coordinator: Any) -> list[dict[str, Any]]:
    state = _state(coordinator)
    manual = manual_cards(coordinator)
    auto = set(getattr(settings(coordinator), "auto_gpu_uuids", ()))
    rows = [
        {"index": device.index, "mode": "manual" if device.uuid in manual else "off",
         **({"problem": state.problems[device.uuid]} if device.uuid in state.problems else {})}
        for device in coordinator._snapshot if device.mig_enabled and not device.mig_parent and device.uuid not in auto
    ]
    if auto:
        from . import mig_auto

        rows += [{**row, **({"problem": state.problems[uuid]} if uuid in state.problems else {})}
                 for uuid, row in mig_auto.card_rows(coordinator)]
    return sorted(rows, key=lambda row: row["index"])


def _public(value: Any) -> Any:
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            if key in ("gpu_indices", "assigned_gpu_indices") and isinstance(item, list):
                result[key] = [card_index(index) if isinstance(index, int) else index for index in item]
            elif key in ("index", "gpu_index") and isinstance(item, int) and not isinstance(item, bool):
                result[key] = card_index(item)
            else:
                result[key] = _public(item)
        return result
    if isinstance(value, list):
        return [_public(item) for item in value]
    return value


def public_status(coordinator: Any, payload: dict[str, Any]) -> dict[str, Any]:
    """Status as nodes and people see it: a slice reports its card's index."""
    payload["gpu_usage"] = [row for row in payload.get("gpu_usage", []) if row.get("index", 0) < INDEX_BASE]
    payload = _public(payload)
    daemon = payload["daemon"]
    if settings(coordinator).enabled:
        daemon["capabilities"] = [*daemon.get("capabilities", []), CAPABILITY]
    daemon["mig_cards"] = card_rows(coordinator)
    daemon["mig_slices"] = slice_rows(coordinator)
    if settings(coordinator).auto_gpu_uuids:
        # Slices this server can make on demand, before any exists.
        daemon["mig_slice_memory_mb"] = settings(coordinator).slice_memory_mib
    return payload


def public_show(payload: dict[str, Any]) -> dict[str, Any]:
    return _public(payload)
