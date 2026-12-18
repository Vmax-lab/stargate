"""On-demand half cards: split an idle card when slice jobs need room, and
make it a whole card again when whole-card work needs it.

Only cards listed under ``mig.auto_gpu_uuids`` (none by default) are switched,
always through the root helper (``sudo -n /usr/local/sbin/stargate-mig``, fixed
operations, installed by the node installer). gpuq itself never runs as root.

Per card the scheduler keeps one record (setting ``mig-card:<uuid>``): the
instances it created, its mode (auto, manual, error), the time of its last mode
switch and the whole-card job it is being emptied for. Rules against flapping:

* one card changes per tick, and a card waits 2 minutes between mode switches;
* no card is split while a whole-card job of equal or higher priority waits;
* a card emptied for a whole-card job is promised to it, then leased by it;
* an empty split card returns to whole after 30 minutes without slice demand;
* only strictly higher priority preempts (the unchanged victim rules).

Instances the platform did not create turn the card into a manually split card:
nothing is deleted, its slices are offered as on administrator-split cards.
"""
from __future__ import annotations

import json
import subprocess
from typing import Any, Iterable

from .constants import AttemptState, CheckpointCapability, DispatchMode, JobState
from .policy import can_reclaim, VictimCandidate, is_guest, preemption_mode
from .rpc import ApiError
from . import kept_terminals, mig

HELPER = ("/usr/bin/sudo", "-n", "/usr/local/sbin/stargate-mig")
KEY = "mig-card:"
SWITCH_GAP_SECONDS = 120
EMPTY_SECONDS = 1800
SURPLUS_SECONDS = 120
CREATE_SECONDS = 120
MAX_FAILURES = 3
HELPER_TIMEOUT_SECONDS = 40
MODES = ("auto", "manual", "off")


# ------------------------------------------------------------------ records

def auto_cards(coordinator: Any) -> list[str]:
    settings = mig.settings(coordinator)
    managed = coordinator.config.managed_gpu_uuids
    return [uuid for uuid in getattr(settings, "auto_gpu_uuids", ()) if uuid in managed]


def load(coordinator: Any, uuid: str) -> dict[str, Any]:
    value = coordinator.store.get_setting(KEY + uuid, None)
    value = dict(value) if isinstance(value, dict) else {}
    value.setdefault("mode", "auto")
    value["gis"] = [gi for gi in value.get("gis", []) if isinstance(gi, int)]
    value.setdefault("failures", 0)
    return value


def save(coordinator: Any, uuid: str, value: dict[str, Any]) -> None:
    coordinator.store.set_setting(KEY + uuid, value)


def own_cards(coordinator: Any) -> set[str]:
    """Auto cards the platform switches now (not handed to an administrator)."""
    return {uuid for uuid in auto_cards(coordinator) if load(coordinator, uuid)["mode"] == "auto"}


def offers(coordinator: Any, card: str, gi: int | None) -> bool:
    """Whether a slice on this card may carry slice jobs."""
    if card not in auto_cards(coordinator):
        return False
    record = load(coordinator, card)
    if record["mode"] == "manual":
        return True
    return gi in record["gis"] and not closing(record)


def closing(record: dict[str, Any]) -> bool:
    return bool(record.get("whole_for") or record.get("want_whole"))


def closing_cards(coordinator: Any) -> set[str]:
    return {uuid for uuid in auto_cards(coordinator) if closing(load(coordinator, uuid))}


# ------------------------------------------------------------------ helper

def _helper(coordinator: Any, *arguments: str) -> dict[str, Any]:
    """Run one fixed helper operation; a refusal comes back as {"error": text}."""
    runner = getattr(coordinator, "mig_helper", None)
    if runner is not None:
        return runner(list(arguments))
    try:
        result = subprocess.run([*HELPER, *arguments], stdin=subprocess.DEVNULL, capture_output=True,
                                text=True, timeout=HELPER_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        return {"error": "切分小助手没有响应，稍后会再试"}
    except OSError:
        return {"error": "找不到切分小助手，请管理员重新安装节点"}
    try:
        value = json.loads(result.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        value = None
    if not isinstance(value, dict):
        value = {"error": "切分小助手没有权限或没有装好，请管理员重新安装节点"}
    if result.returncode and "error" not in value:
        value = {"error": "切分没有完成"}
    return value


def _failed(coordinator: Any, uuid: str, record: dict[str, Any], message: str, now: float) -> None:
    record["failures"] = int(record.get("failures", 0)) + 1
    record["retry_at"] = now + SWITCH_GAP_SECONDS
    record["problem"] = str(message)[:200]
    if record["failures"] >= MAX_FAILURES:
        record["mode"] = "error"
        record["problem"] = "切分出错，需要管理员看一下：" + str(message)[:160]
        coordinator.store.append_event("MIG_MODE_CHANGED", payload={"gpu_uuid": uuid, "mode": "error"})
    save(coordinator, uuid, record)


def _done(record: dict[str, Any]) -> None:
    record["failures"] = 0
    record.pop("problem", None)
    record.pop("retry_at", None)


# --------------------------------------------------------------- the step

def _jobs(coordinator: Any) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    pending = coordinator._ready_pending_jobs()
    whole = [job for job in pending if not job.get("slice") and not job.get("share_gpu")]
    return whole, [job for job in pending if job.get("slice")]


def _usable_by(job: dict[str, Any], card: str) -> bool:
    return not job["requested_gpu_uuids"] or card in job["requested_gpu_uuids"]


def _leased_cards(coordinator: Any) -> set[str]:
    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    result = {d.mig_parent or d.uuid for d in by_uuid.values() if d.uuid in coordinator.gpu_guard.blocked}
    for lease in coordinator.store.list_leases():
        device = by_uuid.get(lease["gpu_uuid"])
        if device is not None and device.mig_parent:
            result.add(device.mig_parent)
        elif str(lease["gpu_uuid"]).startswith("MIG-"):
            last = mig._state(coordinator).last.get(lease["gpu_uuid"])
            result.add(last.mig_parent if last else "")
    return result


def step(coordinator: Any) -> None:
    """Reconcile the records with the cards, then take at most one action."""
    cards = auto_cards(coordinator)
    state = mig._state(coordinator)
    state.growing = False
    if not cards:
        return
    now = coordinator.clock()
    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    present: dict[str, set[int]] = {}
    for item in state.slices.values():
        if item.gi is not None:
            present.setdefault(item.card_uuid, set()).add(item.gi)
    records = {}
    for uuid in cards:
        device = by_uuid.get(uuid)
        record = load(coordinator, uuid)
        if device is not None and uuid not in state.problems:
            _reconcile(coordinator, uuid, record, device, present.get(uuid, set()), now)
        records[uuid] = record
    # The first tick after a start only reconciles (crash recovery).
    if not state.reconciled:
        state.reconciled = True
        return
    whole, slices = _jobs(coordinator)
    leased = _leased_cards(coordinator)
    if _clean_orphans(coordinator, records, by_uuid, now):
        return
    if _revert(coordinator, records, by_uuid, leased, whole, slices, now):
        return
    if _destroy_surplus(coordinator, records, by_uuid, leased, slices, now):
        return
    _grow(coordinator, records, by_uuid, whole, slices, now)


def _reconcile(coordinator: Any, uuid: str, record: dict[str, Any], device: Any, gis: set[int], now: float) -> None:
    before = json.dumps(record, sort_keys=True)
    if record.get("whole_for"):
        try:
            waiting = coordinator.store.get_job(record["whole_for"])["state"] == JobState.PENDING.value
        except Exception:  # noqa: BLE001 - a vanished job promises nothing
            waiting = False
        if not waiting:
            record.pop("whole_for", None)
    if not device.mig_enabled:
        record["gis"] = []
        record.pop("empty_since", None)
        record.pop("want_whole", None)
    else:
        unknown = gis - set(record["gis"])
        if unknown and record.get("creating"):
            # Created just before a crash or timeout: it is ours.
            record["gis"] = sorted(set(record["gis"]) | unknown)
            record.pop("creating", None)
        elif unknown and record["mode"] == "auto":
            record["mode"] = "manual"
            record["problem"] = "这张卡有平台外建的切片，平台暂不管理"
            coordinator.store.append_event("MIG_MODE_CHANGED", payload={"gpu_uuid": uuid, "mode": "manual", "reason": "external"})
        record["gis"] = sorted(set(record["gis"]) & gis)
        if gis:
            record.pop("empty_since", None)
        else:
            record.setdefault("empty_since", now)
        idle = record.setdefault("idle", {})
        for gi in list(idle):
            if int(gi) not in record["gis"]:
                idle.pop(gi)
    if json.dumps(record, sort_keys=True) != before:
        save(coordinator, uuid, record)


def _ready(record: dict[str, Any], now: float) -> bool:
    return record["mode"] == "auto" and not record.get("pending_reset") and now >= record.get("retry_at", 0)


def _clean_orphans(coordinator: Any, records: dict[str, dict[str, Any]], by_uuid: dict[str, Any], now: float) -> bool:
    """A create cut short may leave a GPU instance without a compute instance."""
    for uuid, record in records.items():
        device = by_uuid.get(uuid)
        started = record.get("creating")
        if not started or now - started < CREATE_SECONDS or device is None:
            continue
        orphans: set[int] = set()
        if device.mig_enabled:
            # Listing GPU instances needs root, so the helper lists them.
            listed = _helper(coordinator, "status")
            if "error" in listed:
                record["creating"] = now  # unreadable now; look again in a while
                save(coordinator, uuid, record)
                continue
            card = next((row for row in listed.get("cards", []) if isinstance(row, dict) and row.get("uuid") == uuid), {})
            orphans = {gi for gi in card.get("gis", []) if isinstance(gi, int)} - set(record["gis"])
        record.pop("creating", None)
        for gi in sorted(orphans):
            result = _helper(coordinator, "destroy", uuid, str(gi))
            coordinator.store.append_event("MIG_SLICE_DESTROYED", payload={"gpu_uuid": uuid, "gi": gi, "orphan": True,
                                                                         **({"error": result["error"]} if "error" in result else {})})
        save(coordinator, uuid, record)
        if orphans:
            return True
    return False


def _revert(coordinator: Any, records: dict[str, dict[str, Any]], by_uuid: dict[str, Any], leased: set[str],
            whole: list[dict[str, Any]], slices: list[dict[str, Any]], now: float) -> bool:
    """Return a split card with no running slice to a whole card when wanted."""
    for uuid in sorted(records, key=lambda item: -(by_uuid[item].index if item in by_uuid else 0)):
        record, device = records[uuid], by_uuid.get(uuid)
        if device is None or not device.mig_enabled or not _ready(record, now) or uuid in leased:
            continue
        if uuid in coordinator.gpu_guard.blocked or coordinator._external.get(uuid):
            continue
        wanted = [job for job in whole if _usable_by(job, uuid) and _short_of_cards(coordinator, job, records)]
        top = max((job["priority"] for job in slices), default=None)
        reason = None
        if record.get("whole_for") or record.get("want_whole"):
            reason = record.get("whole_for") or "admin"
        elif wanted and (top is None or max(job["priority"] for job in wanted) >= top):
            reason = wanted[0]["id"]
        elif not record["gis"] and not slices and now - record.get("empty_since", now) >= EMPTY_SECONDS:
            reason = "idle"
        if reason is None:
            continue
        if reason not in ("admin", "idle"):
            # Promised to that job from now on: no slice job takes this card.
            record["whole_for"] = reason
        if now - record.get("switched_at", 0) < SWITCH_GAP_SECONDS:
            save(coordinator, uuid, record)
            continue
        for gi in list(record["gis"]):
            result = _helper(coordinator, "destroy", uuid, str(gi))
            if "error" in result:
                _failed(coordinator, uuid, record, result["error"], now)
                return True
            record["gis"].remove(gi)
            coordinator.store.append_event("MIG_SLICE_DESTROYED", payload={"gpu_uuid": uuid, "gi": gi})
        save(coordinator, uuid, record)
        result = _helper(coordinator, "disable", uuid)
        if "error" in result or result.get("current") == "Enabled":
            if result.get("pending") == "Disabled":
                record["pending_reset"] = True
                record["problem"] = "切回整卡要重启显卡后才生效，请联系管理员"
                save(coordinator, uuid, record)
            else:
                _failed(coordinator, uuid, record, result.get("error", "切回整卡没有完成"), now)
            return True
        _done(record)
        record["switched_at"] = now
        record.pop("want_whole", None)
        record.pop("empty_since", None)
        save(coordinator, uuid, record)
        coordinator.store.append_event("MIG_MODE_CHANGED", payload={"gpu_uuid": uuid, "mig": False, "for": reason})
        return True
    return False


def _short_of_cards(coordinator: Any, job: dict[str, Any], records: dict[str, dict[str, Any]]) -> bool:
    """A waiting whole-card job that free and promised cards do not cover yet."""
    free = sum(1 for device in coordinator._free_devices() if _usable_by(job, device.uuid))
    promised = sum(1 for record in records.values() if record.get("whole_for") == job["id"])
    return free + promised < job["gpu_count"]


def _free_platform_slices(coordinator: Any, records: dict[str, dict[str, Any]], leased: set[str]) -> list[Any]:
    own = {uuid for uuid, record in records.items() if record["mode"] == "auto"}
    return [device for device in mig.free_slices(coordinator) if device.mig_parent in own]


def _destroy_surplus(coordinator: Any, records: dict[str, dict[str, Any]], by_uuid: dict[str, Any],
                     leased: set[str], slices: list[dict[str, Any]], now: float) -> bool:
    """Remove a slice nobody has needed for 2 minutes, so its card can empty."""
    free = _free_platform_slices(coordinator, records, leased)
    for uuid, record in records.items():
        free_gis = {str(mig.slice_ids(device.index)[0]) for device in free if device.mig_parent == uuid}
        idle = {gi: since for gi, since in record.get("idle", {}).items() if gi in free_gis}
        idle.update({gi: now for gi in free_gis if gi not in idle})
        if idle != record.get("idle", {}):
            record["idle"] = idle
            save(coordinator, uuid, record)
    if len(slices) >= len(mig.free_slices(coordinator)):
        return False
    # The card with the fewest slices in use empties first.
    in_use = {uuid: len(record["gis"]) - sum(1 for device in free if device.mig_parent == uuid)
              for uuid, record in records.items()}
    for device in sorted(free, key=lambda item: (in_use[item.mig_parent], -item.index)):
        record = records[device.mig_parent]
        gi = mig.slice_ids(device.index)[0]
        if not _ready(record, now) or now - record.get("idle", {}).get(str(gi), now) < SURPLUS_SECONDS:
            continue
        result = _helper(coordinator, "destroy", device.mig_parent, str(gi))
        if "error" in result:
            _failed(coordinator, device.mig_parent, record, result["error"], now)
            return True
        _done(record)
        record["gis"] = [item for item in record["gis"] if item != gi]
        record.get("idle", {}).pop(str(gi), None)
        save(coordinator, device.mig_parent, record)
        mig._state(coordinator).gone.add(device.uuid)
        coordinator.store.append_event("MIG_SLICE_DESTROYED", payload={"gpu_uuid": device.mig_parent, "gi": gi})
        return True
    return False


def _grow(coordinator: Any, records: dict[str, dict[str, Any]], by_uuid: dict[str, Any],
          whole: list[dict[str, Any]], slices: list[dict[str, Any]], now: float) -> None:
    """Make one more slice for the first slice job that has none to wait for."""
    state = mig._state(coordinator)
    free = len(mig.free_slices(coordinator))
    if len(slices) <= free:
        return
    job = slices[free]
    if any(item["priority"] >= job["priority"] and any(_usable_by(item, uuid) for uuid in records) for item in whole):
        state.auto_reason = "有同等或更高优先级的整卡任务在等，先不切分；它开始后再切半张卡"
        return
    settings = mig.settings(coordinator)
    per_card = getattr(settings, "slices_per_card", 2)
    split = [uuid for uuid, record in records.items()
             if by_uuid.get(uuid) is not None and by_uuid[uuid].mig_enabled and record["mode"] == "auto"
             and uuid not in state.problems and not closing(record) and len(record["gis"]) < per_card]
    ready = [uuid for uuid in split if _ready(records[uuid], now)]
    if split and not ready:
        state.growing = True
        state.auto_reason = "正在切出半张卡，稍后开始"
        return
    if ready:
        # Fill the card with the most slices first, so other cards stay whole.
        target = max(ready, key=lambda uuid: (len(records[uuid]["gis"]), by_uuid[uuid].index))
        state.growing = True
        _create(coordinator, target, records[target], now)
        return
    pinned = {uuid for item in coordinator.store.list_jobs(states=[JobState.PENDING], limit=10_000)
              for uuid in item["requested_gpu_uuids"]}
    idle = [device for device in coordinator._free_devices()
            if device.uuid in records and records[device.uuid]["mode"] == "auto" and device.uuid not in pinned]
    waiting = [device for device in idle if not _ready(records[device.uuid], now)
               or now - records[device.uuid].get("switched_at", 0) < SWITCH_GAP_SECONDS]
    idle = [device for device in idle if device not in waiting]
    if not idle:
        state.growing = bool(waiting)
        state.auto_reason = ("正在切出半张卡，稍后开始" if waiting else
                             "半张卡都在用，也没有空闲的卡可以切分；空出来后按排队顺序开始")
        return
    # The highest free card: low numbers stay whole for multi-card jobs.
    device = max(idle, key=lambda item: item.index)
    record = records[device.uuid]
    state.growing = True
    result = _helper(coordinator, "enable", device.uuid)
    if "error" in result or result.get("current") != "Enabled":
        if result.get("pending") == "Enabled":
            record["pending_reset"] = True
            record["problem"] = "切分模式要重启显卡后才生效，请联系管理员"
            record["switched_at"] = now
            save(coordinator, device.uuid, record)
            coordinator.store.append_event("MIG_MODE_CHANGED", payload={"gpu_uuid": device.uuid, "mig": True, "pending_reset": True})
        else:
            _failed(coordinator, device.uuid, record, result.get("error", "切分没有完成"), now)
        return
    _done(record)
    record.update(switched_at=now, gis=[])
    record.pop("whole_for", None)  # only a lower-priority whole job waited for it
    save(coordinator, device.uuid, record)
    coordinator.store.append_event("MIG_MODE_CHANGED", payload={"gpu_uuid": device.uuid, "mig": True, "for": job["id"]})
    _create(coordinator, device.uuid, record, now)


def _create(coordinator: Any, uuid: str, record: dict[str, Any], now: float) -> None:
    settings = mig.settings(coordinator)
    record["creating"] = now
    save(coordinator, uuid, record)  # written first: a crash leaves the marker
    result = _helper(coordinator, "create", uuid, str(getattr(settings, "profile_id", 9)))
    if "error" in result or not isinstance(result.get("gi"), int):
        record.pop("creating", None)
        _failed(coordinator, uuid, record, result.get("error", "切分没有完成"), now)
        return
    _done(record)
    record.pop("creating", None)
    record["gis"] = sorted({*record["gis"], result["gi"]})
    save(coordinator, uuid, record)
    coordinator.store.append_event("MIG_SLICE_CREATED", payload={"gpu_uuid": uuid, "gi": result["gi"], "ci": result.get("ci")})


# ------------------------------------------------------------ backfill cap

def fill(coordinator: Any, job: dict[str, Any], device: Any, pending: list[dict[str, Any]]) -> bool | None:
    """A free slice on a card the platform may make whole again, while a
    whole-card job of equal or higher priority waits: only interruptible work
    fills it (a loan the head takes back), or one batch per head, as with
    whole cards. None: no such head, start as usual."""
    card = device.mig_parent
    if card not in own_cards(coordinator):
        return None
    head = next((item for item in pending if not item.get("slice") and not item.get("share_gpu")
                 and item["priority"] >= job["priority"] and _usable_by(item, card)), None)
    if head is None:
        return None
    loan = (can_reclaim(head, job) and job.get("yield_policy") in {"now", "save"}
            and (head["dispatch_mode"] != DispatchMode.PREEMPT_SAVE.value
                 or job["checkpoint_capability"] == CheckpointCapability.EPOCH_V1.value))
    batch = "queue-backfill:" + head["id"]
    if not loan and coordinator.store.get_setting(batch, False):
        coordinator._waiting_reason(job, "等待前序整卡任务；本轮不可打断补位已用完")
        return False
    with coordinator.store.transaction() as tx:
        attempt = coordinator._plan_start(job, [device])
        if loan:
            tx.set_setting("borrowed-for:" + job["id"], {"head": head["id"], "attempt": attempt["id"]})
        else:
            tx.set_setting(batch, True)
    return True


# ----------------------------------------------------- whole-card preemption

def _slice_attempts(coordinator: Any, card: str) -> list[dict[str, Any]] | None:
    """Running attempts on this card's slices; None while one is already leaving."""
    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    found = []
    for lease in coordinator.store.list_leases():
        device = by_uuid.get(lease["gpu_uuid"])
        if device is None or device.mig_parent != card:
            continue
        attempt = coordinator.store.get_attempt(lease["attempt_id"])
        if attempt["state"] != AttemptState.RUNNING.value:
            return None
        found.append(attempt)
    return found


def _single(job: dict[str, Any], attempt: dict[str, Any]) -> VictimCandidate:
    return VictimCandidate(
        attempt_id=attempt["id"], job_id=job["id"], priority=job["priority"], gpu_count=1,
        checkpoint_capability=job["checkpoint_capability"], yield_policy=job.get("yield_policy", "legacy"),
        restart_policy=job["restart_policy"], preempt_idle_only=job.get("preempt_idle_only", False),
        state=attempt["state"], gpu_uuids=tuple(attempt["gpu_uuids"]),
    )


def card_candidates(coordinator: Any, requester: dict[str, Any]) -> list[VictimCandidate]:
    """All slices of one split card as one whole-card victim, only when every
    one of them may be interrupted for this job under the existing rules."""
    if requester.get("slice") or requester.get("share_gpu"):
        return []
    result = []
    kept = kept_terminals.returned(coordinator.store)
    for card in sorted(own_cards(coordinator)):
        record = load(coordinator, card)
        if record.get("whole_for") not in (None, requester["id"]) or not _usable_by(requester, card):
            continue
        attempts = _slice_attempts(coordinator, card)
        if not attempts:
            continue
        members = []
        for attempt in attempts:
            job = coordinator.store.get_job(attempt["job_id"])
            single = _single(job, attempt)
            loan = (coordinator._borrowed_for(job, attempt) == requester["id"]
                    and job.get("yield_policy") in {"now", "save"})
            if (attempt["id"] in kept or coordinator._attempt_is_quarantine_affected(attempt)
                    or not coordinator._victim_in_scope(requester, job, attempt)
                    or preemption_mode(requester["dispatch_mode"], single) is None
                    or not (job["priority"] < requester["priority"] or loan and job["priority"] == requester["priority"])):
                members = []
                break
            members.append((job, single))
        if not members:
            continue
        # Stand-in for the group: the highest-priority member answers for it.
        job, lead = max(members, key=lambda item: (item[0]["priority"], item[1].attempt_id))
        epoch = all(item.checkpoint_capability == CheckpointCapability.EPOCH_V1.value for _, item in members)
        result.append(VictimCandidate(
            attempt_id=lead.attempt_id, job_id=lead.job_id, priority=lead.priority, gpu_count=1,
            checkpoint_capability=CheckpointCapability.EPOCH_V1.value if epoch else lead.checkpoint_capability,
            yield_policy="now", restart_policy=lead.restart_policy,
            preempt_idle_only=all(item.preempt_idle_only for _, item in members), gpu_uuids=(card,),
        ))
    return result


def expand_victims(coordinator: Any, requester: dict[str, Any], victims: Iterable[VictimCandidate]) -> list[VictimCandidate]:
    """Replace each whole-card stand-in by every slice on that card."""
    result: list[VictimCandidate] = []
    cards = set(auto_cards(coordinator))
    for victim in victims:
        card = victim.gpu_uuids[0] if len(victim.gpu_uuids) == 1 else None
        if card not in cards or not mig.holds_slice(coordinator.store.get_attempt(victim.attempt_id)):
            result.append(victim)
            continue
        for attempt in _slice_attempts(coordinator, card) or ():
            result.append(_single(coordinator.store.get_job(attempt["job_id"]), attempt))
        record = load(coordinator, card)
        record["whole_for"] = requester["id"]
        save(coordinator, card, record)
    return result


def promised(coordinator: Any, requester: dict[str, Any]) -> set[str]:
    """Split cards this whole-card job will get once they are whole again."""
    if requester.get("slice") or requester.get("share_gpu"):
        return set()
    leased_whole = {lease["gpu_uuid"] for lease in coordinator.store.list_leases()}
    busy = _leased_cards(coordinator)
    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    top = max((job["priority"] for job in _jobs(coordinator)[1]), default=None)
    result = set()
    for card in own_cards(coordinator):
        record = load(coordinator, card)
        if card in leased_whole or record.get("pending_reset"):
            continue
        device = by_uuid.get(card)
        if record.get("whole_for") == requester["id"] or (
                not record.get("whole_for") and device is not None and device.mig_enabled
                and card not in busy and _usable_by(requester, card)
                and (top is None or requester["priority"] >= top)):
            result.add(card)
    return result


# --------------------------------------------------- borrowed slices leave

def return_borrowed(coordinator: Any) -> int:
    """The team waits for whole cards: guests leave one split card whose
    slices are all borrowed, which then becomes whole for the team."""
    from .constants import ACTIVE_ATTEMPT_STATES

    waiting = [job for job in coordinator._ready_pending_jobs()
               if not is_guest(job) and not job.get("slice") and not job.get("share_gpu")]
    if not waiting:
        return 0
    for attempt in coordinator.store.list_attempts(states=ACTIVE_ATTEMPT_STATES, limit=10_000):
        if (attempt["gpu_uuids"] and not mig.holds_slice(attempt)
                and is_guest(coordinator.store.get_job(attempt["job_id"]))):
            return 0  # whole borrowed cards go back first
    records = {card: load(coordinator, card) for card in own_cards(coordinator)}
    busy = _leased_cards(coordinator)
    coming = sum(1 for card, record in records.items() if record.get("whole_for") or card not in busy and any(
        device.uuid == card and device.mig_enabled for device in coordinator._snapshot))
    demand = sum(job["gpu_count"] for job in waiting if not job["requested_gpu_uuids"])
    if demand <= len(coordinator._free_devices()) + coming:
        return 0
    choices = []
    for card, record in records.items():
        attempts = _slice_attempts(coordinator, card)
        if not attempts or record.get("whole_for"):
            continue
        jobs = [coordinator.store.get_job(attempt["job_id"]) for attempt in attempts]
        if all(is_guest(job) for job in jobs):
            latest = max(attempt.get("started_at") or 0 for attempt in attempts)
            choices.append((len(attempts), -latest, card, list(zip(attempts, jobs))))
    if not choices:
        return 0
    _, _, card, members = min(choices)
    requester = {**waiting[0], "dispatch_mode": DispatchMode.QUEUE.value}
    for attempt, job in members:
        coordinator._plan_preemption(requester, [VictimCandidate(
            attempt_id=attempt["id"], job_id=job["id"], priority=job["priority"], gpu_count=1,
            checkpoint_capability=job["checkpoint_capability"], yield_policy="now")])
    record = records[card]
    record["whole_for"] = waiting[0]["id"]
    save(coordinator, card, record)
    return len(members)


# ------------------------------------------------------------ admin and status

def api(coordinator: Any, arguments: dict[str, Any]) -> dict[str, Any]:
    """``gpu mig auto|manual|off CARD``: hand a card to the platform or an administrator."""
    index, mode = arguments.get("index"), arguments.get("mode")
    if set(arguments) - {"index", "mode"} or mode not in MODES or isinstance(index, bool) or not isinstance(index, int):
        raise ApiError("BAD_REQUEST", "用法：gpu mig auto|manual|off 卡号")
    card = next((device.uuid for device in coordinator._snapshot
                 if device.index == index and not getattr(device, "mig_parent", None)), None)
    if card is None or card not in auto_cards(coordinator):
        raise ApiError("BAD_REQUEST", f"GPU {index} 没有开放按需切分（节点安装配置 mig.auto_gpu_uuids）")
    record = load(coordinator, card)
    if mode == "auto":
        _done(record)
        record.update(mode="auto")
        record.pop("pending_reset", None)
    elif mode == "manual":
        record.update(mode="manual", problem="管理员手工管理这张卡，平台不切换")
    else:
        if record["mode"] != "auto":
            raise ApiError("BAD_REQUEST", f"GPU {index} 现在不归平台切换；先执行 gpu mig auto {index}")
        record["want_whole"] = True
    save(coordinator, card, record)
    coordinator.store.append_event("MIG_MODE_CHANGED", payload={"gpu_uuid": card, "mode": mode, "by": "admin"})
    return {"index": index, "mode": record["mode"], **({"problem": record["problem"]} if record.get("problem") else {})}


def card_rows(coordinator: Any) -> list[tuple[str, dict[str, Any]]]:
    rows = []
    by_uuid = {device.uuid: device for device in coordinator._snapshot}
    for card in auto_cards(coordinator):
        device = by_uuid.get(card)
        if device is None:
            continue
        record = load(coordinator, card)
        state = ("closing" if closing(record) and device.mig_enabled else
                 "split" if device.mig_enabled else "whole")
        rows.append((card, {"index": device.index, "mode": record["mode"], "state": state,
                            **({"problem": record["problem"]} if record.get("problem") else {})}))
    return rows
