"""The surface settings reader: which review surface a run uses, and whether plan review is offered.

Precedence is repo `.claude-workflows.json` > the user's plugin option > default (surface=local,
reviewPlan=ask). A nearer `.claude-workflows.json` that lacks the key must not stop the walk, and an
invalid value is a usage error naming the file and the key.

HOME and WORKFLOWS_USER_SETTINGS point into tmp dirs, so the real ~/.claude/settings.json is never read.

Run: uv run --with pytest --with pytest-xdist --with lxml python3 -m pytest -q tests/workflows_config_test.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "scripts" / "lib" / "workflows_config.py"


def load_module():
    spec = importlib.util.spec_from_file_location("workflows_config_under_test", CONFIG)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def world(tmp_path):
    """home/ is $HOME; home/proj/sub/deeper is where a run starts; settings.json is the user file."""
    home = tmp_path / "home"
    start = home / "proj" / "sub" / "deeper"
    start.mkdir(parents=True)
    settings = tmp_path / "user-settings.json"
    env = {k: v for k, v in os.environ.items() if k != "WORKFLOWS_USER_SETTINGS"}
    env.update({"HOME": str(home), "WORKFLOWS_USER_SETTINGS": str(settings)})
    return {"home": home, "start": start, "settings": settings, "env": env}


def user_settings(path: Path, options: dict) -> None:
    path.write_text(json.dumps({
        "theme": "dark",
        "pluginConfigs": {
            "other@elsewhere": {"options": {"surface": "m365"}},
            "workflows@edwinhu-plugins": {"options": options},
        },
    }))


def cli(world, *extra):
    return subprocess.run(
        [sys.executable, str(CONFIG), "surface", "--start", str(world["start"]), *extra],
        capture_output=True, text=True, env=world["env"], check=False, timeout=30,
    )


def settings_ok(world):
    r = cli(world)
    assert r.returncode == 0, f"exit {r.returncode}: {r.stderr}"
    return json.loads(r.stdout)


def test_no_files_gives_the_defaults(world):
    out = settings_ok(world)
    assert out["surface"] == "local"
    assert out["reviewPlan"] == "ask"
    assert out["source"]["surface"] == "default"
    assert out["source"]["reviewPlan"] == "default"


def test_user_option_sets_the_surface(world):
    user_settings(world["settings"], {"surface": "google-docs"})
    out = settings_ok(world)
    assert out["surface"] == "google-docs"
    assert out["source"]["surface"] == "user"
    # the other plugin's surface (m365) must not leak in, and an unset key stays default
    assert out["reviewPlan"] == "ask"
    assert out["source"]["reviewPlan"] == "default"


def test_repo_file_beats_the_user_option(world):
    user_settings(world["settings"], {"surface": "google-docs", "reviewPlan": "never"})
    repo_file = world["home"] / "proj" / ".claude-workflows.json"
    repo_file.write_text(json.dumps({"governance": True, "surface": "m365"}))
    out = settings_ok(world)
    assert out["surface"] == "m365"
    assert out["source"]["surface"] in ("repo", str(repo_file))
    # the repo file says nothing about reviewPlan, so the user option still decides it
    assert out["reviewPlan"] == "never"
    assert out["source"]["reviewPlan"] == "user"


def test_keyless_nearer_file_does_not_shadow_a_farther_one(world):
    (world["home"] / "proj" / ".claude-workflows.json").write_text(json.dumps({"surface": "claude-docs"}))
    (world["home"] / "proj" / "sub" / ".claude-workflows.json").write_text(json.dumps({"reviewPlan": "always"}))
    out = settings_ok(world)
    assert out["surface"] == "claude-docs"
    assert out["reviewPlan"] == "always"


def test_unreadable_json_is_skipped_in_the_walk(world):
    (world["home"] / "proj" / ".claude-workflows.json").write_text(json.dumps({"surface": "google-docs"}))
    (world["home"] / "proj" / "sub" / ".claude-workflows.json").write_text("{not json")
    out = settings_ok(world)
    assert out["surface"] == "google-docs"


@pytest.mark.parametrize("key,bad", [("surface", "dropbox"), ("reviewPlan", "sometimes")])
def test_invalid_value_exits_2_naming_file_and_key(world, key, bad):
    repo_file = world["home"] / "proj" / ".claude-workflows.json"
    repo_file.write_text(json.dumps({key: bad}))
    r = cli(world)
    assert r.returncode == 2, f"exit {r.returncode}: {r.stderr}"
    assert str(repo_file) in r.stderr
    assert key in r.stderr
    assert r.stdout.strip() == ""


def test_invalid_user_option_names_the_settings_file(world):
    user_settings(world["settings"], {"reviewPlan": "sometimes"})
    r = cli(world)
    assert r.returncode == 2, f"exit {r.returncode}: {r.stderr}"
    assert str(world["settings"]) in r.stderr
    assert "reviewPlan" in r.stderr


# ------------------------------------------------------------------ the importable functions


def test_read_key_returns_the_first_file_that_has_the_key(world, monkeypatch):
    monkeypatch.setenv("HOME", str(world["home"]))
    (world["home"] / "proj" / ".claude-workflows.json").write_text(json.dumps({"surface": "m365"}))
    (world["home"] / "proj" / "sub" / ".claude-workflows.json").write_text(json.dumps({"other": 1}))
    mod = load_module()
    assert mod.read_key(world["start"], "surface") == "m365"
    assert mod.read_key(world["start"], "reviewPlan") is None


def test_user_option_reads_the_workflows_entry(world, monkeypatch):
    monkeypatch.setenv("HOME", str(world["home"]))
    monkeypatch.setenv("WORKFLOWS_USER_SETTINGS", str(world["settings"]))
    user_settings(world["settings"], {"surface": "google-docs"})
    mod = load_module()
    assert mod.user_option("surface") == "google-docs"
    assert mod.user_option("reviewPlan") is None


def test_surface_settings_raises_value_error_on_invalid(world, monkeypatch):
    monkeypatch.setenv("HOME", str(world["home"]))
    monkeypatch.setenv("WORKFLOWS_USER_SETTINGS", str(world["settings"]))
    repo_file = world["home"] / "proj" / ".claude-workflows.json"
    repo_file.write_text(json.dumps({"surface": "dropbox"}))
    mod = load_module()
    with pytest.raises(ValueError) as exc:
        mod.surface_settings(world["start"])
    assert str(repo_file) in str(exc.value)
    assert "surface" in str(exc.value)
