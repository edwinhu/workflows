#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pymupdf", "openpyxl"]
# ///
"""Deterministic provenance verifier for extracted JSONL records.

Re-finds each extracted field's verbatim target_text in its source PDF,
spreadsheet (.xlsx/.csv), or text file, enriches verified records with
location metadata (box, cell, or line), and gates downstream merges via
the process exit code.

Design adapted from Google's Scientific Literature plugin (Apache-2.0).

Usage:
  verify_provenance.py tier --source-root DIR [--opt-in]
  verify_provenance.py verify --records IN.jsonl --source-root DIR --out OUT.jsonl [--tier auto|light|full] [--schema SCHEMA.json]

The schema (JSON array of field names, or JSON Schema with `properties`) governs its own fields;
provenance is always allowed and required.

Exit codes:
  0  all records verified and zero ungrounded extracted fields
  1  at least one record rejected or at least one ungrounded extracted field
  2  usage error or unreadable input
"""

from __future__ import annotations

import argparse
import copy
import csv
import json
import math
import re
import sys
import unicodedata
from collections import OrderedDict
from pathlib import Path
from typing import Any, Iterable

import openpyxl
import pymupdf

PDF_EXTS = frozenset({".pdf"})
XLSX_EXTS = frozenset({".xlsx", ".xlsm"})
CSV_EXTS = frozenset({".csv"})
TEXT_EXTS = frozenset({".txt", ".md", ".html", ".xml", ".tex"})
SUPPORTED_EXTS = PDF_EXTS | XLSX_EXTS | CSV_EXTS | TEXT_EXTS

PROVENANCE_KEY = "provenance"

LARGE_RUN: dict[str, int] = {"docs": 10, "pages": 100}

_LIGATURE_MAP = str.maketrans(
    {
        chr(0xFB00): "ff",
        chr(0xFB01): "fi",
        chr(0xFB02): "fl",
        chr(0xFB03): "ffi",
        chr(0xFB04): "ffl",
        chr(0xFB05): "st",
        chr(0xFB06): "st",
    }
)

_QUOTE_DASH_MAP = str.maketrans(
    {
        chr(0x2018): "'",
        chr(0x2019): "'",
        chr(0x201A): "'",
        chr(0x201B): "'",
        chr(0x2032): "'",
        chr(0x02BC): "'",
        chr(0x201C): '"',
        chr(0x201D): '"',
        chr(0x201E): '"',
        chr(0x201F): '"',
        chr(0x2033): '"',
        chr(0x00AB): '"',
        chr(0x00BB): '"',
        chr(0x2010): "-",
        chr(0x2011): "-",
        chr(0x2012): "-",
        chr(0x2013): "-",
        chr(0x2014): "-",
        chr(0x2015): "-",
        chr(0x2212): "-",
        chr(0xFE58): "-",
        chr(0xFE63): "-",
        chr(0xFF0D): "-",
    }
)

_SOFT_HYPHEN = chr(0x00AD)
_WS_RE = re.compile(r"\s+")
_DEHYPHEN_LINE_RE = re.compile(rf"(?<=\w)(?:-|{re.escape(_SOFT_HYPHEN)})\r?\n\s*(?=\w)")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_extracted(value: Any) -> bool:
    """Every top-level field except null, empty string, and false counts as extracted."""
    return value is not None and value != "" and value is not False


def _values_equal(a: Any, b: Any) -> bool:
    """JSON-aware equality where booleans do not equal integers."""
    if isinstance(a, bool) != isinstance(b, bool):
        return False
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if math.isnan(a) or math.isnan(b):
            return False
        return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_values_equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_values_equal(a[k], b[k]) for k in a)
    return a == b


def _unify_chars(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    text = text.translate(_LIGATURE_MAP)
    text = text.translate(_QUOTE_DASH_MAP)
    return text


def _normalize_text(text: str) -> str:
    """Normalize text: NFKC, ligatures, quote/dash unification, de-hyphenate line breaks, collapse spaces."""
    text = _unify_chars(text)
    text = _DEHYPHEN_LINE_RE.sub("", text)
    text = text.replace(_SOFT_HYPHEN, "")
    return _WS_RE.sub(" ", text).strip()


def _normalize_fragment(text: str) -> tuple[str, bool]:
    """Normalize a single word or line fragment; also report whether it ended with a line-break hyphen."""
    unified = _unify_chars(text)
    stripped_right = unified.rstrip()
    ends_soft = stripped_right.endswith(_SOFT_HYPHEN)
    cleaned = unified.replace(_SOFT_HYPHEN, "")
    collapsed = _WS_RE.sub(" ", cleaned).strip()
    ends_hyphen = ends_soft or (len(collapsed) >= 2 and collapsed.endswith("-") and collapsed[-2].isalnum())
    if ends_soft and collapsed and collapsed[-1].isalnum():
        return collapsed, True
    return collapsed, ends_hyphen


def _find_best_match(haystack: str, needle: str) -> int:
    """Find needle in haystack, preferring an occurrence aligned on alphanumeric boundaries."""
    first = haystack.find(needle)
    if first == -1:
        return -1
    n = len(needle)
    h_len = len(haystack)
    pos = first
    while pos != -1:
        left_ok = pos == 0 or not (haystack[pos - 1].isalnum() and needle[0].isalnum())
        end = pos + n
        right_ok = end == h_len or not (haystack[end].isalnum() and needle[-1].isalnum())
        if left_ok and right_ok:
            return pos
        pos = haystack.find(needle, pos + 1)
    return first


def _resolve_path(file_path: str, source_root: Path) -> Path:
    p = Path(file_path)
    return p if p.is_absolute() else source_root / p


def provenance_tier(n_docs: int, n_pages: int, opt_in: bool = False) -> str:
    """Return 'full' when opt_in is set or corpus fits within LARGE_RUN; else 'light'."""
    if opt_in or (n_docs <= LARGE_RUN["docs"] and n_pages <= LARGE_RUN["pages"]):
        return "full"
    return "light"


def count_sources(source_root: str | Path) -> tuple[int, int]:
    """Count supported source files and pages recursively under source_root.

    Each PDF contributes its page count; every other supported file counts as one page.
    """
    root = Path(source_root)
    if not root.is_dir():
        return 0, 0
    docs = 0
    pages = 0
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        ext = path.suffix.lower()
        if ext not in SUPPORTED_EXTS:
            continue
        docs += 1
        if ext in PDF_EXTS:
            try:
                with pymupdf.open(path) as doc:
                    pages += len(doc)
            except Exception:
                pages += 1
        else:
            pages += 1
    return docs, pages


def _cell_to_str(value: Any) -> str:
    if value is None:
        return ""
    return str(value)


# Open pymupdf documents hold a file descriptor; cap them to stay under ulimit -n.
_MAX_OPEN_PDFS = 64


class _SourceCache:
    """Per-run in-memory cache of opened PDFs, spreadsheets, and text files."""

    def __init__(self) -> None:
        self._pdfs: OrderedDict[Path, pymupdf.Document] = OrderedDict()
        self._pdf_pages: dict[tuple[Path, int], tuple[pymupdf.Rect, list[tuple[Any, ...]]]] = {}
        self._xlsx: dict[Path, tuple[list[str], dict[str, tuple[list[Any], list[list[Any]]]]]] = {}
        self._csv: dict[Path, tuple[list[Any], list[list[Any]]]] = {}
        self._text: dict[Path, list[tuple[int, str]]] = {}

    def close(self) -> None:
        for doc in self._pdfs.values():
            try:
                doc.close()
            except Exception:
                pass
        self._pdfs.clear()
        self._pdf_pages.clear()

    def __enter__(self) -> _SourceCache:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def get_pdf(self, path: Path) -> pymupdf.Document:
        doc = self._pdfs.get(path)
        if doc is not None:
            self._pdfs.move_to_end(path)
            return doc
        doc = pymupdf.open(path)
        self._pdfs[path] = doc
        while len(self._pdfs) > _MAX_OPEN_PDFS:
            _old, evicted = self._pdfs.popitem(last=False)
            try:
                evicted.close()
            except Exception:
                pass
        return doc

    def get_pdf_page_words(self, path: Path, page_number: int) -> tuple[pymupdf.Rect, list[tuple[Any, ...]]]:
        key = (path, page_number)
        cached = self._pdf_pages.get(key)
        if cached is None:
            doc = self.get_pdf(path)
            page = doc[page_number - 1]
            cached = (page.rect, list(page.get_text("words")))
            self._pdf_pages[key] = cached
        return cached

    def get_xlsx(self, path: Path) -> tuple[list[str], dict[str, tuple[list[Any], list[list[Any]]]]]:
        cached = self._xlsx.get(path)
        if cached is None:
            wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
            try:
                sheet_names = list(wb.sheetnames)
                sheets: dict[str, tuple[list[Any], list[list[Any]]]] = {}
                for name in sheet_names:
                    ws = wb[name]
                    rows = [list(r) for r in ws.iter_rows(values_only=True)]
                    header = rows[0] if rows else []
                    data_rows = rows[1:] if len(rows) > 1 else []
                    sheets[name] = (header, data_rows)
                cached = (sheet_names, sheets)
                self._xlsx[path] = cached
            finally:
                wb.close()
        return cached

    def get_csv(self, path: Path) -> tuple[list[Any], list[list[Any]]]:
        cached = self._csv.get(path)
        if cached is None:
            with path.open("r", encoding="utf-8-sig", newline="") as f:
                rows = list(csv.reader(f))
            header = rows[0] if rows else []
            data_rows = rows[1:] if len(rows) > 1 else []
            cached = (header, data_rows)
            self._csv[path] = cached
        return cached

    def get_text_lines(self, path: Path) -> list[tuple[int, str]]:
        cached = self._text.get(path)
        if cached is None:
            raw = path.read_text(encoding="utf-8-sig")
            cached = list(enumerate(raw.splitlines(), start=1))
            self._text[path] = cached
        return cached


def _validate_locator(
    resolved: Path,
    raw_file_path: str,
    page_number: Any,
    table_locator: Any,
    cache: _SourceCache,
) -> tuple[str | None, dict[str, Any] | None]:
    """Validate file existence, supported type, and page/sheet/row locator.

    Returns (error_message, context_dict). error_message is None on success.
    """
    if not resolved.is_file():
        return f"source file not found: {raw_file_path}", None

    ext = resolved.suffix.lower()
    if ext not in SUPPORTED_EXTS:
        return f"unsupported source file type: {raw_file_path}", None

    if ext in PDF_EXTS:
        if not _is_int(page_number):
            return f"missing or invalid page_number {page_number!r} for {raw_file_path}", None
        try:
            doc = cache.get_pdf(resolved)
        except Exception as exc:
            return f"failed to open PDF {raw_file_path}: {exc}", None
        n_pages = len(doc)
        if page_number < 1 or page_number > n_pages:
            return f"page_number {page_number} out of range (1..{n_pages}) for {raw_file_path}", None
        return None, {"kind": "pdf", "page_number": page_number}

    if ext in XLSX_EXTS:
        if not isinstance(table_locator, dict):
            return f"missing or invalid table_locator for {raw_file_path}", None
        try:
            sheet_names, sheets = cache.get_xlsx(resolved)
        except Exception as exc:
            return f"failed to open workbook {raw_file_path}: {exc}", None
        if not sheet_names:
            return f"workbook has no sheets: {raw_file_path}", None
        sheet_name = table_locator.get("sheet_name")
        if sheet_name is None:
            sheet_name = sheet_names[0]
        elif not isinstance(sheet_name, str) or sheet_name not in sheets:
            return f"sheet {sheet_name!r} not found in {raw_file_path}", None
        row_index = table_locator.get("row_index")
        header, data_rows = sheets[sheet_name]
        if not data_rows:
            return f"sheet {sheet_name!r} in {raw_file_path} has no data rows", None
        if not _is_int(row_index) or row_index < 0 or row_index >= len(data_rows):
            return (
                f"row_index {row_index!r} out of range (0..{len(data_rows) - 1}) "
                f"in {raw_file_path} sheet {sheet_name!r}"
            ), None
        return None, {
            "kind": "tabular",
            "sheet_name": sheet_name,
            "row_index": row_index,
            "column": table_locator.get("column"),
            "header": header,
            "row": data_rows[row_index],
        }

    if ext in CSV_EXTS:
        if not isinstance(table_locator, dict):
            return f"missing or invalid table_locator for {raw_file_path}", None
        try:
            header, data_rows = cache.get_csv(resolved)
        except Exception as exc:
            return f"failed to read CSV {raw_file_path}: {exc}", None
        row_index = table_locator.get("row_index")
        if not data_rows:
            return f"CSV {raw_file_path} has no data rows", None
        if not _is_int(row_index) or row_index < 0 or row_index >= len(data_rows):
            return f"row_index {row_index!r} out of range (0..{len(data_rows) - 1}) in {raw_file_path}", None
        return None, {
            "kind": "tabular",
            "sheet_name": None,
            "row_index": row_index,
            "column": table_locator.get("column"),
            "header": header,
            "row": data_rows[row_index],
        }

    # Text file (.txt, .md, .html, .xml, .tex)
    try:
        cache.get_text_lines(resolved)
    except Exception as exc:
        return f"failed to read text file {raw_file_path}: {exc}", None
    return None, {"kind": "text"}


_HYPHEN_MARK = "\x00"


def _find_mixed_hyphen_match(stream: str, needle: str) -> tuple[int, int] | None:
    """Match needle against a stream where line-break hyphens are encoded as _HYPHEN_MARK."""
    if _HYPHEN_MARK not in stream or _HYPHEN_MARK in needle:
        return None
    parts: list[str] = []
    for i, ch in enumerate(needle):
        if ch == "-":
            parts.append(f"[-{_HYPHEN_MARK}]")
        else:
            if i > 0 and ch.isalnum() and needle[i - 1].isalnum():
                parts.append(f"{_HYPHEN_MARK}?")
            parts.append(re.escape(ch))
    pattern = re.compile("".join(parts))
    first_span: tuple[int, int] | None = None
    s_len = len(stream)
    for m in pattern.finditer(stream):
        start, end = m.span()
        if first_span is None:
            first_span = (start, end)
        left_ok = start == 0 or not (stream[start - 1].isalnum() and needle[0].isalnum())
        right_ok = end == s_len or not (stream[end].isalnum() and needle[-1].isalnum())
        if left_ok and right_ok:
            return start, end
    return first_span


def _build_pdf_stream(
    words: list[tuple[Any, ...]],
    mode: str,
) -> tuple[str, list[tuple[float, float, float, float] | None]]:
    """Build a normalized character stream and per-character word rect map from PDF words.

    mode:
      - "dehyphen": strip trailing hyphen at line break and join without space
      - "keep_hyphen": keep trailing hyphen at line break and join without space
      - "marked_hyphen": replace trailing hyphen at line break with _HYPHEN_MARK
      - "space": always join words with a space
    """
    items: list[tuple[str, bool, tuple[float, float, float, float], int, int]] = []
    for x0, y0, x1, y1, raw_word, block_no, line_no, _word_no in words:
        norm, ends_hyphen = _normalize_fragment(str(raw_word))
        if not norm:
            continue
        items.append((norm, ends_hyphen, (float(x0), float(y0), float(x1), float(y1)), int(block_no), int(line_no)))

    chars: list[str] = []
    char_rects: list[tuple[float, float, float, float] | None] = []
    n_items = len(items)
    for idx, (text, ends_hyphen, rect, block_no, line_no) in enumerate(items):
        is_hyphen_break = False
        if idx + 1 < n_items and ends_hyphen:
            next_text, _, _, next_block, next_line = items[idx + 1]
            if (block_no, line_no) != (next_block, next_line) and next_text and next_text[0].isalnum():
                is_hyphen_break = True

        if is_hyphen_break and mode == "dehyphen" and text.endswith("-"):
            emitted = text[:-1]
        elif is_hyphen_break and mode == "marked_hyphen":
            emitted = (text[:-1] if text.endswith("-") else text) + _HYPHEN_MARK
        else:
            emitted = text

        for ch in emitted:
            chars.append(ch)
            char_rects.append(rect)

        if idx + 1 < n_items:
            if is_hyphen_break and mode in ("dehyphen", "keep_hyphen", "marked_hyphen"):
                continue
            chars.append(" ")
            char_rects.append(None)

    return "".join(chars), char_rects


def _rects_to_box(
    matched_rects: list[tuple[float, float, float, float]],
    px0: float,
    py0: float,
    pw: float,
    ph: float,
) -> dict[str, float]:
    ux0 = min(r[0] for r in matched_rects)
    uy0 = min(r[1] for r in matched_rects)
    ux1 = max(r[2] for r in matched_rects)
    uy1 = max(r[3] for r in matched_rects)

    nx0 = max(0.0, min(1.0, (ux0 - px0) / pw))
    ny0 = max(0.0, min(1.0, (uy0 - py0) / ph))
    nx1 = max(0.0, min(1.0, (ux1 - px0) / pw))
    ny1 = max(0.0, min(1.0, (uy1 - py0) / ph))

    x = round(nx0, 6)
    y = round(ny0, 6)
    width = round(max(0.0, min(1.0, nx1) - x), 6)
    height = round(max(0.0, min(1.0, ny1) - y), 6)
    return {"x": x, "y": y, "width": width, "height": height}


def _match_pdf(
    resolved: Path,
    page_number: int,
    norm_target: str,
    cache: _SourceCache,
) -> dict[str, float] | None:
    page_rect, words = cache.get_pdf_page_words(resolved, page_number)
    pw = float(page_rect.width)
    ph = float(page_rect.height)
    if pw <= 0.0 or ph <= 0.0:
        return None
    px0 = float(page_rect.x0)
    py0 = float(page_rect.y0)

    for mode in ("dehyphen", "keep_hyphen", "space"):
        stream, char_rects = _build_pdf_stream(words, mode)
        pos = _find_best_match(stream, norm_target)
        if pos == -1:
            continue
        matched_rects = [r for r in char_rects[pos : pos + len(norm_target)] if r is not None]
        if matched_rects:
            return _rects_to_box(matched_rects, px0, py0, pw, ph)

    stream, char_rects = _build_pdf_stream(words, "marked_hyphen")
    span = _find_mixed_hyphen_match(stream, norm_target)
    if span is not None:
        matched_rects = [r for r in char_rects[span[0] : span[1]] if r is not None]
        if matched_rects:
            return _rects_to_box(matched_rects, px0, py0, pw, ph)

    return None


def _resolve_header_columns(header: list[Any], col_name: str) -> list[int]:
    raw_matches = [i for i, h in enumerate(header) if h is not None and str(h) == col_name]
    if raw_matches:
        return raw_matches
    norm_col = _normalize_text(col_name)
    if not norm_col:
        return []
    return [i for i, h in enumerate(header) if h is not None and _normalize_text(str(h)) == norm_col]


def _match_tabular(
    ctx: dict[str, Any],
    field_name: str,
    norm_target: str,
) -> dict[str, Any] | None:
    header: list[Any] = ctx["header"]
    row: list[Any] = ctx["row"]
    sheet_name: str | None = ctx["sheet_name"]
    row_index: int = ctx["row_index"]
    locator_col = ctx["column"]

    requested_col = str(locator_col) if locator_col is not None else field_name
    col_indices = _resolve_header_columns(header, requested_col)

    if col_indices:
        for col_idx in col_indices:
            val = row[col_idx] if col_idx < len(row) else None
            if _normalize_text(_cell_to_str(val)) == norm_target:
                resolved_col = str(header[col_idx]) if header[col_idx] is not None else requested_col
                return {"sheet_name": sheet_name, "row_index": row_index, "column": resolved_col}
        return None

    # No column resolved: any cell in the row may match.
    for col_idx, val in enumerate(row):
        if _normalize_text(_cell_to_str(val)) == norm_target:
            if col_idx < len(header) and header[col_idx] is not None:
                resolved_col = str(header[col_idx])
            else:
                resolved_col = str(col_idx)
            return {"sheet_name": sheet_name, "row_index": row_index, "column": resolved_col}
    return None


def _build_text_stream(
    lines: list[tuple[int, str]],
    mode: str,
) -> tuple[str, list[int | None]]:
    """Build a normalized full-file stream and per-character 1-based line map."""
    items: list[tuple[str, bool, int]] = []
    for line_no, raw_line in lines:
        norm, ends_hyphen = _normalize_fragment(raw_line)
        if not norm:
            continue
        items.append((norm, ends_hyphen, line_no))

    chars: list[str] = []
    char_lines: list[int | None] = []
    n_items = len(items)
    for idx, (text, ends_hyphen, line_no) in enumerate(items):
        is_hyphen_break = False
        if idx + 1 < n_items and ends_hyphen:
            next_text, _, next_line_no = items[idx + 1]
            if next_line_no == line_no + 1 and next_text and next_text[0].isalnum():
                is_hyphen_break = True

        if is_hyphen_break and mode == "dehyphen" and text.endswith("-"):
            emitted = text[:-1]
        elif is_hyphen_break and mode == "marked_hyphen":
            emitted = (text[:-1] if text.endswith("-") else text) + _HYPHEN_MARK
        else:
            emitted = text

        for ch in emitted:
            chars.append(ch)
            char_lines.append(line_no)

        if idx + 1 < n_items:
            if is_hyphen_break and mode in ("dehyphen", "keep_hyphen", "marked_hyphen"):
                continue
            chars.append(" ")
            char_lines.append(None)

    return "".join(chars), char_lines


def _match_text(resolved: Path, norm_target: str, cache: _SourceCache) -> int | None:
    lines = cache.get_text_lines(resolved)
    for mode in ("dehyphen", "keep_hyphen", "space"):
        stream, char_lines = _build_text_stream(lines, mode)
        pos = _find_best_match(stream, norm_target)
        if pos == -1:
            continue
        for line_no in char_lines[pos : pos + len(norm_target)]:
            if line_no is not None:
                return line_no

    stream, char_lines = _build_text_stream(lines, "marked_hyphen")
    span = _find_mixed_hyphen_match(stream, norm_target)
    if span is not None:
        for line_no in char_lines[span[0] : span[1]]:
            if line_no is not None:
                return line_no
    return None


def _resolve_field_locator(
    entry: dict[str, Any],
    rec_fp: str,
    rec_resolved: Path,
    rec_page: Any,
    rec_tl: Any,
    source_root: Path,
) -> tuple[str | None, Path | None, Any, Any]:
    """Apply inheritance: a field inherits record file_path/page_number/table_locator
    unless it names a different file_path, in which case it inherits none of them."""
    entry_fp = entry.get("file_path")
    if entry_fp is not None:
        if not isinstance(entry_fp, str) or not entry_fp.strip():
            return None, None, None, None
        entry_resolved = _resolve_path(entry_fp, source_root)
        different_file = entry_resolved.resolve() != rec_resolved.resolve()
    else:
        entry_resolved = rec_resolved
        different_file = False

    if different_file:
        return entry_fp, entry_resolved, entry.get("page_number"), entry.get("table_locator")

    eff_fp = entry_fp if entry_fp is not None else rec_fp
    eff_page = entry["page_number"] if ("page_number" in entry and entry["page_number"] is not None) else rec_page

    entry_tl = entry.get("table_locator")
    if isinstance(rec_tl, dict) and isinstance(entry_tl, dict):
        eff_tl: Any = {**rec_tl, **{k: v for k, v in entry_tl.items() if v is not None}}
    elif entry_tl is not None:
        eff_tl = entry_tl
    else:
        eff_tl = rec_tl

    return eff_fp, entry_resolved, eff_page, eff_tl


def _verify_single_field(
    record: dict[str, Any],
    field_name: str,
    entry: Any,
    rec_fp: str,
    rec_resolved: Path,
    rec_page: Any,
    rec_tl: Any,
    source_root: Path,
    cache: _SourceCache,
) -> str | None:
    """Verify one field provenance entry in-place (enriches box/cell/line). Returns error reason or None."""
    if not isinstance(entry, dict):
        return f"field {field_name!r}: provenance entry must be an object"

    if "normalized" in entry and entry["normalized"] is not None:
        if field_name not in record or not _values_equal(entry["normalized"], record[field_name]):
            return (
                f"field {field_name!r}: normalized value {entry['normalized']!r} "
                f"does not match top-level value {record.get(field_name)!r}"
            )

    raw_target = entry.get("target_text")
    if not isinstance(raw_target, str):
        return f"field {field_name!r}: missing or non-string target_text"
    norm_target = _normalize_text(raw_target)
    if not norm_target:
        return f"field {field_name!r}: empty target_text"

    eff_fp, eff_resolved, eff_page, eff_tl = _resolve_field_locator(
        entry, rec_fp, rec_resolved, rec_page, rec_tl, source_root
    )
    if eff_fp is None or eff_resolved is None:
        return f"field {field_name!r}: invalid file_path"

    loc_err, ctx = _validate_locator(eff_resolved, eff_fp, eff_page, eff_tl, cache)
    if loc_err is not None or ctx is None:
        return f"field {field_name!r}: {loc_err}"

    kind = ctx["kind"]
    if kind == "pdf":
        box = _match_pdf(eff_resolved, ctx["page_number"], norm_target, cache)
        if box is None:
            return (
                f"field {field_name!r}: target_text not found on page {ctx['page_number']} of {eff_fp}"
            )
        entry["box"] = box
        return None

    if kind == "tabular":
        cell = _match_tabular(ctx, field_name, norm_target)
        if cell is None:
            return (
                f"field {field_name!r}: target_text not matched in {eff_fp} "
                f"(sheet={ctx['sheet_name']!r}, row_index={ctx['row_index']})"
            )
        entry["cell"] = cell
        return None

    # Text file
    line_no = _match_text(eff_resolved, norm_target, cache)
    if line_no is None:
        return f"field {field_name!r}: target_text not found in {eff_fp}"
    entry["line"] = line_no
    return None


def _verify_indexed_records(
    indexed_records: list[tuple[int, Any]],
    source_root: Path,
    tier: str = "full",
    schema_fields: frozenset[str] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if tier not in ("auto", "light", "full"):
        raise ValueError(f"unsupported tier: {tier!r}")

    docs, pages = count_sources(source_root)
    effective_tier = provenance_tier(docs, pages) if tier == "auto" else tier
    verified: list[dict[str, Any]] = []
    rejected = 0
    testable = 0
    grounded_fields = 0
    ungrounded_field_counts: dict[str, int] = {}
    failures: list[dict[str, Any]] = []

    with _SourceCache() as cache:
        for index, raw_record in indexed_records:
            if not isinstance(raw_record, dict):
                rejected += 1
                failures.append({"index": index, "reason": "record must be a JSON object"})
                continue

            record = copy.deepcopy(raw_record)
            prov = record.get(PROVENANCE_KEY)
            if not isinstance(prov, dict):
                rejected += 1
                failures.append({"index": index, "reason": "missing or invalid provenance object"})
                continue

            if schema_fields is not None:
                extra = set(record) - (schema_fields | {PROVENANCE_KEY})
                if extra:
                    rejected += 1
                    failures.append(
                        {
                            "index": index,
                            "reason": f"keys outside schema: {sorted(extra)} (schema fields only)",
                        }
                    )
                    continue

            rec_fp = prov.get("file_path")
            if not isinstance(rec_fp, str) or not rec_fp.strip():
                rejected += 1
                failures.append({"index": index, "reason": "missing provenance.file_path"})
                continue

            rec_resolved = _resolve_path(rec_fp, source_root)
            rec_page = prov.get("page_number")
            rec_tl = prov.get("table_locator")

            rec_err, _ = _validate_locator(rec_resolved, rec_fp, rec_page, rec_tl, cache)
            if rec_err is not None:
                rejected += 1
                failures.append({"index": index, "reason": rec_err})
                continue

            if effective_tier == "light":
                verified.append(record)
                continue

            raw_fields = prov.get("fields")
            if raw_fields is None:
                fields_map: dict[str, Any] = {}
            elif isinstance(raw_fields, dict):
                fields_map = raw_fields
            else:
                rejected += 1
                failures.append({"index": index, "reason": "provenance.fields must be an object"})
                continue

            field_errors: list[str] = []
            for field_name, entry in fields_map.items():
                err = _verify_single_field(
                    record,
                    field_name,
                    entry,
                    rec_fp,
                    rec_resolved,
                    rec_page,
                    rec_tl,
                    source_root,
                    cache,
                )
                if err is not None:
                    field_errors.append(err)

            if field_errors:
                rejected += 1
                failures.append({"index": index, "reason": "; ".join(field_errors)})
                continue

            verified.append(record)
            n_grounded = len(fields_map)
            grounded_fields += n_grounded
            if n_grounded > 0:
                testable += 1

            for key, value in record.items():
                if key == PROVENANCE_KEY:
                    continue
                if _is_extracted(value) and key not in fields_map:
                    ungrounded_field_counts[key] = ungrounded_field_counts.get(key, 0) + 1

    summary = {
        "tier": effective_tier,
        "docs": docs,
        "pages": pages,
        "total": len(indexed_records),
        "verified": len(verified),
        "rejected": rejected,
        "testable": testable,
        "grounded_fields": grounded_fields,
        "ungrounded_field_counts": ungrounded_field_counts,
        "failures": failures,
    }
    return verified, summary


def verify_records(
    records: Iterable[dict[str, Any]],
    source_root: str | Path,
    tier: str = "full",
    schema_fields: frozenset[str] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Verify extracted records against source documents under source_root.

    Returns (verified_records, summary).
    """
    indexed = list(enumerate(records, start=1))
    return _verify_indexed_records(indexed, Path(source_root), tier=tier, schema_fields=schema_fields)


def load_schema_fields(path: str | Path) -> frozenset[str]:
    """Field names from a JSON array of names or a JSON Schema object's `properties` keys."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"cannot read schema {path}: {exc}") from exc
    if isinstance(data, list) and all(isinstance(x, str) for x in data):
        return frozenset(data)
    if isinstance(data, dict) and isinstance(data.get("properties"), dict):
        return frozenset(data["properties"])
    raise ValueError(f"schema {path} is neither a JSON array of field names nor a JSON Schema with properties")


def _read_jsonl(path: Path) -> list[tuple[int, Any]]:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ValueError(f"cannot read records file {path}: {exc}") from exc

    rows: list[tuple[int, Any]] = []
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        if not raw_line.strip():
            continue
        try:
            rows.append((line_no, json.loads(raw_line)))
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON on line {line_no} of {path}: {exc}") from exc
    return rows


def _write_jsonl(path: Path, records: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = "".join(json.dumps(rec, ensure_ascii=False) + "\n" for rec in records)
    path.write_text(payload, encoding="utf-8")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="verify_provenance.py",
        description="Verify extracted JSONL records against their source documents.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    tier_p = subparsers.add_parser(
        "tier",
        help="Report corpus size and provenance tier from LARGE_RUN.",
    )
    tier_p.add_argument("--source-root", required=True, type=Path, help="Root directory of source documents.")
    tier_p.add_argument(
        "--opt-in",
        action="store_true",
        help="Opt in to full per-field verification even above LARGE_RUN.",
    )

    verify_p = subparsers.add_parser("verify", help="Verify extracted records against source files.")
    verify_p.add_argument("--records", required=True, type=Path, help="Input JSONL file of extracted records.")
    verify_p.add_argument("--source-root", required=True, type=Path, help="Root directory of source documents.")
    verify_p.add_argument("--out", required=True, type=Path, help="Output JSONL file for verified records.")
    verify_p.add_argument(
        "--tier",
        choices=("auto", "light", "full"),
        default="auto",
        help="Verification tier (auto, light, or full; default: auto via LARGE_RUN).",
    )
    verify_p.add_argument(
        "--schema",
        type=Path,
        default=None,
        help="JSON array of field names or JSON Schema; records may carry only these keys plus provenance.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.command == "tier":
        if not args.source_root.is_dir():
            print(f"error: source root directory not found: {args.source_root}", file=sys.stderr)
            return 2
        docs, pages = count_sources(args.source_root)
        payload = {
            "tier": provenance_tier(docs, pages, opt_in=args.opt_in),
            "docs": docs,
            "pages": pages,
            "thresholds": dict(LARGE_RUN),
        }
        print(json.dumps(payload, ensure_ascii=False))
        return 0

    if args.command == "verify":
        if not args.records.is_file():
            print(f"error: records file not found: {args.records}", file=sys.stderr)
            return 2
        if not args.source_root.is_dir():
            print(f"error: source root directory not found: {args.source_root}", file=sys.stderr)
            return 2
        try:
            indexed_records = _read_jsonl(args.records)
            schema_fields = load_schema_fields(args.schema) if args.schema else None
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2

        verified, summary = _verify_indexed_records(
            indexed_records, args.source_root, tier=args.tier, schema_fields=schema_fields
        )
        try:
            _write_jsonl(args.out, verified)
        except OSError as exc:
            print(f"error: cannot write output file {args.out}: {exc}", file=sys.stderr)
            return 2

        print(json.dumps(summary, ensure_ascii=False))
        if summary["rejected"] == 0 and not summary["ungrounded_field_counts"]:
            return 0
        return 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
