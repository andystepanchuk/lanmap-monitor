"""Login: two fixed accounts (admin, viewer), password hashing, sessions and a login throttle.

Passwords are stored as scrypt hashes (Python's hashlib, no extra package). A session is a random
token in a cookie; only a hash of the token is stored, so a copy of the database cannot be used
to sign in.
"""
from __future__ import annotations

import base64
import functools
import hashlib
import hmac
import os
import secrets
import time
from typing import Optional

USERNAMES = ("admin", "viewer")  # the role is the name: admin may change things, viewer only looks
MIN_PASSWORD = 8
MAX_PASSWORD = 128
COOKIE = "lanmap_session"
MAX_FAILURES = 5  # wrong passwords ...
FAILURE_WINDOW = 300.0  # ... within this many seconds block further tries for the same time
SCRYPT = {"n": 2**14, "r": 8, "p": 1}


def session_seconds() -> float:
    return float(os.environ.get("LANMAP_SESSION_DAYS", "30")) * 86400


# --- passwords ---------------------------------------------------------------------------

def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, dklen=32, **SCRYPT)
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, n, r, p, salt, digest = stored.split("$")
        if scheme != "scrypt":
            return False
        expected = base64.b64decode(digest)
        actual = hashlib.scrypt(
            password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p), dklen=len(expected)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual, expected)


@functools.lru_cache(maxsize=1)
def _dummy_hash() -> str:
    return hash_password(secrets.token_hex(8))


def check_new_password(password: str) -> None:
    if len(password) < MIN_PASSWORD:
        raise ValueError(f"The password must have at least {MIN_PASSWORD} characters.")
    if len(password) > MAX_PASSWORD:
        raise ValueError(f"The password can have at most {MAX_PASSWORD} characters.")


# --- users and sessions (all take an open database connection) -----------------------------

def user_exists(conn, username: str) -> bool:
    return conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone() is not None


def set_password(conn, username: str, password: str) -> None:
    """Sets (or creates) the password of a user and ends all sessions of that user."""
    if username not in USERNAMES:
        raise ValueError(f"The user must be one of: {', '.join(USERNAMES)}.")
    check_new_password(password)
    conn.execute(
        "INSERT INTO users (username, password_hash) VALUES (?, ?) "
        "ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, updated_at = CURRENT_TIMESTAMP",
        (username, hash_password(password)),
    )
    conn.execute("DELETE FROM sessions WHERE username = ?", (username,))


def verify_login(conn, username: str, password: str) -> bool:
    row = conn.execute("SELECT password_hash FROM users WHERE username = ?", (username,)).fetchone()
    # an unknown user costs the same time as a wrong password
    matches = verify_password(password, row["password_hash"] if row else _dummy_hash())
    return matches and row is not None


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def create_session(conn, username: str) -> str:
    now = time.time()
    conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
    token = secrets.token_urlsafe(32)
    conn.execute(
        "INSERT INTO sessions (token_hash, username, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (_token_hash(token), username, now, now + session_seconds()),
    )
    return token


def session_user(conn, token: str) -> Optional[str]:
    row = conn.execute(
        "SELECT username FROM sessions WHERE token_hash = ? AND expires_at > ?", (_token_hash(token), time.time())
    ).fetchone()
    return row["username"] if row else None


def end_session(conn, token: str) -> None:
    conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))


def bootstrap_from_env(conn) -> list[str]:
    """LANMAP_ADMIN_PASSWORD / LANMAP_VIEWER_PASSWORD create a user that does not exist yet."""
    created = []
    for username in USERNAMES:
        password = os.environ.get(f"LANMAP_{username.upper()}_PASSWORD", "")
        if password and not user_exists(conn, username):
            try:
                set_password(conn, username, password)
                created.append(username)
            except ValueError:
                pass  # too short or too long: the caller logs it
    return created


# --- throttle ------------------------------------------------------------------------------

class LoginThrottle:
    """Blocks a (client, user) pair for a while after too many wrong passwords. Kept in memory."""

    def __init__(self) -> None:
        self._failures: dict[tuple, list[float]] = {}

    def blocked_for(self, key: tuple, now: Optional[float] = None) -> float:
        now = time.time() if now is None else now
        recent = [t for t in self._failures.get(key, []) if now - t < FAILURE_WINDOW]
        self._failures[key] = recent
        if len(recent) >= MAX_FAILURES:
            return FAILURE_WINDOW - (now - recent[0])
        return 0.0

    def fail(self, key: tuple, now: Optional[float] = None) -> None:
        if len(self._failures) > 1000:  # a flood of made-up names must not fill the memory
            self._failures.clear()
        self._failures.setdefault(key, []).append(time.time() if now is None else now)

    def clear(self, key: tuple) -> None:
        self._failures.pop(key, None)
