#!/usr/bin/env python3
"""Folder settings: the review surface, whether plan review is offered, and who reviews.

    workflows_config.py surface [--start DIR]     {surface, reviewPlan, source}
    workflows_config.py get KEY [--start DIR]     {key, value, source, file}; value null when unset

Precedence per key: the nearest .claude-workflows.json that HAS the key (walking from DIR up to
$HOME) > the user's workflows plugin option > the default. Prints JSON and exits 0, or exits 2 with
the offending file and key on stderr. reviewProvider has no default: unset means each reviewer keeps
the model it would otherwise get.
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
    "reviewProvider": ("claude", "codex", "gemini"),
}
DEFAULTS = {"surface": "local", "reviewPlan": "ask", "reviewProvider": None}
SURFACE_KEYS = ("surface", "reviewPlan")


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


def setting(start, key):
    """(value, source, file) for `key`; file is None for the default. ValueError on a bad value."""
    allowed = ALLOWED[key]
    source = "repo"
    path, value = _repo_lookup(start, key)
    if path is None:
        source = "user"
        path, value = _user_lookup(key)
    if path is None:
        return DEFAULTS[key], "default", None
    if not isinstance(value, str) or value not in allowed:
        raise ValueError(f"{path}: {key} must be one of {', '.join(allowed)}; got {value!r}")
    return value, source, path


def surface_settings(start):
    out = {"source": {}}
    for key in SURFACE_KEYS:
        out[key], out["source"][key], _ = setting(start, key)
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="workflows_config.py")
    sub = parser.add_subparsers(dest="cmd", required=True)
    surface = sub.add_parser("surface", help="print the effective surface settings as JSON")
    surface.add_argument("--start", default=".", help="directory the .claude-workflows.json walk starts from")
    get = sub.add_parser("get", help="print one key's effective value, source and file as JSON")
    get.add_argument("key", choices=sorted(ALLOWED))
    get.add_argument("--start", default=".", help="directory the .claude-workflows.json walk starts from")
    args = parser.parse_args(argv)
    try:
        if args.cmd == "get":
            value, source, path = setting(args.start, args.key)
            out = {"key": args.key, "value": value, "source": source, "file": str(path) if path else None}
        else:
            out = surface_settings(args.start)
    except ValueError as exc:
        print(f"workflows_config.py: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
