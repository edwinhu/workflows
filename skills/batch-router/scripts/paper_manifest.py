#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pymupdf", "openpyxl"]
# ///
"""Break a paper (PDF) or a paper directory (PDFs plus supplements) into a manifest for extraction.

Design adapted from Google's Scientific Literature plugin (Apache-2.0).

Usage:
  paper_manifest.py INPUT [--out DIR] [--page-dpi 100] [--figure-dpi 200]

INPUT is a PDF, a single supplement file, or a directory. DIR defaults to <INPUT dir>/processed
(INPUT/processed for a directory) and is never walked, so a re-run gives the same manifest. Nothing
under INPUT is modified, renamed or deleted; every output is written inside DIR.

Outputs in DIR:
  manifest.json            {schema, input_root, pdfs, supplements, images, skipped}; each `source` is
                           relative to the input root (INPUT's parent for a file), output names are
                           relative to DIR
  <stem>.txt               page-marked text with <TABLE ...> and <FIGURE .../> tags in reading order
  <stem>_page<N>.png       full-page render at --page-dpi
  <stem>_p<N>_f<K>.png     raster figure crop at --figure-dpi (images under 50 pt a side are skipped)
  <name>.parsed.txt        text of a .docx/.tex/.txt/.md supplement
  unpacked/<stem>/         members of a .zip supplement, processed like top-level files

Every box is {x, y, width, height} in [0, 1], top-left origin, relative to page.rect (rotation
applied), rounded to 6 places; page_number is 1-based.

Exit codes: 0 everything processed, 1 a PDF errored or nothing was processable, 2 usage error.
"""

import argparse
import csv
import datetime as dt
import json
import math
import os
import sys
import zipfile
from pathlib import Path, PurePosixPath
from xml.etree import ElementTree as ET

import pymupdf

SCHEMA = "paper-manifest/1"
MIN_FIGURE_PT = 50
SAMPLE_ROWS = 3
MAX_ZIP_DEPTH = 3
MAX_UNPACK_BYTES = 2 * 1024**3  # per archive; a zip bomb stops here
MAX_DOCX_BYTES = 100 * 1024**2  # a .docx above this is refused before it is opened
TABLE_EXTS = {".xlsx", ".xlsm", ".csv", ".tsv"}
TEXT_EXTS = {".docx", ".tex", ".txt", ".md"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".gif"}
W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


# ---------------------------------------------------------------- geometry


def _page_rect(page: pymupdf.Page, bbox) -> pymupdf.Rect:
    """Extraction bbox -> page.rect space. Extraction is unrotated; page.rect and clip are rotated."""
    r = pymupdf.Rect(bbox) * page.rotation_matrix
    r.normalize()
    return r


def _box(r: pymupdf.Rect, page_rect: pymupdf.Rect) -> dict[str, float]:
    def clip(v: float) -> float:
        return max(0.0, min(1.0, v))

    w, h = page_rect.width, page_rect.height
    x0, x1 = clip((r.x0 - page_rect.x0) / w), clip((r.x1 - page_rect.x0) / w)
    y0, y1 = clip((r.y0 - page_rect.y0) / h), clip((r.y1 - page_rect.y0) / h)
    x, y = round(x0, 6), round(y0, 6)
    return {
        "x": x,
        "y": y,
        "width": round(max(0.0, x1 - x), 6),
        "height": round(max(0.0, y1 - y), 6),
    }


def _mostly_inside(block: pymupdf.Rect, region: pymupdf.Rect) -> bool:
    area = block.get_area()
    if area <= 0:
        cx, cy = (block.x0 + block.x1) / 2, (block.y0 + block.y1) / 2
        return region.contains(pymupdf.Point(cx, cy))
    inter = pymupdf.Rect(block) & region
    return not inter.is_empty and inter.get_area() >= 0.5 * area


def _clean_rows(raw: list[list]) -> list[list[str]]:
    """None -> "", whitespace collapsed; all-empty rows and columns dropped."""
    rows = [[" ".join(str(c).split()) if c is not None else "" for c in row] for row in raw]
    rows = [row for row in rows if any(row)]
    if not rows:
        return []
    ncols = max(len(row) for row in rows)
    rows = [row + [""] * (ncols - len(row)) for row in rows]
    keep = [j for j in range(ncols) if any(row[j] for row in rows)]
    return [[row[j] for j in keep] for row in rows]


# ---------------------------------------------------------------- tabular supplements


def _blank(row) -> bool:
    return all(v is None or str(v).strip() == "" for v in row)


def _jsonable(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return v if math.isfinite(v) else str(v)
    if isinstance(v, (dt.datetime, dt.date, dt.time)):
        return v.isoformat()
    return str(v)


def _headers(row) -> list[str]:
    cells = list(row)
    while cells and (cells[-1] is None or str(cells[-1]).strip() == ""):
        cells.pop()
    headers, seen = [], {}
    for j, v in enumerate(cells, start=1):
        name = str(v).strip() if v is not None and str(v).strip() else f"column_{j}"
        seen[name] = seen.get(name, 0) + 1
        headers.append(name if seen[name] == 1 else f"{name}_{seen[name]}")
    return headers


def _summarize_sheet(rows, sheet_name: str | None) -> dict:
    """rows: iterable of (1-based sheet row, values). Header = first non-empty row."""
    header_idx, headers, total, samples = None, [], 0, []
    for idx, row in rows:
        if _blank(row):
            continue
        if header_idx is None:
            header_idx, headers = idx, _headers(row)
            continue
        total += 1
        if len(samples) < SAMPLE_ROWS:
            rec = {}
            for j, v in enumerate(row):
                if j < len(headers):
                    rec[headers[j]] = _jsonable(v)
                elif not (v is None or str(v).strip() == ""):
                    rec[f"column_{j + 1}"] = _jsonable(v)
            rec["_row_index"] = idx
            samples.append(rec)
    return {
        "sheet_name": sheet_name,
        "header_row_index": header_idx,
        "headers": headers,
        "total_rows": total,
        "sample_rows": samples,
    }


def _xlsx_sheets(path: Path) -> list[dict]:
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        return [
            _summarize_sheet(enumerate(ws.iter_rows(values_only=True), start=1), ws.title)
            for ws in wb.worksheets
        ]
    finally:
        wb.close()


def _csv_sheets(path: Path) -> list[dict]:
    csv.field_size_limit(min(sys.maxsize, 2**31 - 1))
    delimiter = "\t" if path.suffix.lower() == ".tsv" else ","
    with open(path, encoding="utf-8-sig", errors="replace", newline="") as fh:
        reader = csv.reader(fh, delimiter=delimiter)
        return [_summarize_sheet(enumerate(reader, start=1), None)]


# ---------------------------------------------------------------- text supplements


def _docx_paragraph(p: ET.Element) -> str:
    parts = []
    for el in p.iter():
        if el.tag == W_NS + "t":
            parts.append(el.text or "")
        elif el.tag == W_NS + "tab":
            parts.append("\t")
        elif el.tag in (W_NS + "br", W_NS + "cr"):
            parts.append("\n")
    return "".join(parts)


def _docx_blocks(el: ET.Element, lines: list[str]) -> None:
    """Paragraphs and table rows in document order; a row's cells are ' | '-joined."""
    for child in el:
        if child.tag == W_NS + "p":
            lines.append(_docx_paragraph(child))
        elif child.tag == W_NS + "tbl":
            for tr in child.findall(W_NS + "tr"):
                cells = [
                    " ".join(_docx_paragraph(p) for p in tc.iter(W_NS + "p")).strip()
                    for tc in tr.findall(W_NS + "tc")
                ]
                lines.append(" | ".join(cells))
        elif child.tag == W_NS + "sdt":
            content = child.find(W_NS + "sdtContent")
            if content is not None:
                _docx_blocks(content, lines)


def _docx_text(path: Path) -> str:
    with zipfile.ZipFile(path) as z:
        root = ET.fromstring(z.read("word/document.xml"))
    body = root.find(W_NS + "body")
    lines: list[str] = []
    if body is not None:
        _docx_blocks(body, lines)
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------- builder


class Builder:
    def __init__(self, input_root: Path, out: Path, page_dpi: int, figure_dpi: int):
        self.input_root = input_root
        self.out = out
        self.page_dpi = page_dpi
        self.figure_dpi = figure_dpi
        self.pdfs: list[dict] = []
        self.supplements: list[dict] = []
        self.images: list[dict] = []
        self.skipped: list[dict] = []
        self._claimed: dict[str, set[str]] = {}

    def _claim(self, kind: str, base: str) -> str:
        """A per-kind unique output name, so two inputs never overwrite each other's outputs."""
        taken = self._claimed.setdefault(kind, set())
        name, n = base, 1
        while name in taken:
            n += 1
            name = f"{base}-{n}"
        taken.add(name)
        return name

    def source(self, path: Path) -> str:
        return Path(os.path.relpath(path, self.input_root)).as_posix()

    def process(self, path: Path, depth: int = 0) -> None:
        src = self.source(path)
        ext = path.suffix.lower()
        if ext == ".pdf":
            self.pdfs.append(self._pdf(path, src))
        elif ext in TABLE_EXTS:
            try:
                sheets = _xlsx_sheets(path) if ext in {".xlsx", ".xlsm"} else _csv_sheets(path)
            except Exception as e:  # noqa: BLE001 — one bad input must not abort the manifest
                self.skipped.append({"source": src, "reason": f"unreadable {ext}: {_err(e)}"})
                return
            self.supplements.append({"source": src, "kind": "table", "sheets": sheets})
        elif ext in TEXT_EXTS:
            try:
                if ext == ".docx":
                    size = path.stat().st_size
                    if size > MAX_DOCX_BYTES:
                        self.skipped.append({
                            "source": src,
                            "reason": f".docx too large: {size} bytes exceeds the "
                                      f"{MAX_DOCX_BYTES // 1024**2} MB cap; not parsed",
                        })
                        return
                    text = _docx_text(path)
                else:
                    text = path.read_text(encoding="utf-8", errors="replace")
            except Exception as e:  # noqa: BLE001 — one bad input must not abort the manifest
                self.skipped.append({"source": src, "reason": f"unreadable {ext}: {_err(e)}"})
                return
            parsed = self._claim("parsed", f"{path.name}.parsed.txt")
            (self.out / parsed).write_text(text, encoding="utf-8")
            self.supplements.append(
                {"source": src, "kind": "text", "parsed_file": parsed, "chars": len(text)}
            )
        elif ext == ".zip":
            self._zip(path, src, depth)
        elif ext in IMAGE_EXTS:
            self.images.append({"source": src})
        else:
            kind = ext or "(no extension)"
            self.skipped.append({"source": src, "reason": f"unsupported file type {kind}"})

    # ------------------------------------------------------------ zip

    def _zip(self, path: Path, src: str, depth: int) -> None:
        if depth >= MAX_ZIP_DEPTH:
            self.skipped.append({"source": src, "reason": f"zip nested deeper than {MAX_ZIP_DEPTH}"})
            return
        dest = self.out / "unpacked" / self._claim("unpacked", path.stem)
        dest_real = Path(os.path.realpath(dest))
        budget = MAX_UNPACK_BYTES
        extracted: list[Path] = []
        try:
            with zipfile.ZipFile(path) as z:
                for info in z.infolist():
                    if info.is_dir():
                        continue
                    name = info.filename
                    target, refuse = _member_target(name, dest_real)
                    if refuse is None and info.file_size > budget:
                        refuse = "member exceeds the archive's unpack budget"
                    if refuse:
                        self.skipped.append({"source": src, "member": name, "reason": refuse})
                        continue
                    try:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with z.open(info) as fin, open(target, "wb") as fout:
                            budget -= _copy_capped(fin, fout, budget)
                    except Exception as e:  # noqa: BLE001 — one bad input must not abort the manifest
                        target.unlink(missing_ok=True)
                        reason = f"member not extracted: {_err(e)}"
                        self.skipped.append({"source": src, "member": name, "reason": reason})
                        continue
                    extracted.append(target)
        except (zipfile.BadZipFile, OSError) as e:
            self.skipped.append({"source": src, "reason": f"unreadable .zip: {_err(e)}"})
        for member in dict.fromkeys(extracted):  # a repeated member name is processed once
            self.process(member, depth + 1)

    # ------------------------------------------------------------ pdf

    def _pdf(self, path: Path, src: str) -> dict:
        try:
            with open(path, "rb") as fh:
                head = fh.read(1024)
        except OSError as e:
            return {"source": src, "error": f"unreadable file: {_err(e)}"}
        if b"%PDF-" not in head:
            return {"source": src, "error": "not a PDF: no %PDF- header in the first 1024 bytes"}
        stem = self._claim("pdf", path.stem)
        written: list[Path] = []
        try:
            doc = pymupdf.open(path, filetype="pdf")
        except Exception as e:  # noqa: BLE001 — one bad input must not abort the manifest
            return {"source": src, "error": f"unreadable PDF: {_err(e)}"}
        try:
            if doc.needs_pass:
                return {"source": src, "error": "encrypted PDF: password required"}
            if doc.page_count == 0:
                return {"source": src, "error": "PDF has no pages"}
            entry = {
                "source": src,
                "text_file": f"{stem}.txt",
                "num_pages": doc.page_count,
                "pages": [],
                "tables": [],
                "figures": [],
            }
            chunks = []
            for page in doc:
                try:
                    chunks.append(self._page(page, stem, entry, written))
                except Exception as e:
                    raise RuntimeError(f"page {page.number + 1}: {_err(e)}") from e
            text_path = self.out / entry["text_file"]
            text_path.write_text("\n".join(chunks), encoding="utf-8")
            written.append(text_path)
            return entry
        except Exception as e:  # noqa: BLE001 — one bad input must not abort the manifest
            for p in written:
                p.unlink(missing_ok=True)
            return {"source": src, "error": _err(e)}
        finally:
            doc.close()

    def _page(self, page: pymupdf.Page, stem: str, entry: dict, written: list[Path]) -> str:
        n = page.number + 1
        rect = page.rect

        render = f"{stem}_page{n}.png"
        page.get_pixmap(dpi=self.page_dpi).save(self.out / render)
        written.append(self.out / render)
        entry["pages"].append(
            {
                "page_number": n,
                "width_pt": round(rect.width, 3),
                "height_pt": round(rect.height, 3),
                "render": render,
            }
        )

        items: list[tuple[float, float, str]] = []

        tables = []
        for t in page.find_tables().tables:
            rows = _clean_rows(t.extract())
            if rows:
                tables.append((_page_rect(page, t.bbox), rows))
        tables.sort(key=lambda tr: (tr[0].y0, tr[0].x0))
        for k, (r, rows) in enumerate(tables, start=1):
            tid = f"{stem}_p{n}_t{k}"
            box = _box(r, rect)
            entry["tables"].append(
                {
                    "id": tid,
                    "page_number": n,
                    "box": box,
                    "n_rows": len(rows),
                    "n_cols": len(rows[0]),
                    "rows": rows,
                }
            )
            body = "\n".join("|".join(row) for row in rows)
            tag = f"<TABLE id=\"{tid}\" page=\"{n}\" box='{json.dumps(box)}'>\n{body}\n</TABLE>"
            items.append((r.y0, r.x0, tag))

        figures, seen = [], set()
        for info in page.get_image_info():
            raw = pymupdf.Rect(info["bbox"])
            if raw.is_empty or raw.is_infinite:
                continue
            r = _page_rect(page, raw) & rect
            if r.is_empty or r.width < MIN_FIGURE_PT or r.height < MIN_FIGURE_PT:
                continue
            key = tuple(round(v, 2) for v in r)
            if key not in seen:
                seen.add(key)
                figures.append(r)
        figures.sort(key=lambda r: (r.y0, r.x0))
        for k, r in enumerate(figures, start=1):
            fid = f"{stem}_p{n}_f{k}"
            file = f"{fid}.png"
            page.get_pixmap(dpi=self.figure_dpi, clip=r).save(self.out / file)
            written.append(self.out / file)
            box = _box(r, rect)
            entry["figures"].append({"id": fid, "page_number": n, "box": box, "file": file})
            items.append(
                (r.y0, r.x0, f"<FIGURE id=\"{fid}\" page=\"{n}\" file=\"{file}\" box='{json.dumps(box)}'/>")
            )

        table_rects = [r for r, _ in tables]
        for b in page.get_text("blocks"):
            if b[6] != 0:
                continue
            text = b[4].strip()
            if not text:
                continue
            r = _page_rect(page, b[:4])
            if any(_mostly_inside(r, tr) for tr in table_rects):
                continue
            items.append((r.y0, r.x0, text))

        items.sort(key=lambda it: (it[0], it[1]))
        body = "\n".join(text for _, _, text in items)
        return f"--- PAGE {n} START ---\n{body}\n--- PAGE {n} END ---\n"

    def manifest(self) -> dict:
        return {
            "schema": SCHEMA,
            "input_root": str(self.input_root),
            "pdfs": self.pdfs,
            "supplements": self.supplements,
            "images": self.images,
            "skipped": self.skipped,
        }


# ---------------------------------------------------------------- helpers


def _err(e: BaseException) -> str:
    return f"{type(e).__name__}: {e}"


def _member_target(name: str, dest_real: Path) -> tuple[Path | None, str | None]:
    """(resolved target, None) for a safe zip member; (None, reason) for an absolute or escaping one."""
    posix = name.replace("\\", "/")
    if posix.startswith("/") or (len(posix) > 1 and posix[1] == ":"):
        return None, "absolute path in zip member"
    target = Path(os.path.realpath(dest_real / PurePosixPath(posix)))
    if target == dest_real or not target.is_relative_to(dest_real):
        return None, "zip member escapes the extraction directory"
    return target, None


def _copy_capped(fin, fout, cap: int) -> int:
    copied = 0
    while chunk := fin.read(1024 * 1024):
        copied += len(chunk)
        if copied > cap:
            raise ValueError("member exceeds the archive's unpack budget")
        fout.write(chunk)
    return copied


def _walk(root: Path, out: Path):
    """Files under root in sorted order, never descending into out."""
    out_real = os.path.realpath(out)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            d for d in dirnames if os.path.realpath(os.path.join(dirpath, d)) != out_real
        )
        for f in sorted(filenames):
            yield Path(dirpath) / f


def _positive(v: str) -> int:
    n = int(v)
    if n <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return n


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("input", metavar="INPUT", help="a PDF, a supplement file, or a paper directory")
    ap.add_argument("--out", metavar="DIR", help="output directory (default <INPUT dir>/processed)")
    ap.add_argument("--page-dpi", type=_positive, default=100, help="page render DPI (default 100)")
    ap.add_argument("--figure-dpi", type=_positive, default=200, help="figure crop DPI (default 200)")
    args = ap.parse_args(argv)

    inp = Path(os.path.abspath(args.input))
    if not inp.exists():
        print(f"paper_manifest: INPUT not found: {args.input}", file=sys.stderr)
        return 2
    is_dir = inp.is_dir()
    input_root = inp if is_dir else inp.parent
    out = Path(os.path.abspath(args.out)) if args.out else input_root / "processed"
    if is_dir and os.path.realpath(out) == os.path.realpath(input_root):
        print("paper_manifest: --out must not be the INPUT directory itself", file=sys.stderr)
        return 2
    out.mkdir(parents=True, exist_ok=True)

    b = Builder(input_root, out, args.page_dpi, args.figure_dpi)
    for path in _walk(input_root, out) if is_dir else [inp]:
        b.process(path)
    manifest = b.manifest()
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    errors = [p for p in b.pdfs if "error" in p]
    for p in errors:
        print(f"paper_manifest: {p['source']}: {p['error']}", file=sys.stderr)
    processed = len(b.pdfs) - len(errors) + len(b.supplements) + len(b.images)
    print(
        f"{out / 'manifest.json'}: {len(b.pdfs) - len(errors)} pdf(s), {len(b.supplements)} "
        f"supplement(s), {len(b.images)} image(s), {len(b.skipped)} skipped, {len(errors)} error(s)"
    )
    return 1 if errors or processed == 0 else 0


if __name__ == "__main__":
    sys.exit(main())
