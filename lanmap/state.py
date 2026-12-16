"""Pure state logic: turns raw ping results into a stable device state."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import Optional

STATES = ("unknown", "up", "degraded1", "degraded2", "degraded3", "down", "paused")


@dataclass(frozen=True)
class Profile:
    """Survey profile. Defaults match the default row in the database."""

    method: str = "icmp"  # "icmp" or "tcp"
    tcp_port: Optional[int] = None
    interval_s: int = 10
    timeout_ms: int = 1000
    pings_per_check: int = 3
    min_replies_for_ok: int = 1
    fail_threshold: int = 3
    recover_threshold: int = 2
    window_pings: int = 30
    degraded_loss_1: int = 10
    degraded_loss_2: int = 30
    degraded_loss_3: int = 50
    slow_rtt_ms: Optional[int] = None


@dataclass(frozen=True)
class PingResult:
    sent: int
    received: int
    rtt_ms: Optional[float]  # average round-trip time of the replies, None if no reply


class StateTracker:
    """Keeps the recent history of one device and decides its state.

    - A check is OK when at least `min_replies_for_ok` pings were answered.
    - DOWN after `fail_threshold` failed checks in a row; back after
      `recover_threshold` OK checks in a row (the outage is then forgotten).
    - Otherwise the state is UP or DEGRADED 1-3, from the packet loss over the
      last `window_pings` pings (above 10% / 30% / 50% by default), or from a
      high average round-trip time when `slow_rtt_ms` is set.
    - A device that fails its very first checks stays UNKNOWN until it is DOWN.
    """

    STREAK_MAX = 10

    def __init__(self) -> None:
        self.state = "unknown"
        self.loss: Optional[float] = None
        self.rtt: Optional[float] = None
        self.fails = 0
        self.oks = 0
        self._window: deque = deque()
        self._streak: deque = deque(maxlen=self.STREAK_MAX)

    def update(self, result: PingResult, p: Profile) -> str:
        ok = result.received >= p.min_replies_for_ok
        entry = (result.sent, result.received, result.rtt_ms)
        self._window.append(entry)
        self._trim(p.window_pings)
        if ok:
            self.fails = 0
            self.oks += 1
            self._streak.append(entry)
        else:
            self.oks = 0
            self.fails += 1
            self._streak.clear()
        self.rtt = result.rtt_ms

        if self.state == "down":
            if ok and self.oks >= p.recover_threshold:
                self._window = deque(list(self._streak)[-p.recover_threshold:])
                self.state = self._level(p)
        elif not ok and self.fails >= p.fail_threshold:
            self.state = "down"
        elif self.state == "unknown" and not ok:
            pass  # not enough evidence yet
        else:
            self.state = self._level(p)

        self.loss = self._loss()
        return self.state

    # -- helpers --

    def _trim(self, window_pings: int) -> None:
        while len(self._window) > 1 and sum(e[0] for e in self._window) > window_pings:
            self._window.popleft()

    def _loss(self) -> Optional[float]:
        sent = sum(e[0] for e in self._window)
        if not sent:
            return None
        received = sum(e[1] for e in self._window)
        return 100.0 * (1 - received / sent)

    def _level(self, p: Profile) -> str:
        loss = self._loss() or 0.0
        if loss > p.degraded_loss_3:
            return "degraded3"
        if loss > p.degraded_loss_2:
            return "degraded2"
        if loss > p.degraded_loss_1:
            return "degraded1"
        if p.slow_rtt_ms:
            rtts = [e[2] for e in self._window if e[2] is not None]
            if rtts and sum(rtts) / len(rtts) > p.slow_rtt_ms:
                return "degraded1"
        return "up"
