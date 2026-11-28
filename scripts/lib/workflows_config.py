#!/usr/bin/env python3
"""Surface settings: which review surface a run uses, and whether plan review is offered.

    workflows_config.py surface [--start DIR]

Precedence per key: the nearest .claude-workflows.json that HAS the key (walking from DIR up to
$HOME) > the user's workflows plugin option > the default. Prints JSON and exits 0, or exits 2 with
the offending file and key on stderr.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

REPO_FILE = ".claude-workflows.json"
ALLOWED = {
    "surface": ("local", "claude-docs", "google-docs", "m365"),
    "reviewPlan": ("always", "ask", "never"),
}
DEFAULTS = {"surface": "local", "reviewPlan": "ask"}


def _load(path: Path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def _repo_lookup(start, key):
    """(file, value) for the nearest repo file holding `key`, else (None, None)."""
    home = Path.home().resolve()
    p = Path(start).resolve()
    for d in (p, *p.parents):
        data = _load(d / REPO_FILE)
        if isinstance(data, dict) and key in data:
            return d / REPO_FILE, data[key]
        if d == home:
            break
    return None, None


def _user_settings_path() -> Path:
    env = os.environ.get("WORKFLOWS_USER_SETTINGS")
    return Path(env) if env else Path.home() / ".claude" / "settings.json"


def _user_lookup(key):
    """(settings file, value) for the workflows plugin option `key`, else (None, None)."""
    path = _user_settings_path()
    data = _load(path)
    configs = data.get("pluginConfigs") if isinstance(data, dict) else None
    if not isinstance(configs, dict):
        return None, None
    entry = next((v for k, v in configs.items() if k.startswith("workflows@")), None)
    options = entry.get("options") if isinstance(entry, dict) else None
    if isinstance(options, dict) and key in options:
        return path, options[key]
    return None, None


def read_key(start, key):
    return _repo_lookup(start, key)[1]


def user_option(key):
    return _user_lookup(key)[1]


def surface_settings(start):
    out = {"source": {}}
    for key, allowed in ALLOWED.items():
        source = "repo"
        path, value = _repo_lookup(start, key)
        if path is None:
            source = "user"
            path, value = _user_lookup(key)
        if path is None:
            source, value = "default", DEFAULTS[key]
        if value not in allowed:
            raise ValueError(f"{path}: {key} must be one of {', '.join(allowed)}; got {value!r}")
        out[key] = value
        out["source"][key] = source
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="workflows_config.py")
    sub = parser.add_subparsers(dest="cmd", required=True)
    surface = sub.add_parser("surface", help="print the effective surface settings as JSON")
    surface.add_argument("--start", default=".", help="directory the .claude-workflows.json walk starts from")
    args = parser.parse_args(argv)
    try:
        out = surface_settings(args.start)
    except ValueError as exc:
        print(f"workflows_config.py: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
