import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def client(tmp_path, monkeypatch):
    from lanmap import db

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setenv("LANMAP_MONITOR", "0")
    from lanmap.main import app

    with TestClient(app) as c:
        yield c


DEVICE = {"name": "Core router", "ip": "10.110.110.1", "type": "router", "lat": 50.45, "lng": 30.52}


def test_device_types_seeded(client):
    keys = [t["key"] for t in client.get("/api/device-types").json()]
    assert keys == ["router", "switch", "access_point", "server", "pc", "camera", "printer", "generic"]


def test_create_read_update_delete(client):
    created = client.post("/api/devices", json=DEVICE)
    assert created.status_code == 201
    device = created.json()
    assert device["enabled"] is True

    moved = client.patch(f"/api/devices/{device['id']}", json={"lat": 50.5, "lng": 30.6})
    assert moved.json()["lat"] == 50.5 and moved.json()["name"] == "Core router"

    renamed = client.patch(f"/api/devices/{device['id']}", json={"name": "  Edge  ", "type": "switch"})
    assert renamed.json()["name"] == "Edge" and renamed.json()["type"] == "switch"

    assert len(client.get("/api/devices").json()) == 1
    assert client.delete(f"/api/devices/{device['id']}").status_code == 204
    assert client.get(f"/api/devices/{device['id']}").status_code == 404


@pytest.mark.parametrize(
    "change",
    [
        {"ip": "300.1.1.1"},
        {"ip": "router.local"},
        {"name": "   "},
        {"type": "toaster"},
        {"lat": 120},
        {"lng": -200},
    ],
)
def test_invalid_device_rejected(client, change):
    assert client.post("/api/devices", json={**DEVICE, **change}).status_code == 422


def test_settings_roundtrip(client):
    assert client.get("/api/settings").json() == {}
    saved = client.put("/api/settings", json={"map_layer": "osm", "panel_folded": "1"}).json()
    assert saved == {"map_layer": "osm", "panel_folded": "1"}
    assert client.put("/api/settings", json={"bogus": "x"}).status_code == 422


def test_status_and_websocket_snapshot(client):
    status = client.get("/api/status").json()
    assert status == {"engine": {"ok": True, "error": None}, "devices": {}}
    with client.websocket_connect("/ws") as ws:
        message = ws.receive_json()
    assert message["type"] == "snapshot" and message["devices"] == {}


def make_devices(client, n=3):
    ids = []
    for i in range(n):
        body = {**DEVICE, "name": f"Device {i}", "ip": f"10.0.0.{i + 1}"}
        ids.append(client.post("/api/devices", json=body).json()["id"])
    return ids


def test_link_lifecycle(client):
    a, b, c = make_devices(client)
    created = client.post("/api/links", json={"device_a": b, "device_b": a, "label": " fiber 1G "})
    assert created.status_code == 201
    link = created.json()
    assert (link["device_a"], link["device_b"]) == (a, b)  # stored in a fixed order
    assert link["label"] == "fiber 1G" and link["style"] == "solid" and link["width"] == 5

    updated = client.patch(f"/api/links/{link['id']}", json={"style": "dashed", "label": "", "width": 9}).json()
    assert updated["style"] == "dashed" and updated["label"] == "" and updated["width"] == 9

    assert len(client.get("/api/links").json()) == 1
    assert client.delete(f"/api/links/{link['id']}").status_code == 204
    assert client.get("/api/links").json() == []
    assert client.delete(f"/api/links/{link['id']}").status_code == 404


def test_link_rules(client):
    a, b, _ = make_devices(client)
    assert client.post("/api/links", json={"device_a": a, "device_b": a}).status_code == 422
    assert client.post("/api/links", json={"device_a": a, "device_b": 999}).status_code == 422
    assert client.post("/api/links", json={"device_a": a, "device_b": b, "style": "wavy"}).status_code == 422
    for bad_width in (0, 13):
        assert client.post("/api/links", json={"device_a": a, "device_b": b, "width": bad_width}).status_code == 422
    assert client.post("/api/links", json={"device_a": a, "device_b": b, "width": 2}).status_code == 201
    assert client.post("/api/links", json={"device_a": b, "device_b": a}).status_code == 409


def test_deleting_a_device_removes_its_links(client):
    a, b, c = make_devices(client)
    client.post("/api/links", json={"device_a": a, "device_b": b})
    client.post("/api/links", json={"device_a": b, "device_b": c})
    client.delete(f"/api/devices/{a}")
    remaining = client.get("/api/links").json()
    assert [(l["device_a"], l["device_b"]) for l in remaining] == [(b, c)]


def test_old_database_gets_the_width_column(tmp_path, monkeypatch):
    import sqlite3

    from lanmap import db

    path = tmp_path / "old.db"
    old = sqlite3.connect(path)
    old.executescript(
        """
        CREATE TABLE links (
            id INTEGER PRIMARY KEY AUTOINCREMENT, device_a INTEGER NOT NULL, device_b INTEGER NOT NULL,
            label TEXT NOT NULL DEFAULT '', style TEXT NOT NULL DEFAULT 'solid',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        INSERT INTO links (device_a, device_b) VALUES (1, 2);
        """
    )
    old.commit()
    old.close()
    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db()
    db.init_db()  # running it twice is fine
    with db.connect() as conn:
        assert conn.execute("SELECT width FROM links").fetchone()["width"] == 5


# --- ping presets ---------------------------------------------------------------

def preset(**changes):
    return {"name": "Mine", **changes}


def test_starter_presets_exist_once(client):
    from lanmap import db

    profiles = client.get("/api/profiles").json()
    assert [p["name"] for p in profiles] == ["Default", "Fast", "Slow link", "TCP service", "Unstable Wi-Fi"]
    assert profiles[0]["is_default"] and sum(p["is_default"] for p in profiles) == 1
    assert [p for p in profiles if p["name"] == "TCP service"][0]["method"] == "tcp"

    client.delete(f"/api/profiles/{profiles[1]['id']}")  # delete "Fast"
    db.init_db()  # a restart must not bring it back
    assert "Fast" not in [p["name"] for p in client.get("/api/profiles").json()]


def test_every_starter_preset_passes_the_rules(client):
    from lanmap.main import ProfileIn

    for p in client.get("/api/profiles").json():
        ProfileIn(**{k: p[k] for k in ProfileIn.model_fields})


def test_preset_lifecycle(client):
    created = client.post("/api/profiles", json=preset(interval_s=20, pings_per_check=4))
    assert created.status_code == 201
    pid = created.json()["id"]
    assert created.json()["is_default"] is False and created.json()["device_count"] == 0

    updated = client.put(f"/api/profiles/{pid}", json=preset(name="Mine 2", interval_s=30, fail_threshold=5)).json()
    assert updated["name"] == "Mine 2" and updated["fail_threshold"] == 5

    assert client.post("/api/profiles", json=preset(name="mine 2")).status_code == 409  # names are unique
    assert client.put(f"/api/profiles/{pid}", json=preset(name="Default")).status_code == 409

    made = client.post(f"/api/profiles/{pid}/default").json()
    assert made["is_default"] is True
    listing = client.get("/api/profiles").json()
    assert [p["name"] for p in listing if p["is_default"]] == ["Mine 2"]
    assert client.delete(f"/api/profiles/{pid}").status_code == 409  # not while it is the default

    old_default = [p for p in listing if p["name"] == "Default"][0]["id"]
    client.post(f"/api/profiles/{old_default}/default")
    assert client.delete(f"/api/profiles/{pid}").status_code == 204
    assert client.delete(f"/api/profiles/{pid}").status_code == 404


@pytest.mark.parametrize(
    "change, text",
    [
        ({"method": "tcp"}, "TCP port"),
        ({"pings_per_check": 3, "min_replies_for_ok": 4}, "Replies needed"),
        ({"pings_per_check": 5, "window_pings": 4}, "loss window"),
        ({"degraded_loss_1": 40, "degraded_loss_2": 30}, "loss limits"),
        ({"interval_s": 2, "timeout_ms": 1000}, "interval is 2 s"),
        ({"interval_s": 0}, "interval_s"),
        ({"timeout_ms": 10}, "timeout_ms"),
        ({"name": "  "}, "Enter a name"),
    ],
)
def test_preset_rules(client, change, text):
    response = client.post("/api/profiles", json=preset(**change))
    assert response.status_code == 422
    assert text in response.text


def test_icmp_preset_forgets_a_port_and_tcp_keeps_it(client):
    icmp = client.post("/api/profiles", json=preset(name="A", tcp_port=22)).json()
    tcp = client.post("/api/profiles", json=preset(name="B", method="tcp", tcp_port=22)).json()
    assert icmp["tcp_port"] is None and tcp["tcp_port"] == 22


def test_device_preset_choice(client):
    fast = [p for p in client.get("/api/profiles").json() if p["name"] == "Fast"][0]
    device = client.post("/api/devices", json={**DEVICE, "profile_id": fast["id"]}).json()
    assert device["profile_id"] == fast["id"]
    assert client.post("/api/devices", json={**DEVICE, "profile_id": 999}).status_code == 422

    listing = {p["name"]: p["device_count"] for p in client.get("/api/profiles").json()}
    assert listing["Fast"] == 1 and listing["Default"] == 0

    back = client.patch(f"/api/devices/{device['id']}", json={"profile_id": None}).json()
    assert back["profile_id"] is None  # follows the default again
    assert {p["name"]: p["device_count"] for p in client.get("/api/profiles").json()}["Default"] == 1

    other = client.patch(f"/api/devices/{device['id']}", json={"name": "Renamed"}).json()
    assert other["profile_id"] is None  # not sending it leaves it alone
    client.patch(f"/api/devices/{device['id']}", json={"profile_id": fast["id"]})
    assert client.patch(f"/api/devices/{device['id']}", json={"name": "Again"}).json()["profile_id"] == fast["id"]


def test_deleting_a_preset_moves_its_devices_to_the_default(client):
    mine = client.post("/api/profiles", json=preset()).json()
    device = client.post("/api/devices", json={**DEVICE, "profile_id": mine["id"]}).json()
    assert client.delete(f"/api/profiles/{mine['id']}").status_code == 204
    assert client.get(f"/api/devices/{device['id']}").json()["profile_id"] is None


# --- history -----------------------------------------------------------------------

def test_device_history(client):
    import time

    from lanmap import db

    device = client.post("/api/devices", json=DEVICE).json()["id"]
    now = time.time()
    rows = [  # (age in s, sent, received, rtt, ok, state)
        (18300, 3, 3, 20.0, 1, "up"),
        (18250, 3, 3, 40.0, 1, "up"),
        (7000, 3, 0, None, 0, "down"),
        (6950, 3, 1, 50.0, 1, "degraded3"),
        (200, 3, 3, 15.0, 1, None),  # a row from before the state was stored
        (100, 3, 3, 10.0, 1, "up"),
        (108000, 3, 3, 5.0, 1, "up"),  # 30 hours ago: outside the window
    ]
    events = [(7000, "up", "down"), (6900, "down", "up"), (108000, "up", "down")]
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO check_results (device_id, ts, sent, received, rtt_ms, ok, state) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [(device, now - age, *rest) for age, *rest in rows],
        )
        conn.executemany(
            "INSERT INTO state_events (device_id, ts, old_state, new_state) VALUES (?, ?, ?, ?)",
            [(device, now - age, old, new) for age, old, new in events],
        )

    data = client.get(f"/api/devices/{device}/history").json()
    assert data["hours"] == 24 and data["bucket_s"] == 600
    slots = {round((b["t"] - data["start"]) / 600): b for b in data["buckets"]}
    assert sorted(slots) == [113, 132, 143]
    assert slots[113]["rtt"] == 30.0 and slots[113]["state"] == "up" and slots[113]["loss"] == 0.0
    assert slots[132]["state"] == "down" and slots[132]["rtt"] == 50.0 and slots[132]["loss"] == 83.3
    assert slots[143]["state"] == "up" and slots[143]["checks"] == 2

    summary = data["summary"]
    assert summary["checks"] == 6 and summary["avg_rtt"] == 27.0 and summary["max_rtt"] == 50.0
    assert summary["loss"] == 27.8 and summary["ok_pct"] == 83.3

    assert [(e["old_state"], e["new_state"]) for e in data["events"]] == [("down", "up"), ("up", "down")]  # newest first

    week = client.get(f"/api/devices/{device}/history?hours=168").json()
    assert week["summary"]["checks"] == 7 and week["bucket_s"] == 4200


def test_history_of_a_new_device_is_empty_and_input_is_checked(client):
    device = client.post("/api/devices", json=DEVICE).json()["id"]
    data = client.get(f"/api/devices/{device}/history").json()
    assert data["buckets"] == [] and data["summary"]["checks"] == 0 and data["summary"]["avg_rtt"] is None
    assert client.get("/api/devices/999/history").status_code == 404
    assert client.get(f"/api/devices/{device}/history?hours=0").status_code == 422
    assert client.get(f"/api/devices/{device}/history?hours=200").status_code == 422


def test_old_database_gets_the_state_column(tmp_path, monkeypatch):
    import sqlite3

    from lanmap import db

    path = tmp_path / "old2.db"
    old = sqlite3.connect(path)
    old.executescript(
        """
        CREATE TABLE check_results (id INTEGER PRIMARY KEY, device_id INTEGER NOT NULL, ts REAL NOT NULL,
            sent INTEGER NOT NULL, received INTEGER NOT NULL, rtt_ms REAL, ok INTEGER NOT NULL);
        INSERT INTO check_results (device_id, ts, sent, received, rtt_ms, ok) VALUES (1, 1.0, 3, 3, 9.5, 1);
        """
    )
    old.commit()
    old.close()
    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db()
    with db.connect() as conn:
        assert conn.execute("SELECT state FROM check_results").fetchone()["state"] is None
