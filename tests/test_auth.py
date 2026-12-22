import io
import re

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from lanmap import auth, db
from lanmap.__main__ import set_password_command

ADMIN = {"username": "admin", "password": "admin-password-1"}
DEVICE = {"name": "Core router", "ip": "10.110.110.1", "type": "router", "lat": 50.45, "lng": 30.52}


def test_every_route_needs_a_login(app_client):
    """The rule is "closed unless listed": a route added later is protected without anyone remembering."""
    from lanmap.main import PUBLIC, app

    tested = 0
    for route in app.routes:
        if not isinstance(route, APIRoute):
            continue
        path = re.sub(r"\{[^}]+\}", "1", route.path)
        for method in route.methods - {"HEAD", "OPTIONS"}:
            if (method, route.path) in PUBLIC:
                continue
            body = {} if method in ("POST", "PUT", "PATCH") else None
            response = app_client.request(method, path, json=body)
            assert response.status_code == 401, (method, route.path, response.status_code)
            tested += 1
    assert tested >= 20


def test_only_the_page_and_its_files_are_public(app_client):
    assert app_client.get("/").status_code == 200
    assert app_client.get("/static/app.js").status_code == 200
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert app_client.get(path).status_code == 404


def test_without_users_nobody_can_sign_in_and_the_page_says_so(app_client):
    me = app_client.get("/api/auth/me").json()
    assert me == {"authenticated": False, "username": None, "role": None, "setup_needed": True}
    assert app_client.post("/api/auth/login", json=ADMIN).status_code == 401


def test_login_logout_and_the_cookie(client):
    me = client.get("/api/auth/me").json()
    assert me["authenticated"] and me["username"] == "admin" and me["role"] == "admin" and not me["setup_needed"]
    assert client.get("/api/devices").status_code == 200

    assert client.post("/api/auth/logout").status_code == 204
    assert client.get("/api/auth/me").json()["authenticated"] is False
    assert client.get("/api/devices").status_code == 401


def test_cookie_is_not_readable_by_scripts_and_the_token_is_not_stored(app_client):
    with db.connect() as conn:
        auth.set_password(conn, "admin", ADMIN["password"])
    response = app_client.post("/api/auth/login", json=ADMIN)
    cookie = response.headers["set-cookie"]
    assert "HttpOnly" in cookie and "SameSite=lax" in cookie and "Max-Age=" in cookie
    token = app_client.cookies.get(auth.COOKIE)
    with db.connect() as conn:
        stored = [r["token_hash"] for r in conn.execute("SELECT token_hash FROM sessions")]
        hashed = conn.execute("SELECT password_hash FROM users").fetchone()["password_hash"]
    assert token not in stored and len(stored) == 1  # only a hash of the token is kept
    assert hashed.startswith("scrypt$") and ADMIN["password"] not in hashed


def test_user_name_is_not_case_sensitive_and_wrong_input_is_refused(app_client):
    with db.connect() as conn:
        auth.set_password(conn, "admin", ADMIN["password"])
    assert app_client.post("/api/auth/login", json={"username": " Admin ", "password": ADMIN["password"]}).status_code == 200
    other = TestClient(app_client.app)
    assert other.post("/api/auth/login", json={"username": "admin", "password": "wrong"}).status_code == 401
    assert other.post("/api/auth/login", json={"username": "root", "password": ADMIN["password"]}).status_code == 401
    assert other.post("/api/auth/login", json={"username": "admin"}).status_code == 422


def test_five_wrong_passwords_block_the_sixth_try(app_client):
    with db.connect() as conn:
        auth.set_password(conn, "admin", ADMIN["password"])
    for _ in range(5):
        assert app_client.post("/api/auth/login", json={**ADMIN, "password": "wrong"}).status_code == 401
    blocked = app_client.post("/api/auth/login", json=ADMIN)  # even the right password
    assert blocked.status_code == 429 and "Retry-After" in blocked.headers and "minute" in blocked.json()["detail"]
    assert app_client.post("/api/auth/login", json={"username": "viewer", "password": "x"}).status_code == 401  # another user is not blocked


def test_throttle_forgets_after_the_window():
    throttle = auth.LoginThrottle()
    key = ("1.2.3.4", "admin")
    for i in range(5):
        throttle.fail(key, now=1000 + i)
    assert throttle.blocked_for(key, now=1010) > 0
    assert throttle.blocked_for(key, now=1000 + auth.FAILURE_WINDOW + 10) == 0
    throttle.fail(key, now=5000)
    throttle.clear(key)
    assert throttle.blocked_for(key, now=5001) == 0


def test_a_session_ends_when_it_expires(client):
    with db.connect() as conn:
        conn.execute("UPDATE sessions SET expires_at = 1")
    assert client.get("/api/devices").status_code == 401


def test_viewer_can_look_but_not_change(client, viewer_client):
    device = client.post("/api/devices", json=DEVICE).json()["id"]
    other = client.post("/api/devices", json={**DEVICE, "name": "Switch", "ip": "10.110.110.2"}).json()["id"]
    link = client.post("/api/links", json={"device_a": device, "device_b": other}).json()["id"]
    profile = client.get("/api/profiles").json()[0]["id"]

    for path in ("/api/devices", f"/api/devices/{device}", f"/api/devices/{device}/history", "/api/links",
                 "/api/profiles", "/api/device-types", "/api/status", "/api/sounds", "/api/settings", "/sounds/down.wav"):
        assert viewer_client.get(path).status_code == 200, path

    attempts = [
        ("POST", "/api/devices", DEVICE),
        ("PATCH", f"/api/devices/{device}", {"name": "x"}),
        ("DELETE", f"/api/devices/{device}", None),
        ("POST", "/api/links", {"device_a": device, "device_b": other}),
        ("PATCH", f"/api/links/{link}", {"label": "x"}),
        ("DELETE", f"/api/links/{link}", None),
        ("POST", "/api/profiles", {"name": "x"}),
        ("PUT", f"/api/profiles/{profile}", {"name": "x"}),
        ("POST", f"/api/profiles/{profile}/default", None),
        ("DELETE", f"/api/profiles/{profile}", None),
        ("PUT", "/api/users/viewer/password", {"new_password": "another-password"}),
    ]
    for method, path, body in attempts:
        response = viewer_client.request(method, path, json=body)
        assert response.status_code == 403, (method, path, response.status_code)
    assert len(client.get("/api/devices").json()) == 2  # nothing changed
    assert len(client.get("/api/links").json()) == 1


def test_preferences_belong_to_each_user(client, viewer_client):
    with db.connect() as conn:  # a value saved before there were users: everybody starts with it
        conn.execute("INSERT INTO settings (key, value) VALUES ('map_layer', 'osm')")
    assert client.get("/api/settings").json() == {"map_layer": "osm"}
    assert viewer_client.get("/api/settings").json() == {"map_layer": "osm"}

    assert viewer_client.put("/api/settings", json={"map_layer": "esri", "sound_volume": "30"}).status_code == 200
    assert viewer_client.get("/api/settings").json() == {"map_layer": "esri", "sound_volume": "30"}
    assert client.get("/api/settings").json() == {"map_layer": "osm"}  # the admin's view is untouched
    assert viewer_client.put("/api/settings", json={"bogus": "x"}).status_code == 422


def test_change_own_password(client, app_client):
    other_browser = TestClient(app_client.app)
    other_browser.post("/api/auth/login", json=ADMIN)

    wrong = client.post("/api/auth/password", json={"current_password": "nope", "new_password": "a-new-password"})
    assert wrong.status_code == 400
    short = client.post("/api/auth/password", json={"current_password": ADMIN["password"], "new_password": "short"})
    assert short.status_code == 422

    ok = client.post("/api/auth/password", json={"current_password": ADMIN["password"], "new_password": "a-new-password"})
    assert ok.status_code == 204
    assert client.get("/api/devices").status_code == 200  # this browser stays signed in
    assert other_browser.get("/api/devices").status_code == 401  # the others are signed out
    fresh = TestClient(app_client.app)
    assert fresh.post("/api/auth/login", json=ADMIN).status_code == 401
    assert fresh.post("/api/auth/login", json={**ADMIN, "password": "a-new-password"}).status_code == 200


def test_admin_sets_the_viewer_password(client, viewer_client, app_client):
    assert client.put("/api/users/viewer/password", json={"new_password": "short"}).status_code == 422
    assert client.put("/api/users/viewer/password", json={"new_password": "brand-new-viewer"}).status_code == 204
    assert viewer_client.get("/api/devices").status_code == 401  # signed out
    fresh = TestClient(app_client.app)
    assert fresh.post("/api/auth/login", json={"username": "viewer", "password": "brand-new-viewer"}).status_code == 200


def test_requests_from_other_sites_are_refused(client):
    foreign = {"Origin": "https://evil.example"}
    assert client.post("/api/devices", json=DEVICE, headers=foreign).status_code == 403
    assert client.post("/api/auth/logout", headers=foreign).status_code == 403
    assert client.get("/api/devices", headers=foreign).status_code == 200  # reading does not change anything
    same = {"Origin": "http://testserver"}
    assert client.post("/api/devices", json=DEVICE, headers=same).status_code == 201


def test_live_updates_need_a_login(app_client, client):
    anonymous = TestClient(app_client.app)
    with pytest.raises(WebSocketDisconnect) as refused:
        with anonymous.websocket_connect("/ws"):
            pass
    assert refused.value.code == 1008
    with client.websocket_connect("/ws") as ws:
        assert ws.receive_json()["type"] == "snapshot"
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws", headers={"Origin": "https://evil.example"}):
            pass


def test_users_from_the_environment_never_replace_existing_ones(app_client, monkeypatch):
    monkeypatch.setenv("LANMAP_ADMIN_PASSWORD", "from-the-environment")
    monkeypatch.setenv("LANMAP_VIEWER_PASSWORD", "short")  # too short: ignored
    with db.connect() as conn:
        assert auth.bootstrap_from_env(conn) == ["admin"]
        assert auth.verify_login(conn, "admin", "from-the-environment")
        assert not auth.user_exists(conn, "viewer")
        auth.set_password(conn, "admin", "changed-later-1")
        assert auth.bootstrap_from_env(conn) == []
        assert auth.verify_login(conn, "admin", "changed-later-1")


def test_set_password_command(app_client):
    answers = iter(["first-password-1", "first-password-1"])
    assert set_password_command("admin", prompt=lambda _: next(answers)) == 0
    with db.connect() as conn:
        assert auth.verify_login(conn, "admin", "first-password-1")

    mismatch = iter(["one-password-11", "two-password-22"])
    assert set_password_command("admin", prompt=lambda _: next(mismatch)) == 1
    assert set_password_command("viewer", from_stdin=True, stdin=io.StringIO("viewer-password-9\n")) == 0
    assert set_password_command("viewer", from_stdin=True, stdin=io.StringIO("short\n")) == 1
    with db.connect() as conn:
        assert auth.verify_login(conn, "admin", "first-password-1")  # the mismatch changed nothing
        assert auth.verify_login(conn, "viewer", "viewer-password-9")


def test_password_hashes():
    stored = auth.hash_password("correct horse battery")
    assert auth.verify_password("correct horse battery", stored)
    assert not auth.verify_password("correct horse batterx", stored)
    assert not auth.verify_password("x", "not a hash") and not auth.verify_password("x", "md5$1$2$3$4$5")
    assert auth.hash_password("same") != auth.hash_password("same")  # every hash has its own salt
