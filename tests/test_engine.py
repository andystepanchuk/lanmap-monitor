import asyncio

import pytest

from lanmap import db
from lanmap.monitor import Engine, Hub
from lanmap.pinger import PingUnavailable
from lanmap.state import PingResult


@pytest.fixture()
def database(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "engine.db")
    db.init_db()
    return db


def add_device(ip="10.0.0.1", enabled=1):
    with db.connect() as conn:
        cur = conn.execute(
            "INSERT INTO devices (name, ip, type, lat, lng, enabled) VALUES ('d', ?, 'router', 1, 1, ?)",
            (ip, enabled),
        )
        return cur.lastrowid


class ScriptedPinger:
    def __init__(self, script):
        self.script = list(script)
        self.calls = 0

    async def check(self, ip, profile):
        self.calls += 1
        step = self.script.pop(0) if self.script else self.script_last
        if isinstance(step, Exception):
            raise step
        self.script_last = step
        return step


UP = PingResult(3, 3, 12.0)
DOWN = PingResult(3, 0, None)


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now


def make_engine(pinger, clock, hub=None):
    return Engine(pinger, hub or Hub(), jitter=0, clock=clock, wall=lambda: 1000 + clock.now)


async def step(engine, clock, seconds=10):
    tasks = engine.tick()
    await asyncio.gather(*tasks)
    clock.now += seconds
    return len(tasks)


def test_device_goes_down_and_recovers(database):
    async def scenario():
        device = add_device()
        clock = Clock()
        hub = Hub()
        queue = hub.subscribe()
        engine = make_engine(ScriptedPinger([DOWN, DOWN, DOWN, UP, UP]), clock, hub)

        states = []
        for _ in range(5):
            await step(engine, clock)
            states.append(engine.snapshot()["devices"][str(device)]["state"])
        assert states == ["unknown", "unknown", "down", "down", "up"]

        messages = []
        while not queue.empty():
            messages.append(queue.get_nowait())
        assert [m["status"]["state"] for m in messages if m["type"] == "status"] == states

        await asyncio.to_thread(engine._write, engine._take())
        with db.connect() as conn:
            events = [tuple(r) for r in conn.execute("SELECT old_state, new_state FROM state_events ORDER BY id")]
            checks = conn.execute("SELECT COUNT(*), SUM(ok) FROM check_results").fetchone()
        assert events == [("unknown", "down"), ("down", "up")]
        assert tuple(checks) == (5, 2)
        with db.connect() as conn:
            states = [r[0] for r in conn.execute("SELECT state FROM check_results ORDER BY id")]
        assert states == ["unknown", "unknown", "down", "down", "up"]  # the state is stored with each check

    asyncio.run(scenario())


def test_checks_run_at_the_profile_interval(database):
    async def scenario():
        add_device()
        clock = Clock()
        pinger = ScriptedPinger([UP])
        engine = make_engine(pinger, clock)
        started = 0
        for _ in range(4):
            started += await step(engine, clock, seconds=5)  # interval is 10 s
        assert started == 2

    asyncio.run(scenario())


def test_disabled_device_is_paused_and_not_pinged(database):
    async def scenario():
        device = add_device(enabled=0)
        clock = Clock()
        pinger = ScriptedPinger([UP])
        engine = make_engine(pinger, clock)
        await step(engine, clock)
        assert pinger.calls == 0
        assert engine.snapshot()["devices"][str(device)]["state"] == "paused"

        with db.connect() as conn:
            conn.execute("UPDATE devices SET enabled = 1")
        await step(engine, clock)
        assert pinger.calls == 1
        assert engine.snapshot()["devices"][str(device)]["state"] == "up"

    asyncio.run(scenario())


def test_missing_ping_permission_is_reported_not_counted(database):
    async def scenario():
        device = add_device()
        clock = Clock()
        engine = make_engine(ScriptedPinger([PingUnavailable("no permission"), UP]), clock)
        await step(engine, clock)
        snap = engine.snapshot()
        assert snap["engine"] == {"ok": False, "error": "no permission"}
        assert snap["devices"][str(device)]["state"] == "unknown"
        await step(engine, clock)
        assert engine.snapshot()["engine"]["ok"] is True

    asyncio.run(scenario())


def test_deleted_device_is_forgotten_and_its_results_skipped(database):
    async def scenario():
        device = add_device()
        clock = Clock()
        engine = make_engine(ScriptedPinger([UP]), clock)
        await step(engine, clock)
        with db.connect() as conn:
            conn.execute("DELETE FROM devices WHERE id = ?", (device,))
        await asyncio.to_thread(engine._write, engine._take())  # must not fail
        await step(engine, clock)
        assert engine.snapshot()["devices"] == {}
        with db.connect() as conn:
            assert conn.execute("SELECT COUNT(*) FROM check_results").fetchone()[0] == 0

    asyncio.run(scenario())


def test_changed_ip_resets_the_state(database):
    async def scenario():
        device = add_device()
        clock = Clock()
        engine = make_engine(ScriptedPinger([UP]), clock)
        await step(engine, clock)
        assert engine.snapshot()["devices"][str(device)]["state"] == "up"
        with db.connect() as conn:
            conn.execute("UPDATE devices SET ip = '10.0.0.9'")
        engine.tick()  # sees the new address
        assert engine.runtimes[device].tracker.state in ("unknown", "up")
        assert engine.runtimes[device].ip == "10.0.0.9"

    asyncio.run(scenario())


def test_old_raw_results_are_purged_but_events_stay(database):
    device = add_device()
    engine = Engine(ScriptedPinger([UP]), Hub(), raw_days=7, wall=lambda: 100 * 86400)
    day = 86400
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO check_results (device_id, ts, sent, received, rtt_ms, ok) VALUES (?, ?, 3, 3, 10, 1)",
            [(device, 100 * day - 8 * day), (device, 100 * day - 1 * day)],
        )
        conn.execute(
            "INSERT INTO state_events (device_id, ts, old_state, new_state) VALUES (?, ?, 'up', 'down')",
            (device, 100 * day - 30 * day),
        )
    engine._purge()
    with db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM check_results").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM state_events").fetchone()[0] == 1


def test_device_uses_its_own_preset(database):
    async def scenario():
        slow = None
        with db.connect() as conn:
            slow = conn.execute(
                "INSERT INTO survey_profiles (name, interval_s) VALUES ('Slow', 30)"
            ).lastrowid
        own = add_device("10.0.0.1")
        default = add_device("10.0.0.2")
        with db.connect() as conn:
            conn.execute("UPDATE devices SET profile_id = ? WHERE id = ?", (slow, own))
        clock = Clock()
        counts = {"10.0.0.1": 0, "10.0.0.2": 0}

        class Counting:
            async def check(self, ip, profile):
                counts[ip] += 1
                return UP

        engine = make_engine(Counting(), clock)
        for _ in range(7):  # 70 s
            await step(engine, clock)
        assert counts == {"10.0.0.1": 3, "10.0.0.2": 7}  # 30 s interval vs the default 10 s

    asyncio.run(scenario())


def test_changing_the_kind_of_check_restarts_the_state(database):
    async def scenario():
        device = add_device()
        clock = Clock()
        engine = make_engine(ScriptedPinger([UP]), clock)
        await step(engine, clock)
        assert engine.snapshot()["devices"][str(device)]["state"] == "up"
        with db.connect() as conn:
            conn.execute("UPDATE survey_profiles SET method = 'tcp', tcp_port = 80 WHERE is_default = 1")
        engine.tick()
        assert engine.snapshot()["devices"][str(device)]["state"] == "unknown"

    asyncio.run(scenario())
