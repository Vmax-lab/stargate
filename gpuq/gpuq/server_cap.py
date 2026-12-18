"""Per-submitter policy for simultaneous GPU leases on a main-site node.

Pending jobs retain their complete request. Only the coordinator lock and the
transaction that reserves cards can commit the policy for a new attempt.
"""
from __future__ import annotations

from collections import defaultdict
import json
from pathlib import Path
import re
import uuid
from typing import Any

from . import mig
from .policy import forced_idle, is_idle_victim

LIMIT = 4
KEY = "server-cap:"
FIELDS = ("priority", "dispatch_mode", "yield_policy", "restart_policy",
          "preempt_idle_only", "preempt_opt_in_only", "auto_scale_up")


def applies(job: dict) -> bool:
    # The installed executor supplies the submitter and its fixed profile.
    return (job["gpu_count"] > 0 and job["owner"].startswith("portal:")
            and not job["env"].get("STARGATE_CORE_PROFILE", "").startswith("team-"))


def idle(policy: dict) -> bool:
    return is_idle_victim(policy["priority"], policy["yield_policy"], bool(policy["preempt_idle_only"]))


def public(record: dict) -> dict:
    requested = record["requested"]
    return {"limit": LIMIT, "used": record["used"], "limited": record["limited"],
            "requested_priority": requested["priority"], "idle": idle(requested)}


def effective(record: dict, shared: bool) -> dict:
    if not record["limited"]:
        return record["requested"]
    # Shared holders are reclaimed as a group. Their SQLite constraint
    # deliberately disallows a per-holder voluntary yield contract.
    return dict(priority=0, dispatch_mode="queue", yield_policy="never" if shared else "now",
                restart_policy="on-preempt" if record["kind"] == "batch" else "never",
                preempt_idle_only=True, preempt_opt_in_only=False, auto_scale_up=False)


class Usage:
    """Known allocations merge on the physical card. Unplaced slots add."""
    def __init__(self) -> None:
        self.cards: dict[str, float] = {}
        self.total = 0.0

    def add(self, count: int, cards: list[str], sliced: bool, *, reserve: bool = True) -> float:
        weight = 0.5 if sliced else 1
        amount = self.total + max(0, count - len(cards)) * weight
        for card in cards:
            old = self.cards.get(card, 0)
            new = min(1, old + weight)
            amount += new - old
            if reserve:
                self.cards[card] = new
        if reserve:
            self.total = amount
        return amount


def over_limit(minimum: int, projected: float) -> bool:
    # Large single jobs keep their original contract, even on a busy node.
    return minimum <= LIMIT and projected > LIMIT


def _kind(c: Any, job: dict) -> str | None:
    """Older portal jobs have no type flag. Use the installed profile's
    original job record, never a path in a submitted command or workspace."""
    kind = c.store.get_setting("console-kind:" + job["id"])
    if kind in ("batch", "interactive"):
        return kind
    if job["env"].get("GPUQ_CONSOLE_OCI") != "1":
        return None
    try:
        key = str(uuid.UUID(job["submit_key"]))
        root = c.config.archive_path.resolve().parent
        profile = job["env"].get("STARGATE_CORE_PROFILE")
        folder = root / "node"
        if profile:
            if not re.fullmatch(r"[A-Za-z0-9]+", profile):
                return None
            folder = root / "profiles" / profile
        config = json.loads((folder / "node-config.json").read_text())
        spec = json.loads((Path(config["root"]) / "jobs" / (key + ".json")).read_text())
        if spec["id"] == key and job["owner"] == "portal:" + spec["userId"]:
            return "interactive" if spec.get("interactive") else "batch"
    except (KeyError, ValueError, OSError, TypeError, AttributeError):
        pass
    return None  # never replay unidentified interactive input


def _holders(c: Any):
    allocations = defaultdict(list)
    parents = {d.uuid: d.mig_parent for d in c._snapshot if d.mig_parent}
    for lease in c.store.list_leases():
        card = lease["gpu_uuid"]
        if card.startswith("MIG-"):
            card = parents.get(card) or "parent:" + str(mig.card_index(lease["gpu_index"]))
        allocations[lease["job_id"], lease["attempt_id"]].append(card)
    for (jid, aid), cards in allocations.items():
        job = c.store.get_job(jid)
        if applies(job):
            yield job, aid, cards


def _amount(job: dict, cards: list[str]):
    return job["gpu_count"], cards, bool(job.get("slice"))


def _normal(job: dict) -> bool:
    return (job["min_gpu_count"] > LIMIT or not idle(job)) and not forced_idle(job)


def _usage(c: Any):
    accounts = defaultdict(Usage)
    for job, _, cards in _holders(c):
        if _normal(job):
            accounts[job["owner"]].add(*_amount(job, cards))
    return accounts


def _limited(account: Usage, job: dict, cards: list[str]) -> bool:
    return _normal(job) and over_limit(job["min_gpu_count"], account.add(*_amount(job, cards), reserve=False))


def order(c: Any, jobs: list[dict]) -> list[dict]:
    """Project against live leases only. A waiting job reserves nothing."""
    if not any(applies(j) for j in jobs):
        return jobs
    accounts = _usage(c)
    result = []
    for item in jobs:
        job = item.get("_cap_source", item)
        if applies(job) and _limited(accounts[job["owner"]], job, job["requested_gpu_uuids"]):
            job = {**job, **effective({"limited": True, "kind": None}, False),
                   "_cap_source": job, "server_cap": {"limited": True}}
        result.append(job)
    return sorted(result, key=lambda j: (-j["priority"], j.get("sequence", 0)))


def ordered(c: Any, jobs: list[dict], fallback: dict | None = None):
    """Another allocation in this pass may change who is next."""
    epoch = getattr(c, "_cap_epoch", 0)
    for index in range(len(jobs)):
        if epoch != getattr(c, "_cap_epoch", 0):
            epoch = c._cap_epoch
            rest = order(c, jobs[index:])
            if fallback:
                rest.sort(key=lambda job: fallback[job["id"]] is not None)
            jobs[index:] = rest
        yield jobs[index]


def _update(store: Any, db: Any, jid: str, policy: dict):
    db.execute("""UPDATE jobs SET priority=?, dispatch_mode=?, yield_policy=?, restart_policy=?,
                  preempt_idle_only=?, preempt_opt_in_only=?, auto_scale_up=?,
                  updated_at=?, version=version+1 WHERE id=?""",
               (*[policy[k] for k in FIELDS], store._now(), jid))


def _save(c: Any, job: dict, account: Usage, cards: list[str], old: dict | None = None):
    limited = False if old else _limited(account, job, cards)
    record = dict(requested=old["requested"] if old else {k: job[k] for k in FIELDS},
                  used=account.total, limited=limited, kind=old["kind"] if old else _kind(c, job))
    with c.store._transaction() as db:
        c.store.set_setting(KEY + job["id"], record)
        if limited or old:
            _update(c.store, db, job["id"], effective(record, job["share_gpu"]))
    return c.store.get_job(job["id"])


def start(c: Any, job: dict, devices: list) -> dict:
    job = job.get("_cap_source", job)
    if not applies(job):
        return job
    c._cap_epoch = getattr(c, "_cap_epoch", 0) + 1
    return _save(c, job, _usage(c)[job["owner"]], [d.mig_parent or d.uuid for d in devices])


def requeue(store: Any, db: Any, jid: str) -> None:
    record = store.get_setting(KEY + jid)
    if record:
        if record["limited"]:
            _update(store, db, jid, record["requested"])
        store.delete_setting(KEY + jid)


def refresh(c: Any) -> set[str]:
    """First scan migrates live attempts. Subsequent scans only promote.
    Leave loans, transitions and partially delivered signals untouched."""
    accounts = defaultdict(Usage)
    migrated = set()
    with c.store.transaction() as tx:
        waiting = []
        for job, aid, cards in _holders(c):
            record = tx.get_setting(KEY + job["id"])
            if record and not record["limited"]:
                if _normal(job):
                    accounts[job["owner"]].add(*_amount(job, cards))
                continue
            attempt = tx.get_attempt(aid)
            busy = (attempt["state"] not in ("RUNNING", "PLANNED", "STARTING")
                    or job["state"] not in ("RUNNING", "STARTING")
                    or attempt.get("preempt_nonce") or c._borrowed_for(job, attempt)
                    or tx.get_active_scale_up_plan(job["id"])
                    or any(a["action_type"] != "START_UNIT"
                           for a in tx.list_actions(attempt_id=aid, states=["PENDING"])))
            when = attempt.get("started_at") or attempt["created_at"]
            # First assign legacy holders in launch order, including skipped
            # holders at their actual position. Then fill holes from live P0s.
            waiting.append(((bool(record), when, job["sequence"]), job, record, cards, busy))
        for _, job, record, cards, busy in sorted(waiting, key=lambda item: item[0]):
            account = accounts[job["owner"]]
            if busy:
                if _normal(job):
                    account.add(*_amount(job, cards))
                continue
            if record and over_limit(job["min_gpu_count"], account.add(*_amount(job, cards), reserve=False)):
                continue
            updated = _save(c, job, account, cards, record)
            if not record and updated["server_cap"]["limited"]:
                migrated.add(job["id"])
            if _normal(updated):
                account.add(*_amount(updated, cards))
    return migrated
