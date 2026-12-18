"""Monitoring engine: schedules the checks, tracks states, stores results, pushes updates."""
from __future__ import annotations

import asyncio
import logging
import os
import random
import time
from dataclasses import dataclass, fields
from typing import Callable, Optional

from . import db
from .pinger import PingUnavailable
from .state import PingResult, Profile, StateTracker

log = logging.getLogger("lanmap.monitor")

PROFILE_COLUMNS = [f.name for f in fields(Profile)]


class Hub:
    """Fan-out of live messages to the connected browsers."""

    def __init__(self) -> None:
        self._clients: set[asyncio.Queue] = set()

    def subscribe(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue(maxsize=1000)
        self._clients.add(queue)
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        self._clients.discard(queue)

    def publish(self, message: dict) -> None:
        for queue in list(self._clients):
            try:
                queue.put_nowait(message)
            except asyncio.QueueFull:
                pass  # a stuck client; it will be dropped when its socket closes


@dataclass
class Target:
    id: int
    ip: str
    enabled: bool
    profile: Profile


class Runtime:
    """Live data of one device."""

    def __init__(self, ip: str, next_due: float, probe: tuple = ()) -> None:
        self.ip = ip
        self.probe = probe  # (method, tcp_port): a different kind of check starts from scratch
        self.next_due = next_due
        self.running = False
        self.paused = False
        self.tracker = StateTracker()
        self.checked_at: Optional[float] = None
        self.since: Optional[float] = None

    def reset(self) -> None:
        self.tracker = StateTracker()
        self.checked_at = None
        self.since = None

    def status(self) -> dict:
        t = self.tracker
        return {
            "state": "paused" if self.paused else t.state,
            "loss": None if t.loss is None else round(t.loss, 1),
            "rtt": None if t.rtt is None else round(t.rtt, 1),
            "checked_at": self.checked_at,
            "since": self.since,
        }


class Engine:
    def __init__(
        self,
        pinger,
        hub: Hub,
        *,
        concurrency: int = 50,
        jitter: float = 5.0,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
        raw_days: Optional[float] = None,
        event_days: float = 365,
    ) -> None:
        self.pinger = pinger
        self.hub = hub
        self.jitter = jitter
        self.clock = clock
        self.wall = wall
        self.raw_days = raw_days if raw_days is not None else float(os.environ.get("LANMAP_RAW_DAYS", "7"))
        self.event_days = event_days
        self.runtimes: dict[int, Runtime] = {}
        self.error: Optional[str] = None
        self._sem = asyncio.Semaphore(concurrency)
        self._results: list[tuple] = []
        self._events: list[tuple] = []
        self._checks: set[asyncio.Task] = set()
        self._background: list[asyncio.Task] = []

    # -- lifecycle --

    async def start(self) -> None:
        self._background = [
            asyncio.create_task(self._scheduler()),
            asyncio.create_task(self._flusher()),
            asyncio.create_task(self._janitor()),
        ]

    async def stop(self) -> None:
        tasks = self._background + list(self._checks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._background = []
        await asyncio.to_thread(self._write, self._take())

    # -- public --

    def snapshot(self) -> dict:
        return {
            "engine": {"ok": self.error is None, "error": self.error},
            "devices": {str(i): rt.status() for i, rt in self.runtimes.items()},
        }

    def tick(self) -> list[asyncio.Task]:
        """Start every check that is due. Returns the started tasks."""
        now = self.clock()
        started = []
        seen = set()
        for t in self._load_targets():
            seen.add(t.id)
            probe = (t.profile.method, t.profile.tcp_port)
            rt = self.runtimes.get(t.id)
            if rt is None:
                delay = random.uniform(0, min(t.profile.interval_s, self.jitter)) if self.jitter else 0
                rt = self.runtimes[t.id] = Runtime(t.ip, now + delay, probe)
            if rt.ip != t.ip or rt.probe != probe:  # new address or kind of check: start from scratch
                rt.ip = t.ip
                rt.probe = probe
                rt.reset()
                rt.next_due = now
                self._publish(t.id, rt)
            if not t.enabled:
                if not rt.paused:
                    rt.paused = True
                    rt.reset()
                    rt.since = self.wall()
                    self._publish(t.id, rt)
                continue
            if rt.paused:
                rt.paused = False
                rt.reset()
                rt.next_due = now
                self._publish(t.id, rt)
            if rt.running or now < rt.next_due:
                continue
            rt.running = True
            rt.next_due = max(rt.next_due + t.profile.interval_s, now)
            task = asyncio.create_task(self._run_check(t, rt))
            self._checks.add(task)
            task.add_done_callback(self._checks.discard)
            started.append(task)
        for gone in set(self.runtimes) - seen:
            del self.runtimes[gone]
        return started

    # -- internals --

    def _load_targets(self) -> list[Target]:
        columns = ", ".join(f"p.{name}" for name in PROFILE_COLUMNS)
        with db.connect() as conn:
            rows = conn.execute(
                f"SELECT d.id, d.ip, d.enabled, {columns} FROM devices d "
                "JOIN survey_profiles p ON p.id = COALESCE(d.profile_id, "
                "(SELECT id FROM survey_profiles WHERE is_default = 1 LIMIT 1))"
            ).fetchall()
        return [
            Target(r["id"], r["ip"], bool(r["enabled"]), Profile(**{n: r[n] for n in PROFILE_COLUMNS}))
            for r in rows
        ]

    async def _run_check(self, t: Target, rt: Runtime) -> None:
        try:
            try:
                async with self._sem:
                    result = await self.pinger.check(t.ip, t.profile)
            except PingUnavailable as exc:
                self._set_error(str(exc))
                return
            except asyncio.CancelledError:
                raise
            except Exception:
                log.debug("check of %s failed", t.ip, exc_info=True)
                result = PingResult(t.profile.pings_per_check, 0, None)
            self._set_error(None)
            self._apply(t, rt, result)
        finally:
            rt.running = False

    def _apply(self, t: Target, rt: Runtime, result: PingResult) -> None:
        now = self.wall()
        old = rt.tracker.state
        new = rt.tracker.update(result, t.profile)
        rt.checked_at = now
        if new != old:
            rt.since = now
            if not (old == "unknown" and new == "up"):
                self._events.append((t.id, now, old, new))
        ok = int(result.received >= t.profile.min_replies_for_ok)
        self._results.append((t.id, now, result.sent, result.received, result.rtt_ms, ok, new))
        self._publish(t.id, rt)

    def _publish(self, device_id: int, rt: Runtime) -> None:
        self.hub.publish({"type": "status", "id": device_id, "status": rt.status()})

    def _set_error(self, message: Optional[str]) -> None:
        if message != self.error:
            self.error = message
            self.hub.publish({"type": "engine", "ok": message is None, "error": message})
            if message:
                log.error("pinging is not available: %s", message)

    def _take(self) -> tuple[list, list]:
        results, events = self._results, self._events
        self._results, self._events = [], []
        return results, events

    def _write(self, batch: tuple[list, list]) -> None:
        results, events = batch
        if not results and not events:
            return
        try:
            with db.connect() as conn:
                # "WHERE EXISTS" skips rows of devices that were deleted meanwhile.
                conn.executemany(
                    "INSERT INTO check_results (device_id, ts, sent, received, rtt_ms, ok, state) "
                    "SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?)",
                    [(*r, r[0]) for r in results],
                )
                conn.executemany(
                    "INSERT INTO state_events (device_id, ts, old_state, new_state) "
                    "SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?)",
                    [(*e, e[0]) for e in events],
                )
        except Exception:
            log.exception("could not save monitoring results")

    def _purge(self) -> None:
        now = self.wall()
        with db.connect() as conn:
            conn.execute("DELETE FROM check_results WHERE ts < ?", (now - self.raw_days * 86400,))
            conn.execute("DELETE FROM state_events WHERE ts < ?", (now - self.event_days * 86400,))

    async def _scheduler(self) -> None:
        while True:
            try:
                self.tick()
            except Exception:
                log.exception("scheduler error")
            await asyncio.sleep(1)

    async def _flusher(self) -> None:
        while True:
            await asyncio.sleep(2)
            await asyncio.to_thread(self._write, self._take())

    async def _janitor(self) -> None:
        while True:
            try:
                await asyncio.to_thread(self._purge)
            except Exception:
                log.exception("cleanup of old data failed")
            await asyncio.sleep(3600)
