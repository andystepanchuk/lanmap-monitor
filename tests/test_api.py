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
