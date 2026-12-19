"""LAN Map Monitor: FastAPI application."""
from __future__ import annotations

import asyncio
import ipaddress
import logging
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Optional

from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator, model_validator

from . import db, sounds
from .monitor import Engine, Hub
from .pinger import GAP_S, DefaultPinger

STATIC_DIR = Path(__file__).parent / "static"
ALLOWED_SETTINGS = {
    "map_view", "map_layer", "panel_folded",
    "sound_enabled", "sound_volume", "sound_states",
}
log = logging.getLogger("lanmap")


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    try:
        sounds.ensure_default_sounds()
    except OSError:
        log.warning("could not create the default sounds in %s", sounds.SOUNDS_DIR, exc_info=True)
    app.state.hub = Hub()
    app.state.engine = Engine(DefaultPinger(), app.state.hub)
    monitoring = os.environ.get("LANMAP_MONITOR", "1") != "0"
    if monitoring:
        await app.state.engine.start()
    try:
        yield
    finally:
        if monitoring:
            await app.state.engine.stop()


app = FastAPI(title="LAN Map Monitor", lifespan=lifespan)


# --- models ---------------------------------------------------------------

def _clean_ip(value: Optional[str]) -> Optional[str]:
    if value is None:
        return value
    try:
        return str(ipaddress.ip_address(value.strip()))
    except ValueError:
        raise ValueError("Enter a valid IPv4 or IPv6 address")


def _clean_name(value: Optional[str]) -> Optional[str]:
    if value is None:
        return value
    value = value.strip()
    if not value:
        raise ValueError("Enter a name")
    return value


class DeviceCreate(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    ip: str
    type: str = "generic"
    profile_id: Optional[int] = None
    lat: float = Field(ge=-90, le=90)
    lng: float = Field(ge=-180, le=180)
    enabled: bool = True
    notes: str = Field(default="", max_length=500)

    @field_validator("name")
    @classmethod
    def check_name(cls, value):
        return _clean_name(value)

    @field_validator("ip")
    @classmethod
    def check_ip(cls, value):
        return _clean_ip(value)


class DevicePatch(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    ip: Optional[str] = None
    type: Optional[str] = None
    profile_id: Optional[int] = None  # null (when sent) means: follow the default preset
    lat: Optional[float] = Field(default=None, ge=-90, le=90)
    lng: Optional[float] = Field(default=None, ge=-180, le=180)
    enabled: Optional[bool] = None
    notes: Optional[str] = Field(default=None, max_length=500)

    @field_validator("name")
    @classmethod
    def check_name(cls, value):
        return _clean_name(value)

    @field_validator("ip")
    @classmethod
    def check_ip(cls, value):
        return _clean_ip(value)


class ProfileIn(BaseModel):
    """A ping preset. The values are checked together, so a preset can never contradict itself."""

    name: str = Field(min_length=1, max_length=40)
    method: Literal["icmp", "tcp"] = "icmp"
    tcp_port: Optional[int] = Field(default=None, ge=1, le=65535)
    interval_s: int = Field(default=10, ge=1, le=3600)
    timeout_ms: int = Field(default=1000, ge=50, le=10000)
    pings_per_check: int = Field(default=3, ge=1, le=10)
    min_replies_for_ok: int = Field(default=1, ge=1, le=10)
    fail_threshold: int = Field(default=3, ge=1, le=20)
    recover_threshold: int = Field(default=2, ge=1, le=20)
    window_pings: int = Field(default=30, ge=1, le=200)
    degraded_loss_1: int = Field(default=10, ge=1, le=99)
    degraded_loss_2: int = Field(default=30, ge=1, le=99)
    degraded_loss_3: int = Field(default=50, ge=1, le=99)
    slow_rtt_ms: Optional[int] = Field(default=None, ge=1, le=10000)

    @field_validator("name")
    @classmethod
    def check_name(cls, value):
        return _clean_name(value)

    @model_validator(mode="after")
    def check_rules(self):
        if self.method == "tcp" and not self.tcp_port:
            raise ValueError("Enter the TCP port to connect to")
        if self.min_replies_for_ok > self.pings_per_check:
            raise ValueError("Replies needed for an OK check cannot be more than the pings per check")
        if self.window_pings < self.pings_per_check:
            raise ValueError("The loss window must be at least as large as the pings per check")
        if not self.degraded_loss_1 < self.degraded_loss_2 < self.degraded_loss_3:
            raise ValueError("The loss limits must increase from level 1 to level 3")
        longest = self.pings_per_check * (self.timeout_ms / 1000 + GAP_S)
        if longest > self.interval_s:
            raise ValueError(
                f"A check can take up to {longest:.1f} s but the interval is {self.interval_s} s. "
                "Use fewer pings or a shorter timeout, or a longer interval."
            )
        if self.method == "icmp":
            self.tcp_port = None
        return self


class LinkCreate(BaseModel):
    device_a: int
    device_b: int
    label: str = Field(default="", max_length=80)
    style: Literal["solid", "dashed"] = "solid"
    width: int = Field(default=5, ge=1, le=12)

    @model_validator(mode="after")
    def different_devices(self):
        if self.device_a == self.device_b:
            raise ValueError("Choose two different devices")
        return self

    @field_validator("label")
    @classmethod
    def strip_label(cls, value):
        return value.strip()


class LinkPatch(BaseModel):
    label: Optional[str] = Field(default=None, max_length=80)
    style: Optional[Literal["solid", "dashed"]] = None
    width: Optional[int] = Field(default=None, ge=1, le=12)

    @field_validator("label")
    @classmethod
    def strip_label(cls, value):
        return value if value is None else value.strip()


# --- helpers --------------------------------------------------------------

def _device(row) -> dict:
    data = dict(row)
    data["enabled"] = bool(data["enabled"])
    return data


def _require_type(conn, key: str) -> None:
    found = conn.execute("SELECT 1 FROM device_types WHERE key = ?", (key,)).fetchone()
    if not found:
        raise HTTPException(422, f"Unknown device type: {key}")


def _require_profile(conn, profile_id) -> None:
    if profile_id is not None and conn.execute(
        "SELECT 1 FROM survey_profiles WHERE id = ?", (profile_id,)
    ).fetchone() is None:
        raise HTTPException(422, f"Ping preset {profile_id} does not exist")


def _get_or_404(conn, device_id: int):
    row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Device not found")
    return row


# --- API ------------------------------------------------------------------

@app.get("/api/device-types")
def list_device_types():
    with db.connect() as conn:
        rows = conn.execute("SELECT key, label FROM device_types").fetchall()
    order = [key for key, _ in db.DEVICE_TYPES]
    return sorted((dict(r) for r in rows), key=lambda r: order.index(r["key"]) if r["key"] in order else 99)


@app.get("/api/devices")
def list_devices():
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM devices ORDER BY id").fetchall()
    return [_device(r) for r in rows]


@app.post("/api/devices", status_code=201)
def create_device(body: DeviceCreate):
    with db.connect() as conn:
        _require_type(conn, body.type)
        _require_profile(conn, body.profile_id)
        cur = conn.execute(
            "INSERT INTO devices (name, ip, type, lat, lng, enabled, notes, profile_id) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (body.name, body.ip, body.type, body.lat, body.lng, int(body.enabled), body.notes, body.profile_id),
        )
        return _device(_get_or_404(conn, cur.lastrowid))


@app.get("/api/devices/{device_id}")
def get_device(device_id: int):
    with db.connect() as conn:
        return _device(_get_or_404(conn, device_id))


@app.patch("/api/devices/{device_id}")
def update_device(device_id: int, body: DevicePatch):
    changes = body.model_dump(exclude_unset=True)
    changes = {k: v for k, v in changes.items() if v is not None or k == "profile_id"}
    with db.connect() as conn:
        _get_or_404(conn, device_id)
        if "type" in changes:
            _require_type(conn, changes["type"])
        _require_profile(conn, changes.get("profile_id"))
        if "enabled" in changes:
            changes["enabled"] = int(changes["enabled"])
        if changes:
            assignments = ", ".join(f"{column} = ?" for column in changes)
            conn.execute(
                f"UPDATE devices SET {assignments} WHERE id = ?",
                (*changes.values(), device_id),
            )
        return _device(_get_or_404(conn, device_id))


HISTORY_BUCKETS = 144
SEVERITY_STATES = {1: "up", 2: "degraded1", 3: "degraded2", 4: "degraded3", 5: "down"}


@app.get("/api/devices/{device_id}/history")
def device_history(device_id: int, hours: int = Query(24, ge=1, le=168)):
    """Response times of the last `hours`, in 144 buckets (10 minutes each for 24 hours)."""
    end = time.time()
    start = end - hours * 3600
    bucket_s = hours * 3600 // HISTORY_BUCKETS
    with db.connect() as conn:
        _get_or_404(conn, device_id)
        rows = conn.execute(
            "SELECT CAST((ts - ?) / ? AS INTEGER) AS slot, AVG(rtt_ms) AS rtt, MAX(rtt_ms) AS rtt_max, "
            "SUM(sent) AS sent, SUM(received) AS received, COUNT(*) AS checks, "
            "MAX(CASE state WHEN 'down' THEN 5 WHEN 'degraded3' THEN 4 WHEN 'degraded2' THEN 3 "
            "WHEN 'degraded1' THEN 2 WHEN 'up' THEN 1 ELSE 0 END) AS severity "
            "FROM check_results WHERE device_id = ? AND ts >= ? GROUP BY slot ORDER BY slot",
            (start, bucket_s, device_id, start),
        ).fetchall()
        totals = conn.execute(
            "SELECT COUNT(*) AS checks, AVG(rtt_ms) AS avg_rtt, MAX(rtt_ms) AS max_rtt, "
            "SUM(sent) AS sent, SUM(received) AS received, SUM(ok) AS ok "
            "FROM check_results WHERE device_id = ? AND ts >= ?",
            (device_id, start),
        ).fetchone()
        events = conn.execute(
            "SELECT ts, old_state, new_state FROM state_events WHERE device_id = ? AND ts >= ? "
            "ORDER BY ts DESC LIMIT 10",
            (device_id, start),
        ).fetchall()

    def loss(sent, received):
        return round(100 * (1 - received / sent), 1) if sent else None

    def rounded(value):
        return None if value is None else round(value, 1)

    buckets = []
    for row in rows:
        slot = min(int(row["slot"]), HISTORY_BUCKETS - 1)
        buckets.append(
            {
                "t": start + slot * bucket_s,
                "rtt": rounded(row["rtt"]),
                "rtt_max": rounded(row["rtt_max"]),
                "loss": loss(row["sent"], row["received"]),
                "state": SEVERITY_STATES.get(row["severity"]),
                "checks": row["checks"],
            }
        )
    checks = totals["checks"]
    return {
        "hours": hours,
        "bucket_s": bucket_s,
        "start": start,
        "end": end,
        "buckets": buckets,
        "summary": {
            "checks": checks,
            "avg_rtt": rounded(totals["avg_rtt"]),
            "max_rtt": rounded(totals["max_rtt"]),
            "loss": loss(totals["sent"], totals["received"]),
            "ok_pct": round(100 * totals["ok"] / checks, 1) if checks else None,
        },
        "events": [dict(e) for e in events],
    }


@app.delete("/api/devices/{device_id}", status_code=204)
def delete_device(device_id: int):
    with db.connect() as conn:
        _get_or_404(conn, device_id)
        conn.execute("DELETE FROM devices WHERE id = ?", (device_id,))
    return Response(status_code=204)


# --- ping presets -----------------------------------------------------------

PROFILE_SELECT = (
    "SELECT p.*, (SELECT COUNT(*) FROM devices d WHERE d.profile_id = p.id "
    "OR (p.is_default = 1 AND d.profile_id IS NULL)) AS device_count FROM survey_profiles p"
)


def _profile(conn, profile_id: int) -> dict:
    row = conn.execute(f"{PROFILE_SELECT} WHERE p.id = ?", (profile_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Preset not found")
    data = dict(row)
    data["is_default"] = bool(data["is_default"])
    return data


def _check_profile_name(conn, name: str, own_id: Optional[int] = None) -> None:
    taken = conn.execute(
        "SELECT id FROM survey_profiles WHERE name = ? COLLATE NOCASE", (name,)
    ).fetchone()
    if taken and taken["id"] != own_id:
        raise HTTPException(409, "A preset with this name already exists.")


PROFILE_COLUMNS = [
    "name", "method", "tcp_port", "interval_s", "timeout_ms", "pings_per_check", "min_replies_for_ok",
    "fail_threshold", "recover_threshold", "window_pings", "degraded_loss_1", "degraded_loss_2",
    "degraded_loss_3", "slow_rtt_ms",
]


@app.get("/api/profiles")
def list_profiles():
    with db.connect() as conn:
        rows = conn.execute(f"{PROFILE_SELECT} ORDER BY p.is_default DESC, p.name COLLATE NOCASE").fetchall()
    return [{**dict(r), "is_default": bool(r["is_default"])} for r in rows]


@app.post("/api/profiles", status_code=201)
def create_profile(body: ProfileIn):
    with db.connect() as conn:
        _check_profile_name(conn, body.name)
        cur = conn.execute(
            f"INSERT INTO survey_profiles ({', '.join(PROFILE_COLUMNS)}) VALUES ({', '.join('?' * len(PROFILE_COLUMNS))})",
            [getattr(body, c) for c in PROFILE_COLUMNS],
        )
        return _profile(conn, cur.lastrowid)


@app.put("/api/profiles/{profile_id}")
def update_profile(profile_id: int, body: ProfileIn):
    with db.connect() as conn:
        _profile(conn, profile_id)
        _check_profile_name(conn, body.name, profile_id)
        assignments = ", ".join(f"{c} = ?" for c in PROFILE_COLUMNS)
        conn.execute(
            f"UPDATE survey_profiles SET {assignments} WHERE id = ?",
            [*[getattr(body, c) for c in PROFILE_COLUMNS], profile_id],
        )
        return _profile(conn, profile_id)


@app.post("/api/profiles/{profile_id}/default")
def make_default_profile(profile_id: int):
    with db.connect() as conn:
        _profile(conn, profile_id)
        conn.execute("UPDATE survey_profiles SET is_default = 0 WHERE is_default = 1")
        conn.execute("UPDATE survey_profiles SET is_default = 1 WHERE id = ?", (profile_id,))
        return _profile(conn, profile_id)


@app.delete("/api/profiles/{profile_id}", status_code=204)
def delete_profile(profile_id: int):
    with db.connect() as conn:
        if _profile(conn, profile_id)["is_default"]:
            raise HTTPException(409, "The default preset cannot be deleted. Make another preset the default first.")
        conn.execute("DELETE FROM survey_profiles WHERE id = ?", (profile_id,))  # its devices fall back to the default
    return Response(status_code=204)


@app.get("/api/links")
def list_links():
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM links ORDER BY id").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/links", status_code=201)
def create_link(body: LinkCreate):
    a, b = sorted((body.device_a, body.device_b))  # one link per pair, whatever the direction
    with db.connect() as conn:
        for device_id in (a, b):
            if conn.execute("SELECT 1 FROM devices WHERE id = ?", (device_id,)).fetchone() is None:
                raise HTTPException(422, f"Device {device_id} does not exist")
        if conn.execute("SELECT 1 FROM links WHERE device_a = ? AND device_b = ?", (a, b)).fetchone():
            raise HTTPException(409, "These two devices are already linked.")
        cur = conn.execute(
            "INSERT INTO links (device_a, device_b, label, style, width) VALUES (?, ?, ?, ?, ?)",
            (a, b, body.label, body.style, body.width),
        )
        return dict(conn.execute("SELECT * FROM links WHERE id = ?", (cur.lastrowid,)).fetchone())


@app.patch("/api/links/{link_id}")
def update_link(link_id: int, body: LinkPatch):
    changes = {k: v for k, v in body.model_dump(exclude_unset=True).items() if v is not None}
    with db.connect() as conn:
        if conn.execute("SELECT 1 FROM links WHERE id = ?", (link_id,)).fetchone() is None:
            raise HTTPException(404, "Link not found")
        if changes:
            assignments = ", ".join(f"{column} = ?" for column in changes)
            conn.execute(f"UPDATE links SET {assignments} WHERE id = ?", (*changes.values(), link_id))
        return dict(conn.execute("SELECT * FROM links WHERE id = ?", (link_id,)).fetchone())


@app.delete("/api/links/{link_id}", status_code=204)
def delete_link(link_id: int):
    with db.connect() as conn:
        if conn.execute("SELECT 1 FROM links WHERE id = ?", (link_id,)).fetchone() is None:
            raise HTTPException(404, "Link not found")
        conn.execute("DELETE FROM links WHERE id = ?", (link_id,))
    return Response(status_code=204)


@app.get("/api/sounds")
def list_sounds():
    files = {}
    for state in sounds.STATES:
        path = sounds.find(state)
        files[state] = (
            None
            if path is None
            else {"file": path.name, "url": f"/sounds/{path.name}?v={int(path.stat().st_mtime)}"}
        )
    return {"folder": str(sounds.SOUNDS_DIR), "files": files}


@app.get("/sounds/{filename}", include_in_schema=False)
def sound_file(filename: str):
    path = sounds.find_by_name(filename)
    if path is None:
        raise HTTPException(404, "Sound not found")
    return FileResponse(path, media_type=sounds.MEDIA_TYPES[path.suffix.lower()])


@app.get("/api/settings")
def get_settings():
    with db.connect() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    return {r["key"]: r["value"] for r in rows if r["key"] in ALLOWED_SETTINGS}


@app.put("/api/settings")
def put_settings(values: dict[str, str]):
    unknown = set(values) - ALLOWED_SETTINGS
    if unknown:
        raise HTTPException(422, f"Unknown setting: {', '.join(sorted(unknown))}")
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            list(values.items()),
        )
    return get_settings()


@app.get("/api/status")
def get_status(request: Request):
    return request.app.state.engine.snapshot()


@app.websocket("/ws")
async def live_updates(ws: WebSocket):
    """Pushes a snapshot first, then every status change."""
    await ws.accept()
    hub = ws.app.state.hub
    queue = hub.subscribe()
    closed = asyncio.ensure_future(ws.receive_text())  # finishes when the browser leaves
    try:
        await ws.send_json({"type": "snapshot", **ws.app.state.engine.snapshot()})
        while True:
            message = asyncio.ensure_future(queue.get())
            await asyncio.wait({message, closed}, return_when=asyncio.FIRST_COMPLETED)
            if closed.done():
                message.cancel()
                break
            await ws.send_json(message.result())
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.unsubscribe(queue)
        if closed.done() and not closed.cancelled():
            closed.exception()  # mark as retrieved
        else:
            closed.cancel()


# --- frontend -------------------------------------------------------------

@app.get("/", include_in_schema=False)
def index():
    return FileResponse(STATIC_DIR / "index.html")


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
