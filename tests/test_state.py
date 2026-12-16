from lanmap.state import PingResult, Profile, StateTracker

P = Profile()  # 3 pings / 10 s, DOWN after 3 failed checks, back after 2, loss levels 10/30/50
OK = PingResult(3, 3, 20.0)
LOST = PingResult(3, 0, None)


def run(results, profile=P):
    tracker = StateTracker()
    states = [tracker.update(r, profile) for r in results]
    return tracker, states


def test_first_ok_check_is_up():
    _, states = run([OK])
    assert states == ["up"]


def test_new_device_failing_stays_unknown_until_down():
    _, states = run([LOST, LOST, LOST])
    assert states == ["unknown", "unknown", "down"]


def test_down_needs_three_failures_in_a_row():
    _, states = run([OK, LOST, LOST, OK, LOST, LOST])
    assert "down" not in states


def test_recovery_needs_two_ok_checks_and_forgets_the_outage():
    tracker, states = run([OK, LOST, LOST, LOST, OK, OK])
    assert states[3] == "down"
    assert states[4] == "down"
    assert states[5] == "up"
    assert tracker.loss == 0


def test_loss_levels_over_the_window():
    # window = 30 pings = 10 checks of 3 pings; every failed check adds 10% loss
    history = [OK] * 10
    _, states = run(history + [LOST])
    assert states[-1] == "up"  # exactly 10% is not above 10%
    _, states = run(history + [LOST, LOST])
    assert states[-1] == "degraded1"  # 20%


def test_partial_replies_count_as_ok_but_raise_loss():
    one_of_three = PingResult(3, 1, 30.0)  # 67% loss, still a successful check
    tracker, states = run([one_of_three] * 3)
    assert states == ["degraded3"] * 3
    assert round(tracker.loss) == 67


def test_levels_two_and_three():
    mix = [PingResult(3, 2, 20.0)] * 10  # 33% loss
    _, states = run(mix)
    assert states[-1] == "degraded2"
    mix = [PingResult(3, 1, 20.0)] * 10  # 67% loss
    _, states = run(mix)
    assert states[-1] == "degraded3"


def test_window_forgets_old_checks():
    tracker, states = run([PingResult(3, 1, 20.0)] * 3 + [OK] * 10)
    assert states[-1] == "up"
    assert tracker.loss == 0


def test_slow_replies_degrade_when_limit_is_set():
    slow = Profile(slow_rtt_ms=100)
    _, states = run([PingResult(3, 3, 250.0)] * 2, slow)
    assert states[-1] == "degraded1"
    _, states = run([PingResult(3, 3, 250.0)] * 2, P)
    assert states[-1] == "up"
