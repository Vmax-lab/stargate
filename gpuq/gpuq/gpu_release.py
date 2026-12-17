"""Atomic idle release for one run on explicitly enabled schedulers."""
from __future__ import annotations

from typing import Any

from . import gpu_idle, kept_terminals
from .store import IDLE_RELEASE

EVENT = "GPU_IDLE_RELEASED"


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
        return True
