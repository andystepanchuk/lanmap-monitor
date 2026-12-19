"""Sound alerts: finds the sound files in the sounds folder and makes simple default ones.

The browser plays the sounds. There is one file per state, named after the state:
down, degraded3, degraded2, degraded1 and up, with the extension mp3, ogg, m4a, aac or wav.
"""
from __future__ import annotations

import math
import os
import struct
import wave
from pathlib import Path
from typing import Optional

SOUNDS_DIR = Path(os.environ.get("LANMAP_SOUNDS", Path(__file__).resolve().parent.parent / "sounds"))
STATES = ("down", "degraded3", "degraded2", "degraded1", "up")
EXTENSIONS = (".mp3", ".ogg", ".m4a", ".aac", ".wav")  # the first one found wins; defaults are wav
MEDIA_TYPES = {
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
}
RATE = 22050


def _files() -> dict[str, Path]:
    if not SOUNDS_DIR.is_dir():
        return {}
    return {p.name.lower(): p for p in SOUNDS_DIR.iterdir() if p.is_file()}


def find(state: str) -> Optional[Path]:
    """The sound file of a state, or None."""
    files = _files()
    for ext in EXTENSIONS:
        if f"{state}{ext}" in files:
            return files[f"{state}{ext}"]
    return None


def find_by_name(filename: str) -> Optional[Path]:
    """The file with this name, but only if it is one of the sound files above."""
    name = filename.lower()
    stem, _, ext = name.rpartition(".")
    if stem in STATES and f".{ext}" in EXTENSIONS:
        return _files().get(name)
    return None


# --- default sounds: short tones that can be told apart ---------------------------------------

def _tone(freq: float, seconds: float, volume: float = 0.6, harmonics=((1, 1.0), (2, 0.25))) -> list[int]:
    count = int(RATE * seconds)
    weight = sum(a for _, a in harmonics)
    samples = []
    for i in range(count):
        t = i / RATE
        envelope = min(1.0, i / (RATE * 0.01)) * (1 - i / count) ** 1.5  # quick attack, soft decay
        wave_value = sum(a * math.sin(2 * math.pi * freq * h * t) for h, a in harmonics) / weight
        samples.append(int(32767 * volume * envelope * wave_value))
    return samples


def _silence(seconds: float) -> list[int]:
    return [0] * int(RATE * seconds)


def _build(state: str) -> list[int]:
    harsh = ((1, 1.0), (2, 0.5), (3, 0.33))
    if state == "up":  # rising chime
        return _tone(660, 0.12) + _tone(880, 0.3)
    if state == "degraded1":  # one soft beep
        return _tone(520, 0.2)
    if state == "degraded2":  # two beeps
        return _tone(580, 0.14) + _silence(0.08) + _tone(580, 0.14)
    if state == "degraded3":  # three higher beeps
        beep = _tone(760, 0.12, harmonics=harsh)
        return beep + _silence(0.06) + beep + _silence(0.06) + beep
    # down: a falling two-note alarm
    return _tone(480, 0.35, 0.7, harsh) + _silence(0.05) + _tone(340, 0.6, 0.7, harsh)


def _write_wav(path: Path, samples: list[int]) -> None:
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(struct.pack(f"<{len(samples)}h", *samples))


def ensure_default_sounds() -> None:
    """Make a default sound for every state that has no file yet. Existing files are never touched."""
    SOUNDS_DIR.mkdir(parents=True, exist_ok=True)
    for state in STATES:
        if find(state) is None:
            _write_wav(SOUNDS_DIR / f"{state}.wav", _build(state))
