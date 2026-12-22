import pytest
from fastapi.testclient import TestClient

PASSWORDS = {"admin": "admin-password-1", "viewer": "viewer-password-1"}


@pytest.fixture(autouse=True)
def isolated_sounds(tmp_path, monkeypatch):
    """Tests must never write sound files into the real sounds folder."""
    from lanmap import sounds

    monkeypatch.setattr(sounds, "SOUNDS_DIR", tmp_path / "sounds")


@pytest.fixture()
def app_client(tmp_path, monkeypatch):
    """The running app with an empty database. Nobody is signed in."""
    from lanmap import db

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setenv("LANMAP_MONITOR", "0")
    from lanmap.main import app

    with TestClient(app) as c:
        yield c


def sign_in(app, username):
    from lanmap import auth, db

    with db.connect() as conn:
        auth.set_password(conn, username, PASSWORDS[username])
    c = TestClient(app)  # a separate browser; the app is already running
    response = c.post("/api/auth/login", json={"username": username, "password": PASSWORDS[username]})
    assert response.status_code == 200, response.text
    return c


@pytest.fixture()
def client(app_client):
    """A browser signed in as admin."""
    return sign_in(app_client.app, "admin")


@pytest.fixture()
def viewer_client(app_client):
    """A browser signed in as viewer."""
    return sign_in(app_client.app, "viewer")
