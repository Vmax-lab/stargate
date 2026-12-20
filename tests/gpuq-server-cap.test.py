"""One SQLite database per simulated node. No GPU or systemd processes."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

loader = importlib.util.spec_from_file_location("cap_fixture", Path(__file__).with_name("gpuq-priority.test.py"))
F = importlib.util.module_from_spec(loader)
loader.loader.exec_module(F)
from gpuq import server_cap as cap, cap_sharing
from gpuq.constants import AttemptState, JobState

OWNER = "portal:member"
PEER = "portal:peer"


class ServerCap(unittest.TestCase):
    def setUp(self):
        F.SchedulerPriorityTests.setUp(self)
        self.pool(8)

    def pool(self, size):
        self.config = replace(self.config, managed_gpu_uuids=tuple(f"GPU-{i}" for i in range(size)),
                              archive_path=self.root / "gpuq.pyz")
        self.c = self.coordinator
        self.c.config = self.config
        self.snapshot()

    def snapshot(self):
        self.c = self.coordinator
        self.c._snapshot = tuple(F.GpuDevice(i, card, 24000, 0, 24000, 0, ())
                                 for i, card in enumerate(self.config.managed_gpu_uuids))
        self.c._idle_counts = {d.uuid: 2 for d in self.c._snapshot}

    def raw(self, **overrides):
        return dict({"submit_key": str(F.uuid.uuid4()), "owner": OWNER, "name": "task", "priority": 2,
                     "dispatch_mode": "queue", "yield_policy": "never", "restart_policy": "never",
                     "checkpoint_capability": "none", "gpu_count": 1, "placement": "any",
                     "requested_gpu_uuids": [], "preempt_idle_only": True, "console_kind": "batch",
                     "argv": [F.sys.executable, "-c", "pass"], "cwd": str(self.root), "env": {}}, **overrides)

    def submit(self, **kwargs):
        return self.store.get_job(self.c.handle_api("submit", self.raw(**kwargs))["job_id"])

    def job(self, job):
        return self.store.get_job(job["id"])

    def attempt(self, job):
        return self.store.list_attempts(job_id=job["id"])[0]

    def launch(self, job, indices):
        self.c._plan_start(job, [self.c._snapshot[i] for i in indices])
        return self.running(job)

    def running(self, job):
        aid = self.attempt(job)["id"]
        self.store.update_attempt(aid, state=AttemptState.RUNNING, invocation_id="a" * 32)
        self.store.update_job(job["id"], state=JobState.RUNNING)
        self.c._statuses[aid] = F.SimpleNamespace(control_group="/" + aid, main_pid=1, is_cleanup_ready=False)
        return self.job(job)

    def finish(self, job, code=0):
        aid = self.attempt(job)["id"]
        self.store.update_attempt(aid, state=AttemptState.DRAINING, exit_code=code)
        self.c._finalize_attempt(self.store.get_attempt(aid))

    def test_common_fixture(self):
        fixture = json.loads((Path(__file__).parent / "fixtures/server-cap.json").read_text())
        self.assertEqual(cap.LIMIT, fixture["limit"])
        for case in fixture["cases"]:
            with self.subTest(case=case["name"]):
                usage = cap.Usage()
                for row in case["existing"]:
                    if not (row.get("released") or row.get("limited") or row.get("idle")):
                        usage.add(row["cards"], row.get("assigned", row.get("pinned", [])), row.get("slice"))
                self.assertEqual(usage.total, case["used"])
                job = case["candidate"]
                amount = usage.add(job["cards"], job.get("pinned", []), job.get("slice"))
                self.assertEqual(amount, case["projected"])
                minimum = job.get("elastic", {}).get("minCards", job["cards"])
                self.assertEqual(cap.over_limit(minimum, amount), case["limited"])

    def test_nine_sequential(self):
        self.pool(1)
        jobs = [self.submit(priority=3) for _ in range(9)]
        for job in jobs:
            self.c._schedule()
            self.assertEqual(self.job(job)["state"], "STARTING")
            self.assertEqual(self.running(job)["priority"], 3)
            self.assertFalse(self.job(job)["server_cap"]["limited"])
            self.finish(job)

    def test_concurrent_submit_reorders_after_each_allocation(self):
        self.pool(6)
        with ThreadPoolExecutor(max_workers=4) as executor:
            own = list(executor.map(lambda _: self.submit(priority=4), range(8)))
        peer = self.submit(owner=PEER, priority=1)
        self.assertTrue(all(j["priority"] == 4 and "server_cap" not in j for j in own))
        self.c._schedule()
        started = [self.job(j) for j in own if self.job(j)["state"] == "STARTING"]
        self.assertCountEqual([j["priority"] for j in started], [4, 4, 4, 4, 0])
        self.assertEqual(self.job(peer)["priority"], 1)
        self.assertEqual(self.job(peer)["state"], "STARTING")
        waiting = next(j for j in own if self.job(j)["state"] == "PENDING")
        result = self.c.handle_api("set_priority_rank", {"job_id": waiting["id"], "priority": 3})
        self.assertEqual(result["priority"], 3)
        self.finish(self.running(next(j for j in started if j["priority"] == 4)))
        self.c._schedule()
        self.assertEqual(self.job(next(j for j in started if j["priority"] == 0))["priority"], 4)

    def test_large_and_elastic(self):
        for size, minimum in [(5, 5), (8, 8), (8, 5), (8, 2)]:
            for used in [0, 4]:
                with self.subTest(size=size, minimum=minimum, used=used):
                    self.pool(12)
                    prior = self.launch(self.submit(gpu_count=used), range(used)) if used else None
                    job = self.submit(gpu_count=size, min_gpu_count=minimum, elastic_gpu_count=size != minimum,
                                      priority=3, checkpoint_capability="epoch-v1", yield_policy="save")
                    running = self.launch(job, range(used, used + minimum))
                    self.assertEqual(running["priority"], 0 if minimum == 2 else 3)
                    self.assertEqual(running["yield_policy"], "now" if minimum == 2 else "save")
                    if not used and minimum > 4:
                        small = self.launch(self.submit(), [10])
                        self.assertEqual(small["priority"], 0)
                        self.finish(small)
                    self.finish(job)
                    if prior:
                        self.finish(prior)

    def test_crossing_gang_and_recovery(self):
        first = self.launch(self.submit(gpu_count=3), [0, 1, 2])
        second = self.launch(self.submit(gpu_count=2, priority=4), [3, 4])
        third = self.launch(self.submit(), [5])
        self.assertEqual((second["priority"], second["restart_policy"], third["priority"]), (0, "on-preempt", 2))
        self.c._schedule()
        self.assertEqual(self.job(second)["priority"], 0)
        self.finish(first)
        self.c._schedule()
        restored = self.job(second)
        self.assertEqual((restored["priority"], restored["yield_policy"], restored["restart_policy"]), (4, "never", "never"))
        self.assertEqual(self.job(third)["priority"], 2)
        self.assertEqual(self.attempt(second)["id"], self.attempt(restored)["id"])

    def test_scope(self):
        first = self.launch(self.submit(gpu_count=4, priority=0), range(4))
        self.assertFalse(first["server_cap"]["idle"])
        for detail in [dict(owner="guest:peer"), dict(env={"STARGATE_CORE_PROFILE": "team-example"}),
                       dict(owner="native")]:
            extra = self.launch(self.submit(**detail), [4])
            self.assertNotIn("server_cap", extra)
            self.finish(extra)
        cpu = self.launch(self.submit(gpu_count=0), [])
        self.assertNotIn("server_cap", cpu)
        idle = self.launch(self.submit(priority=0, yield_policy="now"), [4])
        self.assertFalse(idle["server_cap"]["limited"])
        self.assertTrue(idle["server_cap"]["idle"])
        extra = self.launch(self.submit(), [5])
        self.assertTrue(extra["server_cap"]["limited"])


    def full(self, **extra):
        self.pool(5)
        self.launch(self.submit(gpu_count=4), range(4))
        return self.launch(self.submit(**extra), [4])

    def test_only_another_waiting_user_without_free_cards(self):
        self.pool(6)
        self.launch(self.submit(gpu_count=4), range(4))
        victim = self.launch(self.submit(priority=3, yield_policy="save", checkpoint_capability="epoch-v1"), [4])
        self.c._schedule()
        free = self.submit(owner=PEER)
        self.c._schedule()
        self.assertEqual(self.job(free)["state"], "STARTING")
        self.assertEqual(self.job(victim)["state"], "RUNNING")
        own = self.submit(priority=4, gpu_count=5)
        self.assertFalse(any(v.job_id == victim["id"] for v in self.c._running_candidates(own)))
        self.c.handle_api("cancel", {"job_id": own["id"]})
        save = self.submit(owner=PEER, dispatch_mode="preempt-save", preempt_idle_only=False)
        self.c._schedule()
        self.assertEqual(self.job(victim)["state"], "RUNNING")
        self.c.handle_api("cancel", {"job_id": save["id"]})
        waiter = self.submit(owner=PEER)
        self.c._schedule()
        self.assertEqual(self.attempt(victim)["state"], "TERM_REQUESTED")
        self.assertTrue(self.c._preemption_is_still_needed(self.attempt(victim)))
        self.assertEqual(self.attempt(victim)["preempt_requested_by_job_id"], waiter["id"])
        self.finish(victim, -15)
        self.assertEqual(self.job(victim)["state"], "PENDING")
        self.assertNotIn("server_cap", self.job(victim))
        self.assertEqual(self.job(victim)["priority"], 3)
        self.c._schedule()
        self.assertEqual(self.job(waiter)["state"], "STARTING")
        self.finish(self.running(waiter))
        self.c._schedule()
        self.assertIsNone(self.attempt(victim)["launch_resume_checkpoint_path"])
        self.assertEqual(self.job(victim)["priority"], 0)

    def test_overflow_batch_requeues_twice_even_while_normal_slots_stay_full(self):
        victim = self.full(priority=3)
        for ordinal in (1, 2):
            peer = self.submit(owner=PEER)
            self.c._schedule()
            self.assertEqual(self.job(victim)["state"], "PREEMPTING")
            self.finish(victim, -15)
            self.store.close()
            self.store.open()
            self.c._schedule()
            self.assertEqual(self.job(peer)["state"], "STARTING")
            self.running(peer)
            self.c._schedule()
            queued = self.job(victim)
            self.assertEqual((queued["state"], queued["sequence"]), ("PENDING", victim["sequence"]))
            self.assertEqual(self.attempt(victim)["state"], "PREEMPTED")
            self.assertFalse(any(l["job_id"] == victim["id"] for l in self.store.list_leases()))
            self.finish(peer)
            self.c._schedule()
            self.c._schedule()
            self.assertEqual(self.job(victim)["state"], "STARTING")
            attempts = self.store.list_attempts(job_id=victim["id"])
            self.assertEqual(len(attempts), ordinal + 1)
            self.assertEqual(attempts[0]["gpu_indices"], [4])
            self.assertEqual(self.running(victim)["priority"], 0)
        self.finish(victim)
        self.assertEqual(self.job(victim)["state"], "SUCCEEDED")

    def test_overflow_multi_gpu_restarts_only_when_the_whole_request_fits(self):
        self.pool(6)
        self.launch(self.submit(gpu_count=4), range(4))
        victim = self.launch(self.submit(gpu_count=2), [4, 5])
        peer = self.submit(owner=PEER)
        self.c._schedule()
        self.finish(victim, -15)
        self.c._schedule()
        self.running(peer)
        self.c._schedule()
        self.assertEqual(self.job(victim)["state"], "PENDING")
        self.assertEqual(len(self.store.list_attempts(job_id=victim["id"])), 1)
        self.finish(peer)
        self.c._schedule()
        self.assertEqual(self.job(victim)["state"], "STARTING")
        self.assertCountEqual(self.attempt(victim)["gpu_indices"], [4, 5])

    def test_cancel_after_requeue_prevents_another_start(self):
        victim = self.full()
        peer = self.submit(owner=PEER)
        self.c._schedule()
        self.finish(victim, -15)
        self.c._schedule()
        self.c.handle_api("cancel", {"job_id": victim["id"]})
        self.finish(self.running(peer))
        self.c._schedule()
        self.assertEqual(self.job(victim)["state"], "CANCELED")
        self.assertEqual(len(self.store.list_attempts(job_id=victim["id"])), 1)

    def test_terminal_ends_without_replay(self):
        victim = self.full(console_kind="interactive")
        self.assertEqual(victim["restart_policy"], "never")
        self.submit(owner=PEER)
        self.c._schedule()
        self.finish(victim, -15)
        self.assertEqual(self.job(victim)["state"], "CANCELED")
        self.assertEqual(len(self.store.list_attempts(job_id=victim["id"])), 1)

    def test_live_promotion_keeps_start_order_and_skips_loan(self):
        initial = [self.launch(self.submit(), [i]) for i in range(4)]
        a, b = self.submit(priority=4), self.submit(priority=1)
        self.launch(b, [4])
        self.launch(a, [5])
        self.finish(initial[0])
        self.c._schedule()
        self.assertEqual([self.job(job)["priority"] for job in [a, b]], [0, 1])
        waiter = self.submit(owner=PEER, gpu_count=8)
        self.store.set_setting("borrowed-for:" + a["id"], {"attempt": self.attempt(a)["id"], "head": waiter["id"]})
        self.finish(initial[1])
        self.c._schedule()
        self.assertEqual(self.job(a)["priority"], 0)
        self.c.handle_api("cancel", {"job_id": waiter["id"]})
        self.c._schedule()
        self.assertEqual(self.job(a)["priority"], 4)

    def shared(self, **kwargs):
        return self.submit(placement="pinned", requested_gpu_uuids=["GPU-4"], share_gpu=True, vram_mb=1000, **kwargs)

    def shared_pair(self):
        self.pool(5)
        self.launch(self.submit(gpu_count=4), range(4))
        return [self.launch(self.shared(), [4]) for _ in range(2)]

    def test_shared_group_atomicity_and_concurrent_waiters(self):
        pair = self.shared_pair()
        with ThreadPoolExecutor(max_workers=3) as executor:
            pending = list(executor.map(lambda _: self.submit(owner=PEER), range(3)))
        waiter = min(pending, key=lambda job: job["sequence"])
        group = cap_sharing.candidates(self.c, waiter)
        self.assertEqual([v.gpu_count for v in group], [1])
        original = self.store.enqueue_action
        def fail_second(**kwargs):
            if kwargs["job_id"] == group[0].shared_group[-1].job_id:
                raise RuntimeError("rollback")
            return original(**kwargs)
        with patch.object(self.store, "enqueue_action", side_effect=fail_second):
            with self.assertRaisesRegex(RuntimeError, "rollback"):
                self.c._schedule()
        self.assertEqual([self.job(j)["state"] for j in pair], ["RUNNING"] * 2)
        self.assertFalse([a for a in self.store.list_actions() if a["action_type"] == "TERM_UNIT"])
        self.c._schedule()
        self.c._schedule()
        self.assertEqual([self.job(j)["state"] for j in pair], ["PREEMPTING"] * 2)
        self.assertEqual(len([a for a in self.store.list_actions() if a["action_type"] == "TERM_UNIT"]), 2)
        self.assertEqual(self.c._promised_preemption_gpu_uuids(waiter), {"GPU-4"})
        self.assertTrue(all(self.c._preemption_is_still_needed(self.attempt(j)) for j in pair))
        self.finish(pair[0], -15)
        self.assertEqual(self.c._shared_devices_for_job(self.job(pair[0])), [])
        self.assertTrue(self.c._preemption_is_still_needed(self.attempt(pair[1])))
        self.finish(pair[1], -15)
        self.c._idle_counts["GPU-4"] = 0
        self.c._schedule_shared()
        self.assertEqual(self.job(pair[0])["state"], "PENDING")
        self.assertEqual(self.c._promised_preemption_gpu_uuids(waiter), {"GPU-4"})
        # A separate lease acquired during the idle-confirmation gap invalidates
        # the old return, even before the next device sample.
        newcomer = self.launch(self.submit(owner="portal:new"), [4])
        self.assertEqual(self.c._promised_preemption_gpu_uuids(waiter), set())
        self.c._schedule()
        self.assertEqual(self.job(newcomer)["state"], "RUNNING")

    def test_shared_mixed_and_external_occupancy(self):
        pair = self.shared_pair()
        peer = self.submit(owner=PEER)
        stale = cap_sharing.candidates(self.c, peer)
        self.c._external = {"GPU-4": {9}}
        self.assertFalse(cap_sharing.candidates(self.c, peer))
        self.c._external = {}
        protected = self.launch(self.shared(owner=PEER), [4])
        self.assertFalse(cap_sharing.candidates(self.c, peer))
        self.c._plan_preemption(peer, stale)
        self.c._schedule()
        self.assertEqual([self.job(j)["state"] for j in pair + [protected]], ["RUNNING"] * 3)

    def legacy(self, index, terminal=False, env=None):
        raw = self.raw(env={"GPUQ_CONSOLE_OCI": "1"} if env is None else env)
        raw.pop("console_kind")
        key = raw["submit_key"]
        (self.root / "node").mkdir(exist_ok=True)
        (self.root / "node" / "node-config.json").write_text(json.dumps({"root": str(self.root)}))
        (self.root / "jobs").mkdir(exist_ok=True)
        (self.root / "jobs" / (key + ".json")).write_text(json.dumps(
            {"id": key, "userId": "member", "interactive": terminal}))
        job = self.store.submit_job(F.validate_submission(raw, 8, managed_gpu_uuids=self.config.managed_gpu_uuids))
        aid = "A" + F.uuid.uuid4().hex
        control, log = self.c._create_attempt_paths(job["id"], aid)
        gpu = f"GPU-{index}"
        self.store.create_attempt(job["id"], attempt_id=aid, state=AttemptState.RUNNING, gpu_uuids=[gpu],
            gpu_indices=[index], unit_name="gpuq-" + aid.lower(), unit_token="attempt:" + aid, boot_id="test-boot",
            invocation_id="a" * 32, control_dir=str(control), log_path=str(log))
        self.store.acquire_leases(job["id"], aid, {gpu: index})
        self.store.update_job(job["id"], state=JobState.RUNNING)
        return self.job(job)

    def test_installed_executor_recognizes_legacy_training_and_terminal_records(self):
        for index in range(4):
            self.legacy(index)
        profile = {"STARGATE_CORE_PROFILE": "7IM"}
        batch, terminal, session, early = [self.legacy(i, env={} if i == 7 else profile) for i in range(4, 8)]
        folder = self.root / "profiles" / "7IM"
        folder.mkdir(parents=True)
        (self.root / "node" / "node-config.json").rename(folder / "node-config.json")
        (self.root / "terminals").mkdir()
        for job in [batch, early]:
            key = job["submit_key"]
            # An absent interactive flag is the executor's ordinary batch format.
            (self.root / "jobs" / (key + ".json")).write_text(json.dumps({"id": key, "userId": "member"}))
        for job, suffix in [(terminal, ".json"), (session, ".session.json")]:
            key = job["submit_key"]
            (self.root / "jobs" / (key + ".json")).unlink()
            (self.root / "terminals" / (key + suffix)).write_text("{}")
        self.c._schedule()
        jobs = [batch, terminal, session, early]
        self.assertEqual([self.store.get_setting(cap.KEY + j["id"])["kind"] for j in jobs],
                         ["batch", "interactive", "interactive", "batch"])
        self.assertEqual([self.job(j)["restart_policy"] for j in jobs],
                         ["on-preempt", "never", "never", "on-preempt"])
        self.assertFalse(self.store.list_actions())

    def test_migration_never_replays_missing_corrupt_or_unmatched_records(self):
        for index in range(4):
            self.legacy(index)
        jobs = [self.legacy(i) for i in range(4, 8)]
        for j, value in zip(jobs, [None, "{", {"userId": "peer"}, {"interactive": "unknown"}]):
            key = j["submit_key"]
            path = self.root / "jobs" / (key + ".json")
            if value is None:
                path.unlink()
            else:
                path.write_text(value if isinstance(value, str) else json.dumps(
                    {"id": key, "userId": "member", **value}))
        self.c._schedule()
        for job in jobs:
            self.assertIsNone(self.store.get_setting(cap.KEY + job["id"])["kind"])
            self.assertEqual(self.job(job)["restart_policy"], "never")
            self.assertTrue(self.job(job)["server_cap"]["limited"])
        self.assertFalse(self.store.list_actions())

    def test_upgrade_replay(self):
        for count in (6, 5, 3):
            with self.subTest(count=count):
                self.store = F.Store(self.root / f"upgrade-{count}.db").initialize()
                self.addCleanup(self.store.close)
                self.c.store = self.store
                old = [self.legacy(i, terminal=i == 5) for i in range(count)]
                before = self.store.list_leases(), self.store.list_attempts()
                self.store.close()
                self.store.open()
                self.coordinator = F.Coordinator(self.config, self.store, F.Mock(), F.Mock(), boot_id="test-boot")
                self.snapshot()
                for _ in range(2):
                    self.c._schedule()
                    self.assertEqual((self.store.list_leases(), self.store.list_attempts()), before)
                    self.assertFalse(self.store.list_actions())
                    self.assertEqual([self.job(j)["state"] for j in old], ["RUNNING"] * count)
                    self.assertEqual([self.job(j)["priority"] for j in old],
                                     [2] * min(count, 4) + [0] * max(0, count - 4))
                self.assertEqual([self.store.get_setting(cap.KEY + j["id"])["kind"] for j in old],
                                 ["interactive" if i == 5 else "batch" for i in range(count)])
                extra = self.submit()
                self.c._schedule()
                self.assertEqual(self.job(extra)["priority"], 0 if count >= 4 else 2)
                if count > 4:
                    self.assertEqual(self.job(old[4])["restart_policy"], "on-preempt")
                    if count == 6:
                        self.assertEqual(self.job(old[5])["restart_policy"], "never")
                    self.finish(old[0])
                    self.c._schedule()
                    self.assertEqual(self.job(old[4])["priority"], 2)

    def test_migration_skips_live_loan_and_inflight_signal(self):
        old = [self.legacy(i) for i in range(6)]
        waiter = self.submit(owner=PEER, gpu_count=8)
        self.store.set_setting("borrowed-for:" + old[4]["id"], {
            "attempt": self.attempt(old[4])["id"], "head": waiter["id"]})
        self.store.update_attempt(self.attempt(old[5])["id"], state=AttemptState.TERM_REQUESTED)
        self.c._schedule()
        self.assertEqual([self.job(job)["priority"] for job in old], [2] * 6)
        self.assertTrue(all("server_cap" not in self.job(job) for job in old[4:]))
        self.assertFalse(self.store.list_actions())
        self.c.handle_api("cancel", {"job_id": waiter["id"]})
        self.store.update_attempt(self.attempt(old[5])["id"], state=AttemptState.RUNNING)
        self.c._schedule()
        self.assertEqual([self.job(job)["priority"] for job in old[4:]], [0, 0])


    def test_status_and_legacy_kind_survive_restart_and_resubmit(self):
        self.launch(self.submit(gpu_count=4), range(4))
        key = str(F.uuid.uuid4())
        victim = self.launch(self.submit(submit_key=key, priority=4), [4])
        self.store.close()
        self.store.open()
        retry = self.submit(submit_key=key, priority=4, console_kind="interactive")
        self.assertEqual(retry["id"], victim["id"])
        self.assertEqual(retry["restart_policy"], "on-preempt")
        status = self.c.handle_api("status", {})
        show = self.c.handle_api("show", {"job_id": victim["id"]})
        row = next(row for row in status["jobs"] if row["id"] == victim["id"])
        self.assertEqual(row["server_cap"], show["job"]["server_cap"])
        self.assertEqual(row["server_cap"], dict(limit=4, used=4, requested_priority=4, limited=True, idle=False))
        with self.assertRaises(F.ApiError):
            self.c.handle_api("set_priority_rank", {"job_id": victim["id"], "priority": 4})

    def test_dependency_and_priority_do_not_reserve_slots(self):
        waiting = self.submit(priority=4, gpu_count=4)
        self.c._dependency_waiting = {waiting["id"]}
        other = self.submit(gpu_count=4)
        third = self.submit()
        self.c.handle_api("set_priority", {"job_id": waiting["id"], "priority_class": "normal"})
        self.c.handle_api("set_priority_rank", {"job_id": waiting["id"], "priority": 4})
        self.c._schedule()
        self.assertEqual(self.job(waiting)["priority"], 4)
        self.assertEqual(self.job(other)["priority"], 2)
        self.assertEqual(self.job(third)["priority"], 0)
        self.c._dependency_waiting.clear()
        self.assertEqual(self.c._ready_pending_jobs()[0]["priority"], 0)
        self.assertEqual(self.job(waiting)["priority"], 4)
        self.finish(self.running(other))
        self.finish(self.running(third))
        self.c._schedule()
        self.assertEqual(self.job(waiting)["priority"], 4)
        self.assertEqual(self.job(waiting)["state"], "STARTING")

    def test_same_physical_card_and_mission_144_release(self):
        from gpuq import gpu_release
        initial = self.launch(self.submit(gpu_count=3), range(3))
        first, second = self.launch(self.shared(), [4]), self.launch(self.shared(), [4])
        excess = self.launch(self.submit(), [5])
        self.assertEqual([j["priority"] for j in [first, second, excess]], [2, 2, 0])
        self.assertEqual(excess["server_cap"]["used"], 4)
        # Mission 144 atomically returns leases without ending the CPU process.
        attempt = self.attempt(initial)
        with self.store.transaction() as tx:
            tx.release_leases(attempt_id=attempt["id"], reason=gpu_release.EVENT)
            tx.set_setting(gpu_release.IDLE_RELEASE + attempt["id"], {
                "released_at": 42, "gpu_indices": attempt["gpu_indices"], "gpu_uuids": attempt["gpu_uuids"]})
        self.c._schedule()
        self.assertEqual(self.job(initial)["state"], "RUNNING")
        self.assertEqual(self.job(excess)["priority"], 2)

    def test_inflight_preemption_is_not_promoted_and_withdraws_on_free_card(self):
        victim = self.full()
        self.submit(owner=PEER)
        self.c._schedule()
        action = next(a for a in self.store.claim_actions("fixture", limit=10) if a["action_type"] == "TERM_UNIT")
        initial = next(j for j in self.store.list_jobs() if j["gpu_count"] == 4)
        self.finish(initial)
        cap.refresh(self.c)
        self.assertEqual(self.job(victim)["priority"], 0)
        result = self.c._execute_signal(action, kill=False)
        self.assertEqual(result, {"withdrawn": True})
        self.store.complete_action(action["id"], claim_token=action["claim_token"], result=result)
        self.c._schedule()
        self.assertEqual(self.job(victim)["priority"], 2)
        self.assertEqual(self.job(victim)["state"], "RUNNING")

    def test_exact_shared_budget_and_no_automatic_self_reclamation(self):
        victim = self.full()
        self.assertFalse(self.c._shared_devices_for_job(self.shared(owner=PEER)))
        requester = self.submit(priority=4, gpu_count=5)
        self.c._schedule()
        self.assertEqual(self.job(requester)["state"], "PENDING")
        self.assertEqual(self.job(victim)["state"], "RUNNING")

    def test_normal_job_stays_normal_after_larger_job_starts(self):
        small = self.launch(self.submit(gpu_count=2), [0, 1])
        large = self.launch(self.submit(gpu_count=5), range(2, 7))
        self.c._schedule()
        self.assertEqual([self.job(j)["priority"] for j in (small, large)], [2, 2])
        pending = self.submit()
        self.c._schedule()
        self.assertEqual(self.job(pending)["priority"], 0)

    def test_fleet_cannot_jump_an_ordinary_waiter(self):
        self.c._set_health("ok")
        self.launch(self.submit(gpu_count=4), range(4))
        peer = self.submit(owner=PEER, priority=1)
        args = {"submission": self.raw(priority=4)}
        self.assertEqual(self.c.handle_api("fleet_offer", args)["kind"], "busy")
        self.c.handle_api("cancel", {"job_id": peer["id"]})
        admitted = self.c.handle_api("fleet_admit", {**args, "token": str(F.uuid.uuid4())})
        self.assertTrue(admitted["accepted"])
        actual = self.store.get_job(admitted["job_id"])
        self.assertEqual(actual["state"], "STARTING")
        self.assertEqual(actual["priority"], 0)

    def test_upgrade_first_scan_quiet_even_with_waiter_then_only_one_reclaimed(self):
        old = [self.legacy(i) for i in range(8)]
        waiter = self.submit(owner=PEER)
        self.c._schedule()
        self.assertEqual([self.job(j)["priority"] for j in old], [2] * 4 + [0] * 4)
        self.assertEqual(self.store.list_actions(), [])
        self.c._schedule()
        self.assertEqual(len(self.store.list_actions()), 1)
        action = self.store.list_actions()[0]
        self.assertEqual(action["action_type"], "TERM_UNIT")
        self.assertIn(action["job_id"], [j["id"] for j in old[4:]])
        self.assertEqual(self.store.get_attempt(action["attempt_id"])["preempt_requested_by_job_id"], waiter["id"])

    def test_complete_policy_restoration_and_requeue(self):
        initial = self.launch(self.submit(gpu_count=3), [0, 1, 2])
        request = self.submit(gpu_count=3, min_gpu_count=1, elastic_gpu_count=True,
                              auto_scale_up=True, target_global_batch_size=6, per_device_micro_batch_size=1,
                              yield_policy="save", preempt_idle_only=False, preempt_opt_in_only=True,
                              restart_policy="on-preempt", priority=4, dispatch_mode="preempt-save",
                              checkpoint_capability="epoch-v1")
        extra = self.launch(request, [3])
        self.assertEqual(extra["yield_policy"], "now")
        self.assertFalse(extra["auto_scale_up"])
        self.assertEqual(extra["dispatch_mode"], "queue")
        self.finish(initial)
        self.c._schedule()
        restored = self.job(extra)
        self.assertEqual({k: restored[k] for k in cap.FIELDS}, {k: request[k] for k in cap.FIELDS})

    def scaling(self):
        job = self.launch(self.submit(gpu_count=4, min_gpu_count=2, elastic_gpu_count=True,
                           auto_scale_up=True, target_global_batch_size=8, per_device_micro_batch_size=1,
                           yield_policy="save", checkpoint_capability="epoch-v1", priority=3,
                           restart_policy="on-preempt"), [0, 1])
        attempt = self.attempt(job)
        plan = self.c._plan_scale_up(job, attempt, list(self.c._snapshot[2:4]))
        checkpoint = str(self.root / "checkpoint")
        self.store.update_attempt(attempt["id"], state=AttemptState.DRAINING,
                                  exit_code=0, checkpoint_path=checkpoint)
        self.c._finalize_scale_attempt(self.attempt(job), self.job(job), plan, {"checkpoint_path": checkpoint})
        self.assertEqual(self.job(job)["state"], "PENDING")
        self.assertEqual(self.store.list_leases(job_id=job["id"]), [])
        return job

    def test_normal_scale_fallback_keeps_maximum_across_scheduler_restart(self):
        elastic = self.scaling()
        newcomer = self.submit(priority=4)
        self.c._schedule_scale_up_restarts()
        self.assertIsNotNone(self.c._pending_scale_fallback_plan(self.job(elastic)))
        self.store.close()
        self.store.open()
        self.c._schedule()
        self.assertEqual(len(self.attempt(elastic)["gpu_uuids"]), 2)
        self.assertTrue(self.attempt(elastic)["launch_resume_checkpoint_path"])
        self.assertEqual(self.job(elastic)["priority"], 3)
        self.assertTrue(self.job(elastic)["auto_scale_up"])
        self.assertEqual(self.job(newcomer)["priority"], 0)
        self.assertEqual(self.job(newcomer)["server_cap"]["used"], 4)

    def test_scale_restart_neither_loses_nor_double_counts_normal_usage(self):
        elastic = self.scaling()
        self.assertEqual(cap._usage(self.c)[OWNER].total, 4)
        self.assertEqual(self.c._ready_pending_jobs()[0]["priority"], 3)
        self.c._schedule_scale_up_restarts()
        self.assertEqual(len(self.attempt(elastic)["gpu_uuids"]), 4)
        self.assertTrue(self.job(elastic)["auto_scale_up"])
        self.assertEqual(self.job(elastic)["priority"], 3)
        self.assertEqual(cap._usage(self.c)[OWNER].total, 4)

    def test_requeued_after_forced_preemption_starts_at_original_rank(self):
        victim = self.full(priority=4, yield_policy="save", checkpoint_capability="epoch-v1")
        waiter = self.submit(owner=PEER)
        self.c._schedule()
        self.finish(victim, -15)
        self.assertEqual(self.job(victim)["state"], "PENDING")
        self.assertIsNone(self.store.get_setting(cap.KEY + victim["id"]))
        initial = next(j for j in self.store.list_jobs() if j["gpu_count"] == 4)
        self.finish(initial)
        self.c._schedule()
        self.assertEqual(self.job(waiter)["state"], "STARTING")
        current = self.job(victim)
        self.assertEqual((current["state"], current["priority"], current["yield_policy"],
                          current["restart_policy"]), ("STARTING", 4, "save", "never"))
        self.assertFalse(current["server_cap"]["limited"])
        self.assertIsNone(self.attempt(victim)["launch_resume_checkpoint_path"])

    def test_rollback_requeue_with_old_effective_columns_recovers_requested(self):
        victim = self.full(priority=4, yield_policy="save", checkpoint_capability="epoch-v1")
        self.submit(owner=PEER)
        self.c._schedule()
        # A scheduler without server_cap can transition back to PENDING while
        # leaving both the old effective columns and the extension record.
        with patch.object(cap, "requeue"):
            self.finish(victim, -15)
        self.store.close()
        self.store.open()
        initial = next(j for j in self.store.list_jobs() if j["gpu_count"] == 4)
        self.finish(initial)
        self.c._schedule()
        current = self.job(victim)
        self.assertEqual((current["priority"], current["yield_policy"], current["restart_policy"]),
                         (4, "save", "never"))
        self.assertFalse(current["server_cap"]["limited"])

    def test_pending_rank_change_keeps_original_yield_after_rollback(self):
        victim = self.full(priority=4, yield_policy="save", checkpoint_capability="epoch-v1")
        self.submit(owner=PEER)
        self.c._schedule()
        with patch.object(cap, "requeue"):
            self.finish(victim, -15)
        self.c.handle_api("set_priority_rank", {"job_id": victim["id"], "priority": 3})
        current = self.job(victim)
        self.assertEqual((current["priority"], current["yield_policy"], current["restart_policy"]),
                         (3, "save", "never"))
        self.assertIsNone(self.store.get_setting(cap.KEY + victim["id"]))

    def test_planned_share_can_retry_after_exclusive_host_migrates(self):
        old = [self.legacy(i) for i in range(5)]
        host = self.attempt(old[4])
        self.c._statuses[host["id"]] = F.SimpleNamespace(control_group="/holder", main_pid=1, is_cleanup_ready=False)
        shared = self.shared(owner=PEER)
        planned = self.c._plan_start(shared, [self.c._snapshot[4]])
        self.c._schedule()
        self.assertTrue(self.job(old[4])["server_cap"]["limited"])
        self.assertEqual(self.attempt(shared)["state"], "PLANNED")
        self.assertEqual(self.c._shared_devices_for_job(self.job(shared), exclude_attempt_id=planned["id"]),
                         [self.c._snapshot[4]])
        self.assertFalse(self.c._shared_devices_for_job(self.shared(owner=PEER)))
        self.assertFalse(cap_sharing.candidates(self.c, self.submit(owner="portal:third")))
        self.c._quarantines = {"GPU-4": "fault"}
        self.assertFalse(self.c._shared_devices_for_job(self.job(shared), exclude_attempt_id=planned["id"]))

    def node_adapter(self):
        import shutil
        folder = self.root / "adapter"
        folder.mkdir()
        for name in ("node-executor.py", "runtime-profile.py", "scheduling-policy.py", "project-store.py", "local-data.py"):
            shutil.copy(Path(__file__).parents[1] / "node" / name, folder / name)
        (folder / "node-config.json").write_text(json.dumps({"root": str(self.root), "cards": 8}))
        loader = importlib.util.spec_from_file_location("test_executor", folder / "node-executor.py")
        node = importlib.util.module_from_spec(loader)
        loader.loader.exec_module(node)
        return node

    def test_corrupt_job_file_does_not_hide_actual_restart_policy(self):
        node = self.node_adapter()
        old = [self.legacy(i) for i in range(5)]
        key = old[4]["submit_key"]
        (self.root / "jobs").chmod(0o700)
        (self.root / "jobs" / (key + ".json")).write_text("{")
        self.c._schedule()
        args = {"job": {"id": key, "userId": "member", "project": "demo", "cards": 1, "argv": ["train"]}}
        node.native = lambda job: old[4]["id"] if job["id"] == key else None
        node.gpu = F.Mock(return_value=self.c.handle_api("show", {"job_id": old[4]["id"]}))
        status = node.job_operation("watch", args)
        self.assertTrue(status["serverCap"]["limited"])
        self.assertEqual(status["schedulerPolicy"]["restart_policy"], "never")
        self.assertEqual(status["assignedIndices"], [4])
        node.gpu.assert_called_once_with("show", old[4]["id"])
        with self.assertRaises(ValueError):
            node.job_operation("sync", args)

    def test_node_adapter_and_cli_preserve_optional_fields(self):
        node = self.node_adapter()
        self.assertNotIn("serverCap", node.scheduling_status({}, {"state": "PENDING"}))
        actual = self.full()
        show = self.c.handle_api("show", {"job_id": actual["id"]})
        self.assertEqual(node.scheduling_status({}, show)["serverCap"],
                         dict(limit=4, used=4, requestedPriority=2, limited=True, idle=False))
        args = F.cli.build_parser().parse_args(["submit", "-g", "1", "--console-kind", "batch", "--", "true"])
        self.assertEqual(args.console_kind, "batch")


loader = importlib.util.spec_from_file_location("cap_slices", Path(__file__).with_name("gpuq-mig-slices.test.py"))
M = importlib.util.module_from_spec(loader)
loader.loader.exec_module(M)


class HalfCards(unittest.TestCase):
    setUp = M.Slices.setUp
    refresh = M.Slices.refresh
    snapshot = M.Slices.snapshot
    device = M.Slices.device
    raw = M.Slices.raw
    submit = M.Slices.submit
    running = M.Slices.running

    def test_two_mig_slices_share_one_parent_and_count_half_each(self):
        from gpuq import mig
        self.running((0, 1, 2), owner=OWNER)
        self.coordinator._schedule()
        for used in [3, 3.5]:
            job = self.submit(owner=OWNER, slice={"min_memory_mib": 0})
            mig.schedule(self.coordinator)
            active = self.store.get_job(job["id"])
            self.assertEqual(active["server_cap"]["used"], used)
            self.assertFalse(active["server_cap"]["limited"])
        self.assertEqual(cap._usage(self.coordinator)[OWNER].total, 4)


if __name__ == "__main__":
    unittest.main()
