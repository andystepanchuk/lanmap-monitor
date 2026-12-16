"""SQLite storage: schema, seed data and connection helper."""
from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

DB_PATH = Path(
    os.environ.get("LANMAP_DB", Path(__file__).resolve().parent.parent / "lanmap.db")
)

DEVICE_TYPES = [
    ("router", "Router"),
    ("switch", "Switch"),
    ("access_point", "Access point"),
    ("server", "Server"),
    ("pc", "PC"),
    ("camera", "Camera"),
    ("printer", "Printer"),
    ("generic", "Generic"),
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS device_types (
    key   TEXT PRIMARY KEY,
    label TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS survey_profiles (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    name               TEXT    NOT NULL,
    is_default         INTEGER NOT NULL DEFAULT 0,
    method             TEXT    NOT NULL DEFAULT 'icmp',
    tcp_port           INTEGER,
    interval_s         INTEGER NOT NULL DEFAULT 10,
    timeout_ms         INTEGER NOT NULL DEFAULT 1000,
    pings_per_check    INTEGER NOT NULL DEFAULT 3,
    min_replies_for_ok INTEGER NOT NULL DEFAULT 1,
    fail_threshold     INTEGER NOT NULL DEFAULT 3,
    recover_threshold  INTEGER NOT NULL DEFAULT 2,
    window_pings       INTEGER NOT NULL DEFAULT 30,
    degraded_loss_1    INTEGER NOT NULL DEFAULT 10,
    degraded_loss_2    INTEGER NOT NULL DEFAULT 30,
    degraded_loss_3    INTEGER NOT NULL DEFAULT 50,
    slow_rtt_ms        INTEGER
);

CREATE TABLE IF NOT EXISTS devices (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    ip         TEXT    NOT NULL,
    type       TEXT    NOT NULL REFERENCES device_types(key),
    lat        REAL    NOT NULL,
    lng        REAL    NOT NULL,
    enabled    INTEGER NOT NULL DEFAULT 1,
    profile_id INTEGER REFERENCES survey_profiles(id) ON DELETE SET NULL,
    notes      TEXT    NOT NULL DEFAULT '',
    created_at TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS links (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    device_a   INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    device_b   INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    label      TEXT    NOT NULL DEFAULT '',
    style      TEXT    NOT NULL DEFAULT 'solid',
    width      INTEGER NOT NULL DEFAULT 5,
    created_at TEXT    NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (device_a <> device_b)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_links_pair ON links (device_a, device_b);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS check_results (
    id        INTEGER PRIMARY KEY,
    device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    ts        REAL    NOT NULL,
    sent      INTEGER NOT NULL,
    received  INTEGER NOT NULL,
    rtt_ms    REAL,
    ok        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_device_ts ON check_results (device_id, ts);
CREATE INDEX IF NOT EXISTS idx_results_ts ON check_results (ts);

CREATE TABLE IF NOT EXISTS state_events (
    id        INTEGER PRIMARY KEY,
    device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    ts        REAL    NOT NULL,
    old_state TEXT    NOT NULL,
    new_state TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_device_ts ON state_events (device_id, ts);
"""


@contextmanager
def connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    with connect() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
        # Databases made by older versions: add the columns that came later.
        link_columns = {row["name"] for row in conn.execute("PRAGMA table_info(links)")}
        if "width" not in link_columns:
            conn.execute("ALTER TABLE links ADD COLUMN width INTEGER NOT NULL DEFAULT 5")
        conn.executemany(
            "INSERT OR IGNORE INTO device_types (key, label) VALUES (?, ?)",
            DEVICE_TYPES,
        )
        has_default = conn.execute(
            "SELECT 1 FROM survey_profiles WHERE is_default = 1"
        ).fetchone()
        if not has_default:
            conn.execute(
                "INSERT INTO survey_profiles (name, is_default) VALUES ('Default', 1)"
            )
