"""Atomic idle release for one run on explicitly enabled schedulers."""
from __future__ import annotations

from typing import Any

from . import gpu_guard, gpu_idle, kept_terminals
from .constants import TERMINAL_JOB_STATES
from .store import IDLE_RELEASE

EVENT = "GPU_IDLE_RELEASED"


def allocation_status(store: Any, job: dict, attempt: dict | None, history=None) -> dict:
    """Expose the latest run only. A retry must never inherit a previous release."""
    marker = (attempt or {}).get("gpu_release")
    if marker:
        released = marker["released_at"]
    elif job["state"] in TERMINAL_JOB_STATES:
        # A poll can miss the entire interval between release and exit.
        rows = history if history is not None else store.list_allocation_history(job_id=job["id"], limit=1)
        if not rows or rows[0]["release_reason"] != EVENT:
            return {}
        if attempt is None:
            attempts = store.list_attempts(job_id=job["id"], limit=1)
            attempt = attempts[0] if attempts else None
        if not attempt or rows[0]["attempt_id"] != attempt["id"]:
            return {}
        released = rows[0]["released_at"]
    else:
        return {}
    return {
        "cpu_only": True, "gpu_count": job["gpu_count"], "assigned_gpu_count": 0, "assigned_gpu_indices": [], "assigned_gpu_uuids": [],
        "gpu_release": {"attempt_id": attempt["id"], "ordinal": attempt["ordinal"], "reason": "idle",
                        "released_at": released, "gpu_count": len((marker or attempt)["gpu_uuids"])},
    }


def release_due(coordinator: Any, attempt_id: str) -> bool:
    """Return the entire allocation once, preserving the job and its unit."""
    c = coordinator
    with c._lock:
        observer = c.gpu_idle
        if (not observer.release_enabled or c._health != "ok" or c._recovery_scans < 2
                or attempt_id not in observer.fresh_due):
            return False
        with c.store.transaction() as tx:
            attempt = tx.get_attempt(attempt_id)
            job_id = attempt["job_id"]
            leases = tx.list_leases(attempt_id=attempt_id)
            if (not leases or attempt.get("preempt_nonce") or attempt.get("preempt_requested_by_job_id")
                    or tx.get_setting(kept_terminals.RETURNED + attempt_id) is not None
                    or tx.get_active_scale_up_plan(job_id) or tx.list_scale_up_reservations(job_id=job_id)
                    or not gpu_idle._eligible(c, [attempt], leases)):
                return False
            # Never convert a lost or partial lease bundle into a valid release.
            assigned = set(zip(attempt["gpu_uuids"], attempt["gpu_indices"]))
            if assigned != {(row["gpu_uuid"], row["gpu_index"]) for row in leases}:
                return False
            window = observer.windows.get(attempt_id)
            if not window or not window.due or not 0 <= c.monotonic() - window.sampled_at <= observer.max_gap:
                return False

            now = c.clock()
            release = dict(attempt_id=attempt_id, reason="idle", released_at=now,
                           gpu_indices=attempt["gpu_indices"], gpu_uuids=attempt["gpu_uuids"])
            tx.release_leases(attempt_id=attempt_id, reason=EVENT)
            tx.set_setting(IDLE_RELEASE + attempt_id, release)
            loan_key = "borrowed-for:" + job_id
            loan = tx.get_setting(loan_key)
            if loan and loan.get("attempt") == attempt_id:
                tx.delete_setting(loan_key)
            saved = tx.get_setting(gpu_idle.SETTING)
            if saved and saved["windows"].pop(attempt_id, None) is not None:
                if saved["windows"]:
                    tx.set_setting(gpu_idle.SETTING, saved)
                else:
                    tx.delete_setting(gpu_idle.SETTING)
            tx.append_event(EVENT, job_id=job_id, attempt_id=attempt_id, payload=release, created_at=now)

        # The transaction has committed. A later flush must not resurrect this timer.
        observer.windows.pop(attempt_id)
        observer.fresh_due.discard(attempt_id)
        observer.whole.targets.pop(attempt_id, None)
        c._release_counts.pop(attempt_id, None)
        gpu_guard.note(attempt, gpu_guard.RELEASED)
        kept_terminals.idle_note(c, attempt_id, kept_terminals.IDLE_RELEASE)
        return True
