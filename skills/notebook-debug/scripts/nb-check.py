#!/usr/bin/env python3
"""Exit 0 only if every executed .ipynb given ran cleanly: no error output, no Traceback, every code cell executed in order (marimo: some output)."""

import json
import sys


class CouldNotRun(Exception):
    pass


def _text(value):
    return "".join(value) if isinstance(value, list) else str(value)


def load(path):
    """(cells, is a marimo export), or CouldNotRun when the path is not a readable notebook."""
    try:
        with open(path, encoding="utf-8") as f:
            raw = f.read()
    except FileNotFoundError:
        raise CouldNotRun("no file at this path")
    except (OSError, UnicodeDecodeError) as e:
        raise CouldNotRun(f"cannot read it ({e.__class__.__name__})")
    if not raw.strip():
        raise CouldNotRun("the file is empty")
    try:
        nb = json.loads(raw)
    except json.JSONDecodeError as e:
        raise CouldNotRun(f"not JSON ({e.msg})")
    cells = nb.get("cells") if isinstance(nb, dict) else None
    if not isinstance(cells, list):
        raise CouldNotRun("JSON without a cells list is not a notebook")
    for i, cell in enumerate(cells):
        if not isinstance(cell, dict):
            raise CouldNotRun(f"cell {i} is not an object")
        if cell.get("cell_type") != "code":
            continue
        n = cell.get("execution_count")
        if n is not None and (isinstance(n, bool) or not isinstance(n, int)):
            raise CouldNotRun(f"cell {i} execution_count is not an integer")
        outputs = cell.get("outputs", [])
        if not isinstance(outputs, list) or not all(isinstance(o, dict) for o in outputs):
            raise CouldNotRun(f"cell {i} outputs is not a list of objects")
    meta = nb.get("metadata")
    return cells, isinstance(meta, dict) and "marimo" in meta


def check(cells, marimo):
    """(code cells examined, [(cell index, reason)]) for one notebook's cells."""
    failures = []
    examined = 0
    last = None
    any_output = False
    for i, cell in enumerate(cells):
        if cell.get("cell_type") != "code":
            continue
        examined += 1
        any_output = any_output or bool(cell.get("outputs"))
        for out in cell.get("outputs", []):
            kind = out.get("output_type")
            if kind == "error":
                failures.append((i, f"error output ({out.get('ename', 'unnamed')})"))
                continue
            texts = [out.get("text", "")] if kind == "stream" else [(out.get("data") or {}).get("text/plain", "")]
            if any("Traceback" in _text(t) for t in texts):
                failures.append((i, f"{kind} output contains a Traceback"))
        # marimo export writes execution_count null on every cell, so its counts prove nothing.
        if marimo:
            continue
        n = cell.get("execution_count")
        if n is None:
            if _text(cell.get("source", "")).strip():
                failures.append((i, "code cell never executed (execution_count is null)"))
            continue
        if last is not None and n <= last:
            failures.append((i, f"execution_count {n} does not follow {last}"))
        last = n
    if marimo and not any_output:
        failures.append(("every code cell", "no output, so the marimo export ran nothing; export with --include-outputs"))
    return examined, failures


def main(paths):
    notebooks = cells = failures = 0
    could_not_run = not paths
    if not paths:
        print("usage: nb-check.py NOTEBOOK.ipynb [NOTEBOOK.ipynb ...]", file=sys.stderr)
    for path in paths:
        try:
            nb_cells, marimo = load(path)
        except CouldNotRun as e:
            print(f"COULD-NOT-RUN: {path}: {e}", file=sys.stderr)
            could_not_run = True
            failures += 1
            continue
        examined, found = check(nb_cells, marimo)
        notebooks += 1
        cells += examined
        failures += len(found)
        for i, reason in found:
            print(f"{path}: {f'cell {i}' if isinstance(i, int) else i}: {reason}")
    print(f"nb-check: {notebooks} notebook(s), {cells} code cell(s) examined, {failures} failure(s)")
    return 2 if could_not_run else 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
