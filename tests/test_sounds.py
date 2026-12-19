import wave

import pytest
from fastapi.testclient import TestClient

from lanmap import db, sounds


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    monkeypatch.setenv("LANMAP_MONITOR", "0")
    from lanmap.main import app

    with TestClient(app) as c:
        yield c


def test_default_sounds_are_valid_short_wav_files():
    sounds.ensure_default_sounds()
    lengths = {}
    for state in sounds.STATES:
        path = sounds.SOUNDS_DIR / f"{state}.wav"
        with wave.open(str(path)) as w:
            assert w.getnchannels() == 1 and w.getsampwidth() == 2 and w.getframerate() == sounds.RATE
            lengths[state] = w.getnframes() / w.getframerate()
    assert all(0.15 < seconds < 2.0 for seconds in lengths.values())
    assert len({round(seconds, 2) for seconds in lengths.values()}) == 5  # they sound different


def test_defaults_never_replace_your_own_files():
    sounds.SOUNDS_DIR.mkdir()
    (sounds.SOUNDS_DIR / "down.mp3").write_bytes(b"my own alarm")
    sounds.ensure_default_sounds()
    assert not (sounds.SOUNDS_DIR / "down.wav").exists()
    assert (sounds.SOUNDS_DIR / "up.wav").exists()
    assert (sounds.SOUNDS_DIR / "down.mp3").read_bytes() == b"my own alarm"


def test_list_prefers_your_files_and_ignores_case(client):
    (sounds.SOUNDS_DIR / "UP.MP3").write_bytes(b"x")
    (sounds.SOUNDS_DIR / "notes.txt").write_text("not a sound")
    data = client.get("/api/sounds").json()
    assert data["folder"] == str(sounds.SOUNDS_DIR)
    assert list(data["files"]) == ["down", "degraded3", "degraded2", "degraded1", "up"]
    assert data["files"]["up"]["file"] == "UP.MP3"  # mp3 beats the generated wav
    assert data["files"]["down"]["file"] == "down.wav"
    assert data["files"]["down"]["url"].startswith("/sounds/down.wav?v=")


def test_a_state_without_a_file_is_null(client):
    for path in sounds.SOUNDS_DIR.iterdir():
        if path.stem == "degraded1":
            path.unlink()
    assert client.get("/api/sounds").json()["files"]["degraded1"] is None


def test_sound_files_are_served_and_nothing_else(client):
    ok = client.get("/sounds/down.wav")
    assert ok.status_code == 200 and ok.headers["content-type"] == "audio/wav" and ok.content[:4] == b"RIFF"
    (sounds.SOUNDS_DIR / "secret.txt").write_text("no")
    for name in ("secret.txt", "down.txt", "evil.wav", "..%2Ftest.db", "up.mp3"):
        assert client.get(f"/sounds/{name}").status_code == 404


def test_sound_settings_are_saved(client):
    saved = client.put(
        "/api/settings", json={"sound_enabled": "1", "sound_volume": "40", "sound_states": '["down","up"]'}
    ).json()
    assert saved["sound_volume"] == "40" and saved["sound_states"] == '["down","up"]'
