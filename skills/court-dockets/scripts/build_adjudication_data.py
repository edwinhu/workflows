#!/usr/bin/env python3
"""Build data.json for assets/adjudication-page/index.html from coder-disagreement CSVs.

    build_adjudication_data.py --map map.json --dates dates.csv --dockets dockets.csv \
        [--extra extra.csv --extra-on legal_case_key,cik] [--base-dir DIR] --out data.json

Either CSV may be omitted (that tab is then absent from the page). The map JSON names the columns
and carries the page's `meta` (see references/adjudication-page.md for both schemas).

Dates tab: each cited PDF page is extracted with `pdftotext -layout`; a page with fewer than
--min-chars non-space characters is OCRed (pdftoppm to a temp file, then tesseract).
Dockets tab: the docket text file named in the row is read verbatim.
"""
import argparse
import csv
import json
import re
import shutil
import subprocess
import sys
import tempfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

MIN_CHARS = 150


def clean(v):
    v = (v or "").strip()
    return v or None


def norm_key(v):
    v = (v or "").strip()
    return v[:-2] if v.endswith(".0") and v[:-2].isdigit() else v


def fmt(template, row):
    """str.format over a row; unknown columns render empty."""
    return template.format_map(defaultdict(str, {k: v or "" for k, v in row.items()}))


def split_ids(v):
    return [t for t in re.split(r"[;,\s]+", v or "") if t]


def page_numbers(v):
    v = (v or "").strip()
    v = v[:-2] if re.fullmatch(r"\d+\.0", v) else v
    return sorted({int(n) for n in re.findall(r"\d+", v)})


def read_csv(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def join_extra(rows, extra_path, on):
    """Left-join extra CSV columns onto rows; a row's own non-empty value wins."""
    idx = {}
    for r in read_csv(extra_path):
        idx[tuple(norm_key(r.get(c)) for c in on)] = r
    for r in rows:
        x = idx.get(tuple(norm_key(r.get(c)) for c in on))
        if x:
            for k, v in x.items():
                if not (r.get(k) or "").strip():
                    r[k] = v
    return rows


# --- page text ---------------------------------------------------------------------------

def nonspace(s):
    return len(re.sub(r"\s", "", s))


def pdftotext_page(pdf, page):
    p = subprocess.run(["pdftotext", "-layout", "-f", str(page), "-l", str(page), str(pdf), "-"],
                       capture_output=True, text=True, timeout=120)
    return p.stdout if p.returncode == 0 else ""


def ocr_page(pdf, page):
    with tempfile.TemporaryDirectory(prefix="adjocr_") as td:
        base = Path(td) / "pg"
        r = subprocess.run(["pdftoppm", "-f", str(page), "-l", str(page), "-r", "200", "-png",
                            "-singlefile", str(pdf), str(base)], capture_output=True, timeout=180)
        png = base.with_suffix(".png")
        if r.returncode != 0 or not png.exists():
            return ""
        t = subprocess.run(["tesseract", str(png), "stdout"], capture_output=True, text=True, timeout=300)
        return t.stdout if t.returncode == 0 else ""


def page_text(task, min_chars=MIN_CHARS):
    pdf, page = task
    text = pdftotext_page(pdf, page)
    if nonspace(text) < min_chars:
        ocr = ocr_page(pdf, page)
        if nonspace(ocr) > nonspace(text):
            text = ocr
    return text.strip()


def extract_pages(tasks, workers=8, min_chars=MIN_CHARS):
    tasks = sorted(set(tasks))
    with ThreadPoolExecutor(max_workers=workers) as ex:
        texts = list(ex.map(lambda t: page_text(t, min_chars), tasks))
    return dict(zip(tasks, texts))


# --- tabs --------------------------------------------------------------------------------

def side(row, m, s):
    v = {"value": clean(row.get(m[f"{s}_value"])) if m.get(f"{s}_value") else None,
         "quote": clean(row.get(m[f"{s}_quote"])) if m.get(f"{s}_quote") else None,
         "note": clean(row.get(m[f"{s}_note"])) if m.get(f"{s}_note") else None}
    out = {f"{s}_{k}": x for k, x in v.items()}
    out[f"{s}_sub"] = fmt(m[f"{s}_sub"], row) if m.get(f"{s}_sub") else None
    return out


def build_dates(rows, m, workers, min_chars):
    cases, tasks = [], []
    for row in rows:
        c = {"key": norm_key(row[m["key"]])}
        c.update(side(row, m, "a"))
        c.update(side(row, m, "b"))
        for s in "ab":
            c[f"{s}_page"] = (page_numbers(row.get(m.get(f"{s}_page", ""), ""))[:1] or [None])[0]
        c["filed"] = clean(row.get(m.get("filed", "")))
        c["reference_dates"] = sorted(split_ids(row.get(m.get("reference_dates", ""), "")))
        c["reference_label"] = fmt(m["reference_label"], row) if m.get("reference_label") else None
        c["reason"] = clean(row.get(m.get("reason", "")))
        c["subtitle"] = fmt(m["subtitle"], row) if m.get("subtitle") else None
        c["info"] = fmt(m["info"], row) if m.get("info") else None
        c["pdf_path"] = clean(row.get(m.get("pdf", "")))
        c["flags"] = [f["text"] for f in m.get("flags", [])
                      if (row.get(f["column"]) or "").strip() == f["equals"]]
        c["_pages"] = sorted({p for p in (c["a_page"], c["b_page"]) if p})
        if c["pdf_path"]:
            tasks += [(c["pdf_path"], p) for p in c["_pages"]]
        cases.append(c)
    texts = extract_pages(tasks, workers, min_chars)
    for c in cases:
        c["pages"] = {str(p): texts[(c["pdf_path"], p)] for p in c.pop("_pages") if c["pdf_path"]}
        if c["pdf_path"] and not any(c["pages"].values()):
            print(f"warning: case {c['key']}: no text from {c['pdf_path']}", file=sys.stderr)
    return cases


def build_dockets(rows, m, base_dir):
    cases = []
    for row in rows:
        c = {"key": norm_key(row[m["key"]])}
        c.update(side(row, m, "a"))
        c.update(side(row, m, "b"))
        c["a_decisive"] = split_ids(row.get(m.get("a_decisive", ""), ""))
        c["b_decisive"] = split_ids(row.get(m.get("b_decisive", ""), ""))
        c["comparator"] = clean(row.get(m.get("comparator", "")))
        c["source"] = clean(row.get(m.get("source", "")))
        c["subtitle"] = fmt(m["subtitle"], row) if m.get("subtitle") else None
        c["info"] = fmt(m["info"], row) if m.get("info") else None
        path = Path(row.get(m["docket"], "").strip())
        path = path if path.is_absolute() else Path(base_dir) / path
        if path.is_file():
            c["docket"] = path.read_text(encoding="utf-8", errors="replace")
        else:
            c["docket"] = ""
            print(f"warning: case {c['key']}: docket file not found: {path}", file=sys.stderr)
        cases.append(c)
    return cases


def build(map_, dates_csv=None, dockets_csv=None, extra=None, extra_on=(), base_dir=".",
          workers=8, min_chars=MIN_CHARS):
    out = {"meta": map_.get("meta", {})}
    for tab, path, fn in (("dates", dates_csv, lambda r, m: build_dates(r, m, workers, min_chars)),
                          ("dockets", dockets_csv, lambda r, m: build_dockets(r, m, base_dir))):
        if not path:
            continue
        rows = read_csv(path)
        if extra:
            rows = join_extra(rows, extra, list(extra_on))
        out[tab] = fn(rows, map_[tab])
    if "dates" not in out and "dockets" not in out:
        raise SystemExit("give --dates and/or --dockets")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--map", required=True, help="JSON: meta + per-tab column maps")
    ap.add_argument("--dates")
    ap.add_argument("--dockets")
    ap.add_argument("--extra", help="CSV left-joined onto both tabs (e.g. reference dates, filed date)")
    ap.add_argument("--extra-on", default="", help="comma-separated join columns present in both")
    ap.add_argument("--base-dir", default=".", help="resolves relative docket paths")
    ap.add_argument("--out", required=True)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--min-chars", type=int, default=MIN_CHARS, help="OCR pages with fewer non-space chars")
    a = ap.parse_args(argv)
    if a.dates and not shutil.which("pdftotext"):
        raise SystemExit("pdftotext not found (poppler)")
    if a.extra and not a.extra_on:
        raise SystemExit("--extra needs --extra-on")
    data = build(json.loads(Path(a.map).read_text()), a.dates, a.dockets, a.extra,
                 [c for c in a.extra_on.split(",") if c], a.base_dir, a.workers, a.min_chars)
    Path(a.out).write_text(json.dumps(data, ensure_ascii=False))
    print(f"wrote {a.out}: " + ", ".join(f"{t}={len(data[t])}" for t in ("dates", "dockets") if t in data))


if __name__ == "__main__":
    main()
