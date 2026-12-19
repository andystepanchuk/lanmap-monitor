import pytest


@pytest.fixture(autouse=True)
def isolated_sounds(tmp_path, monkeypatch):
    """Tests must never write sound files into the real sounds folder."""
    from lanmap import sounds

    monkeypatch.setattr(sounds, "SOUNDS_DIR", tmp_path / "sounds")
