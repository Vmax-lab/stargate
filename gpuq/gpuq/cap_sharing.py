"""Whole-card returns of groups of forced-idle shared holders."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import replace
import json
from typing import Any

from .policy import VictimCandidate, can_reclaim, forced_idle


def _usable(c: Any, card: str) -> bool:
    return (card in c.config.managed_gpu_uuids and card not in c._quarantines
            and card not in c.gpu_guard.blocked and card not in c._mig_uuids
            and not c._external.get(card))


def candidates(c: Any, requester: dict | None) -> list[VictimCandidate]:
    groups = defaultdict(list)
    for lease in c.store.list_leases():
        groups[lease["gpu_uuid"]].append(lease)
    result = []
    for card, leases in groups.items():
        if not _usable(c, card):
            continue
        members = []
        for lease in leases:
            job = c.store.get_job(lease["job_id"])
            if (not job["share_gpu"] or not forced_idle(job) or job["state"] != "RUNNING"
                    or job["id"] in getattr(c, "_cap_migrated", ())
                    or requester and not can_reclaim(requester, job)):
                break
            attempt = c.store.get_attempt(lease["attempt_id"])
            if (attempt["state"] != "RUNNING" or attempt["gpu_uuids"] != [card]
                    or c._attempt_is_quarantine_affected(attempt)):
                break
            members.append(VictimCandidate(
                attempt_id=attempt["id"], job_id=job["id"], priority=0, gpu_count=1,
                gpu_uuids=(card,), yield_policy="now", checkpoint_capability="none",
                preempt_idle_only=True, restart_policy=job["restart_policy"]))
        else:
            result.append(replace(members[0], shared_group=tuple(members)))
    return result


def expand(c: Any, requester: dict, victims):
    victims = list(victims)
    if not any(v.shared_group for v in victims):
        return victims
    # Under the same coordinator lock, invalidate the whole decision if the
    # membership or an external holder changed before the gang transaction.
    eligible = candidates(c, requester)
    if any(v.shared_group and v not in eligible for v in victims):
        return []
    return [m for v in victims for m in (v.shared_group or (v,))]


def promises(c: Any, requester: str | None = None) -> set[str]:
    """Deduplicate holders and cover the gap between release and idle samples.
    A new lease or foreign process invalidates the old promise immediately."""
    groups = defaultdict(set)
    with c.store._read_connection() as db:
        rows = db.execute("""
            SELECT a.id, a.gpu_uuids_json, r.id AS requester
            FROM attempts a JOIN jobs j ON j.id=a.job_id
            JOIN jobs r ON r.id=a.preempt_requested_by_job_id
            WHERE j.share_gpu AND j.owner GLOB 'portal:*' AND r.state='PENDING'
              AND a.preempt_nonce LIKE 'now-%'
        """).fetchall()
    if not rows:
        return set()
    for row in rows:
        if not requester or row["requester"] == requester:
            for card in json.loads(row["gpu_uuids_json"]):
                groups[card, row["requester"]].add(row["id"])
    holders = defaultdict(set)
    for lease in c.store.list_leases():
        holders[lease["gpu_uuid"]].add(lease["attempt_id"])
    devices = {d.uuid: d for d in c._snapshot}
    result = set()
    for (card, _), leaving in groups.items():
        if not _usable(c, card) or not holders[card].issubset(leaving):
            continue
        device = devices.get(card)
        if holders[card] or (device and not device.compute_pids
                             and device.memory_used_mib <= c.config.max_idle_memory_mb):
            result.add(card)
    return result


def returning(c: Any, attempt: dict) -> bool:
    owner = attempt.get("preempt_requested_by_job_id")
    return bool(owner and forced_idle(c.store.get_job(attempt["job_id"]))
                and set(attempt["gpu_uuids"]) <= promises(c, owner))
