"""Contract tests for arm.sh, run hermetically: state lives under a temp TMPDIR, the clock is AFK_NOW."""
from datetime import datetime, timedelta
import json
import os
import re
import subprocess
from pathlib import Path

ARM = Path(__file__).parent / "arm.sh"


def expected_stamp(now: str, ceiling_minutes: int) -> str:
    h, m = map(int, now.split(":"))
    dt = datetime.now().replace(hour=h, minute=m, second=0, microsecond=0) + timedelta(minutes=ceiling_minutes)
    return dt.strftime("%Y-%m-%dT%H:%M")


def afk_until_line(stdout: str) -> str | None:
    m = re.search(r"^afk until (\d{4}-\d\d-\d\dT\d\d:\d\d)$", stdout, re.MULTILINE)
    return m.group(1) if m else None


def fake_hc(tmp_path, exit_code=0):
    """An `hc` first on PATH that logs its argv and exits `exit_code`; the real hc is never reached."""
    bin_dir = tmp_path / "fake-bin"
    bin_dir.mkdir(exist_ok=True)
    hc = bin_dir / "hc"
    hc.write_text("#!/usr/bin/env python3\nimport json, sys\n"
                  f"open({str(tmp_path / 'hc-calls.log')!r}, 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n"
                  f"sys.exit({exit_code})\n")
    hc.chmod(0o755)
    return bin_dir


def hc_calls(tmp_path):
    log = tmp_path / "hc-calls.log"
    return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []


def arm(tmp_path, *args, now="14:00", strict=False, sid_env=None, terminal=None, hc_exit=0):
    """now=None runs on the real clock; terminal sets HC_TERMINAL_ID, which is otherwise unset."""
    env = {**os.environ, "TMPDIR": str(tmp_path), "HOME": str(tmp_path / "home"),
           "PATH": f"{fake_hc(tmp_path, hc_exit)}{os.pathsep}{os.environ['PATH']}"}
    for k in ("CLAUDE_CODE_SESSION_ID", "AFK_STRICT", "AFK_NOW", "HC_TERMINAL_ID"):
        env.pop(k, None)
    if now is not None:
        env["AFK_NOW"] = now
    if terminal is not None:
        env["HC_TERMINAL_ID"] = terminal
    if strict:
        env["AFK_STRICT"] = "1"
    return subprocess.run(["bash", str(ARM), *args], capture_output=True, text=True, env=env)


def state(tmp_path, sid):
    return json.loads((tmp_path / f"work-hold-{sid}.json").read_text())


def test_daytime_arm_runs_until_1800(tmp_path):
    p = arm(tmp_path, "s1", "write", "the", "report", now="14:00")
    assert p.returncode == 0
    assert p.stdout.splitlines()[0] == "afk hold armed until 18:00 (1500 rounds); release: work-hold.sh --disarm"
    assert afk_until_line(p.stdout) == expected_stamp("14:00", 240)
    s = state(tmp_path, "s1")
    assert s["origin"] == "afk" and s["maxRounds"] == 1500 and s["ceilingMinutes"] == 240
    assert s["goal"].startswith("Afk mandate: write the report. Met only when")
    assert s["check"] == ""


def test_no_objective_uses_default_text(tmp_path):
    arm(tmp_path, "s1")
    assert state(tmp_path, "s1")["goal"].startswith("Afk mandate: everything queued before sign-off.")


def test_night_arm_runs_until_next_0900(tmp_path):
    p = arm(tmp_path, "s1", now="23:00")
    assert "afk hold armed until 09:00 (1500 rounds)" in p.stdout
    assert state(tmp_path, "s1")["ceilingMinutes"] == 600


def test_early_morning_has_no_floor(tmp_path):
    arm(tmp_path, "s1", now="02:00")
    assert state(tmp_path, "s1")["ceilingMinutes"] == 420


def test_exactly_0900_arms_the_day_ceiling(tmp_path):
    p = arm(tmp_path, "s1", now="09:00")
    assert "armed until 18:00" in p.stdout
    assert state(tmp_path, "s1")["ceilingMinutes"] == 540


def test_sixty_minute_floor_near_a_ceiling(tmp_path):
    p = arm(tmp_path, "s1", now="17:50")
    assert "armed until 18:50" in p.stdout
    assert state(tmp_path, "s1")["ceilingMinutes"] == 60
    p = arm(tmp_path, "s2", now="08:30")
    assert "armed until 09:30" in p.stdout


def test_missing_session_id_refuses_with_exit_0_by_default(tmp_path):
    p = arm(tmp_path, "")
    assert p.returncode == 0
    assert "afk: no usable session id (empty) — cannot arm a session-scoped hold. Not armed." in p.stdout
    assert not list(tmp_path.glob("work-hold-*"))


def test_strict_mode_gives_exit_2_for_bad_session_id(tmp_path):
    assert arm(tmp_path, "", strict=True).returncode == 2
    p = arm(tmp_path, "-x", strict=True)
    assert p.returncode == 2
    assert "no usable session id (-x)" in p.stdout


def test_second_arm_arms_nothing_and_shows_status(tmp_path):
    arm(tmp_path, "s1", "first")
    before = state(tmp_path, "s1")
    p = arm(tmp_path, "s1", "second")
    assert p.returncode == 0
    assert p.stdout.startswith("afk: an afk hold is already armed for this session; arming nothing.\n")
    assert "hold: ARMED" in p.stdout
    assert state(tmp_path, "s1") == before


def test_foreign_hold_gets_afk_queued_behind(tmp_path):
    foreign = {"check": "", "goal": "other goal", "startedAt": 4_000_000_000, "ceilingMinutes": 120,
               "maxRounds": 4, "rounds": 0}
    (tmp_path / "work-hold-s1.json").write_text(json.dumps(foreign))
    p = arm(tmp_path, "s1", "night work", now="23:00")
    assert p.returncode == 0
    assert p.stdout.startswith("afk hold queued behind the armed other goal; it takes over when "
                               "that one releases (ceiling 09:00, 1500 rounds)")
    s = state(tmp_path, "s1")
    assert s["goal"] == "other goal"
    assert [q["origin"] for q in s["queued"]] == ["afk"]


def live_grind(tmp_path, sid, started=True, done=False):
    d = tmp_path / "farm-events" / sid
    d.mkdir(parents=True)
    lines = ["grind: START"] if started else []
    if done:
        lines.append("grind: DONE")
    (d / f"{os.getpid()}.ndjson").write_text("\n".join(lines) + "\n")


def test_live_grind_refuses(tmp_path):
    live_grind(tmp_path, "s1")
    p = arm(tmp_path, "s1", strict=True)
    assert p.returncode == 3
    assert f"afk: a grind loop this session launched is live (pid {os.getpid()})." in p.stdout
    assert "Not armed." in p.stdout
    assert afk_until_line(p.stdout) == expected_stamp("14:00", 240)
    assert not (tmp_path / "work-hold-s1.json").exists()


def test_live_grind_refusal_exits_0_without_strict(tmp_path):
    live_grind(tmp_path, "s1")
    assert arm(tmp_path, "s1").returncode == 0


def test_finished_grind_does_not_block(tmp_path):
    live_grind(tmp_path, "s1", done=True)
    p = arm(tmp_path, "s1")
    assert "afk hold armed until 18:00" in p.stdout


def test_afk_until_stamp_on_every_path(tmp_path):
    # Overnight arm -> next day 09:00
    p = arm(tmp_path, "s-night", now="23:00")
    assert afk_until_line(p.stdout) == expected_stamp("23:00", 600)
    # 60-minute floor near ceiling
    p = arm(tmp_path, "s-floor-day", now="17:50")
    assert afk_until_line(p.stdout) == expected_stamp("17:50", 60)
    p = arm(tmp_path, "s-floor-am", now="08:30")
    assert afk_until_line(p.stdout) == expected_stamp("08:30", 60)
    # Already-armed path
    p = arm(tmp_path, "s-night", now="23:15")
    assert afk_until_line(p.stdout) == expected_stamp("23:15", 585)
    # Queued-behind path
    foreign = {"check": "", "goal": "other goal", "startedAt": 4_000_000_000, "ceilingMinutes": 120,
               "maxRounds": 4, "rounds": 0}
    (tmp_path / "work-hold-s-q.json").write_text(json.dumps(foreign))
    p = arm(tmp_path, "s-q", "night work", now="23:00")
    assert afk_until_line(p.stdout) == expected_stamp("23:00", 600)
    # Early refusal (bad session id)
    p = arm(tmp_path, "", now="23:00")
    assert afk_until_line(p.stdout) == expected_stamp("23:00", 600)


# ---- the afk driver: arm.sh labels this session's hc terminal afk-until=<the printed stamp> ----

def test_arm_labels_this_terminal_with_the_printed_stamp(tmp_path):
    p = arm(tmp_path, "s1", now=None, terminal="t1")
    assert p.returncode == 0
    stamp = afk_until_line(p.stdout)
    at = datetime.strptime(stamp, "%Y-%m-%dT%H:%M")
    assert datetime.now() < at <= datetime.now() + timedelta(hours=24)
    assert hc_calls(tmp_path) == [["label", "t1", f"afk-until={stamp}"]]
    assert f"afk driver armed on t1 until {stamp}" in p.stdout
    assert state(tmp_path, "s1")["origin"] == "afk"


def test_queued_behind_arm_also_labels_the_terminal(tmp_path):
    foreign = {"check": "", "goal": "other goal", "startedAt": 4_000_000_000, "ceilingMinutes": 120,
               "maxRounds": 4, "rounds": 0}
    (tmp_path / "work-hold-s1.json").write_text(json.dumps(foreign))
    p = arm(tmp_path, "s1", "night work", now=None, terminal="t1")
    assert p.returncode == 0
    assert p.stdout.startswith("afk hold queued behind the armed other goal")
    assert hc_calls(tmp_path) == [["label", "t1", f"afk-until={afk_until_line(p.stdout)}"]]


def test_driver_failure_never_fails_arming(tmp_path):
    p = arm(tmp_path, "s1", now=None, terminal="t1", strict=True, hc_exit=1)
    assert p.returncode == 0
    assert p.stdout.splitlines()[0].startswith("afk hold armed until ")
    assert "afk driver: not armed; hc children are not driven (the hold is armed)" in p.stdout
    assert afk_until_line(p.stdout) is not None
    assert state(tmp_path, "s1")["origin"] == "afk"
    assert [c[0] for c in hc_calls(tmp_path)] == ["label"]


def test_not_under_hc_arms_the_hold_and_says_children_are_not_driven(tmp_path):
    p = arm(tmp_path, "s1", now=None)
    assert p.returncode == 0
    assert "not under hc; children are not driven" in p.stdout
    assert hc_calls(tmp_path) == []
    assert state(tmp_path, "s1")["origin"] == "afk"


def test_fake_clock_and_refusals_set_no_label(tmp_path):
    # AFK_NOW makes the stamp a fake time; a suite run inside a live hc terminal must not label it.
    p = arm(tmp_path, "s1", now="23:00", terminal="t1")
    assert "afk hold armed until 09:00" in p.stdout
    p = arm(tmp_path, "", now=None, terminal="t1")
    assert "Not armed." in p.stdout
    assert hc_calls(tmp_path) == []
