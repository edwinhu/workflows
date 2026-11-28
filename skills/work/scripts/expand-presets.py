#!/usr/bin/env python3
"""Expand lens/authorityExtra presets in a dispatch args JSON.

    expand-presets.py --plugin-root DIR < args.json > expanded.json

A lens or authorityExtra given as an object with a `preset` key (a workflow name), an optional
`extra` string and, for the lens only, override keys becomes the value under that key in
DIR/skills/<preset>/presets.json, with every ${CLAUDE_PLUGIN_ROOT} in the preset's strings replaced
by DIR, the override keys replacing the preset's, and `extra` appended after a blank line. Args
carrying no preset pass through unchanged. Exit 2 on a preset that cannot be resolved (naming the
presets path) or on malformed input.
"""
import argparse
import json
import os
import sys

VAR = "${CLAUDE_PLUGIN_ROOT}"


class PresetError(Exception):
    pass


def substitute(value, root):
    if isinstance(value, str):
        return value.replace(VAR, root)
    if isinstance(value, list):
        return [substitute(v, root) for v in value]
    if isinstance(value, dict):
        return {k: substitute(v, root) for k, v in value.items()}
    return value


def load_preset(root, field, spec):
    name = spec.get("preset")
    if not isinstance(name, str) or not name:
        raise PresetError(f"{field}.preset must be a workflow name, got {name!r}")
    if ":" in name:
        raise PresetError(f"{field}.preset {name!r}: presets for other plugins are not supported yet")
    parts = name.split("/")
    if name.startswith("/") or any(p in ("", ".", "..") for p in parts):
        raise PresetError(f"{field}.preset {name!r} is not a workflow name")
    path = os.path.join(root, "skills", *parts, "presets.json")
    try:
        with open(path, encoding="utf-8") as fh:
            presets = json.load(fh)
    except FileNotFoundError:
        raise PresetError(f"{field}.preset {name!r}: no presets file at {path}")
    except (OSError, ValueError) as e:
        raise PresetError(f"{field}.preset {name!r}: cannot read {path}: {e}")
    if not isinstance(presets, dict) or field not in presets:
        raise PresetError(f"{field}.preset {name!r}: {path} has no {field!r} key")
    return path, presets[field]


def extra_of(field, spec):
    extra = spec.get("extra")
    if extra is not None and not isinstance(extra, str):
        raise PresetError(f"{field}.extra must be a string")
    return extra


def append(text, extra):
    if not extra:
        return text
    return f"{text}\n\n{extra}" if text else extra


def expand_lens(root, spec):
    path, preset = load_preset(root, "lens", spec)
    if not isinstance(preset, dict):
        raise PresetError(f"lens.preset: {path} 'lens' is not an object")
    extra = extra_of("lens", spec)
    lens = substitute(preset, root)
    lens.update({k: v for k, v in spec.items() if k not in ("preset", "extra")})
    if extra:
        lens["prompt"] = append(lens.get("prompt") or "", extra)
    return lens


def expand_authority(root, spec):
    unknown = sorted(set(spec) - {"preset", "extra"})
    if unknown:
        raise PresetError(f"authorityExtra takes only preset and extra, not {', '.join(unknown)}")
    path, preset = load_preset(root, "authorityExtra", spec)
    if not isinstance(preset, str):
        raise PresetError(f"authorityExtra.preset: {path} 'authorityExtra' is not a string")
    return append(substitute(preset, root), extra_of("authorityExtra", spec))


def expand(args, root):
    if not isinstance(args, dict):
        raise PresetError("args must be a JSON object")
    lens = args.get("lens")
    if isinstance(lens, dict) and "preset" in lens:
        args["lens"] = expand_lens(root, lens)
    authority = args.get("authorityExtra")
    if isinstance(authority, dict):
        args["authorityExtra"] = expand_authority(root, authority)
    return args


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--plugin-root", required=True)
    root = os.path.abspath(ap.parse_args().plugin_root)
    try:
        args = json.load(sys.stdin)
    except ValueError as e:
        print(f"expand-presets: args on stdin are not JSON: {e}", file=sys.stderr)
        return 2
    try:
        out = expand(args, root)
    except PresetError as e:
        print(f"expand-presets: {e}", file=sys.stderr)
        return 2
    json.dump(out, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
