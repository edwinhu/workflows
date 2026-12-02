"""Shared OpenAlex API client (stdlib only).

Design adapted from Google's Scientific Literature plugin (Apache-2.0).

Environment variables (both optional):
    OPENALEX_API_KEY   Appended as ``api_key`` when set.
    OPENALEX_MAILTO    Appended as ``mailto`` (polite pool) when set.
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Callable
from urllib.error import HTTPError
from urllib.parse import parse_qsl, quote, urlencode, urlparse, urlunparse
from urllib.request import Request, urlopen

BASE_URL = "https://api.openalex.org"
USER_AGENT = "workflows-openalex/1.0"
MAX_PER_PAGE = 200

FetchFn = Callable[[str], dict[str, Any]]

_DOI_URL_RE = re.compile(r"^https?://(?:dx\.)?doi\.org/(10\.\d{4,9}/\S+)$", re.IGNORECASE)
_DOI_BARE_RE = re.compile(r"^(?:doi:\s*)?(10\.\d{4,9}/\S+)$", re.IGNORECASE)
_WORK_ID_RE = re.compile(
    r"^(?:https?://(?:api\.)?openalex\.org/(?:works/)?)?(W\d+)/?$",
    re.IGNORECASE,
)
_AUTHOR_ID_RE = re.compile(
    r"^(?:https?://(?:api\.)?openalex\.org/(?:authors/)?)?(A\d+)/?$",
    re.IGNORECASE,
)


def _redact_url(url: str) -> str:
    """Return ``url`` with any ``api_key`` query parameter value redacted."""
    parsed = urlparse(url)
    if not parsed.query:
        return url
    pairs = [
        (k, "REDACTED" if k == "api_key" else v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
    ]
    return urlunparse(parsed._replace(query=urlencode(pairs)))


def _extract_openalex_id(raw_id: str | None) -> str:
    """Return the bare OpenAlex entity ID (e.g. ``W20260001`` or ``A98765``)."""
    if not raw_id:
        return ""
    return raw_id.strip().rstrip("/").rsplit("/", 1)[-1]


def _extract_bare_doi(raw_doi: str | None) -> str | None:
    """Return a bare DOI (``10....``) from a DOI string or doi.org URL, or None."""
    if not raw_doi:
        return None
    text = raw_doi.strip()
    if not text:
        return None
    m = _DOI_URL_RE.match(text)
    if m:
        return m.group(1)
    m = _DOI_BARE_RE.match(text)
    if m:
        return m.group(1)
    return text


def build_url(path: str, params: dict[str, Any] | None = None) -> str:
    """Build an OpenAlex API URL against ``BASE_URL``.

    Adds ``api_key`` only when ``OPENALEX_API_KEY`` is set, and ``mailto`` only
    when ``OPENALEX_MAILTO`` is set.
    """
    norm_path = path if path.startswith("/") else f"/{path}"
    query: dict[str, Any] = {
        k: v for k, v in (params or {}).items() if v is not None
    }

    api_key = os.environ.get("OPENALEX_API_KEY", "").strip()
    if api_key and "api_key" not in query:
        query["api_key"] = api_key

    mailto = os.environ.get("OPENALEX_MAILTO", "").strip()
    if mailto and "mailto" not in query:
        query["mailto"] = mailto

    if not query:
        return f"{BASE_URL}{norm_path}"
    return f"{BASE_URL}{norm_path}?{urlencode(query)}"


def default_fetch(url: str, timeout: float = 30.0) -> dict[str, Any]:
    """Fetch JSON from ``url`` via urllib with an address-free User-Agent."""
    scheme = urlparse(url).scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"unsupported URL scheme: {scheme!r}")

    req = Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
        },
    )
    try:
        with urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except HTTPError as exc:
        safe_url = _redact_url(exc.url or url)
        exc.url = safe_url
        exc.filename = safe_url
        raise


def _resolve_fetcher(fetch: FetchFn | None) -> FetchFn:
    return default_fetch if fetch is None else fetch


def resolve_work(ref: str, fetch: FetchFn | None = None) -> dict[str, Any] | None:
    """Resolve a DOI, OpenAlex work ID/URL, or paper title to an OpenAlex work dict."""
    text = (ref or "").strip()
    if not text:
        return None

    fetcher = _resolve_fetcher(fetch)

    doi_match = _DOI_URL_RE.match(text) or _DOI_BARE_RE.match(text)
    if doi_match:
        doi = doi_match.group(1)
        path = f"/works/doi:{quote(doi, safe='/:.-_~()')}"
        try:
            data = fetcher(build_url(path))
        except HTTPError as exc:
            if exc.code == 404:
                return None
            raise
        return data if isinstance(data, dict) and data else None

    wid_match = _WORK_ID_RE.match(text)
    if wid_match:
        wid = wid_match.group(1).upper()
        try:
            data = fetcher(build_url(f"/works/{wid}"))
        except HTTPError as exc:
            if exc.code == 404:
                return None
            raise
        return data if isinstance(data, dict) and data else None

    data = fetcher(build_url("/works", {"search": text, "per_page": 1}))
    results = data.get("results") if isinstance(data, dict) else None
    if not results:
        return None
    return results[0]


def _fetch_paged_works(
    base_params: dict[str, Any],
    n: int,
    fetch: FetchFn | None = None,
) -> list[dict[str, Any]]:
    """Page through ``/works`` with cursor pagination until ``n`` works or exhaustion."""
    if n <= 0:
        return []

    fetcher = _resolve_fetcher(fetch)
    collected: list[dict[str, Any]] = []
    cursor: str | None = "*"

    while cursor and len(collected) < n:
        remaining = n - len(collected)
        params = {
            **base_params,
            "per_page": min(MAX_PER_PAGE, remaining),
            "cursor": cursor,
        }
        data = fetcher(build_url("/works", params))
        if not isinstance(data, dict):
            break
        batch = data.get("results") or []
        if not batch:
            break
        collected.extend(batch)
        if len(collected) >= n:
            break
        next_cursor = (data.get("meta") or {}).get("next_cursor")
        if not next_cursor or next_cursor == cursor:
            break
        cursor = next_cursor

    return collected[:n]


def citing_works(
    ref: str,
    n: int = 25,
    fetch: FetchFn | None = None,
) -> list[dict[str, Any]]:
    """Return up to ``n`` works citing ``ref``, sorted by ``cited_by_count:desc``."""
    if n <= 0:
        return []
    work = resolve_work(ref, fetch=fetch)
    if not work:
        return []
    wid = _extract_openalex_id(work.get("id"))
    if not wid:
        return []
    return _fetch_paged_works(
        {"filter": f"cites:{wid}", "sort": "cited_by_count:desc"},
        n=n,
        fetch=fetch,
    )


def author_works(
    author: str,
    n: int = 25,
    fetch: FetchFn | None = None,
) -> list[dict[str, Any]]:
    """Return up to ``n`` works by an OpenAlex author ID (``A...``) or author name."""
    text = (author or "").strip()
    if not text or n <= 0:
        return []

    fetcher = _resolve_fetcher(fetch)
    aid_match = _AUTHOR_ID_RE.match(text)
    if aid_match:
        aid = aid_match.group(1).upper()
    else:
        data = fetcher(build_url("/authors", {"search": text, "per_page": 1}))
        results = data.get("results") if isinstance(data, dict) else None
        if not results:
            return []
        aid = _extract_openalex_id(results[0].get("id"))
        if not aid:
            return []

    return _fetch_paged_works(
        {"filter": f"author.id:{aid}", "sort": "cited_by_count:desc"},
        n=n,
        fetch=fetch,
    )


def extract_counts_by_year(work: dict[str, Any] | None) -> list[dict[str, int]]:
    """Return ``[{year, cited_by_count}]`` sorted ascending by year from a work dict."""
    if not isinstance(work, dict):
        return []
    rows = [
        {
            "year": int(item["year"]),
            "cited_by_count": int(item.get("cited_by_count") or 0),
        }
        for item in (work.get("counts_by_year") or [])
        if isinstance(item, dict) and item.get("year") is not None
    ]
    rows.sort(key=lambda row: row["year"])
    return rows


def counts_by_year(ref: str, fetch: FetchFn | None = None) -> list[dict[str, int]]:
    """Return a work's ``counts_by_year`` as ``[{year, cited_by_count}]``, ascending by year."""
    work = resolve_work(ref, fetch=fetch)
    return extract_counts_by_year(work)


def search_works(
    query: str,
    n: int = 25,
    fetch: FetchFn | None = None,
) -> list[dict[str, Any]]:
    """Search OpenAlex works by query string, returning up to ``n`` work dicts."""
    text = (query or "").strip()
    if not text or n <= 0:
        return []
    return _fetch_paged_works({"search": text}, n=n, fetch=fetch)


def to_paper(work: dict[str, Any]) -> dict[str, Any]:
    """Map an OpenAlex work dict to research.py's unified paper schema."""
    authors: list[str] = []
    for authorship in work.get("authorships") or []:
        if not isinstance(authorship, dict):
            continue
        author_obj = authorship.get("author") or {}
        name = author_obj.get("display_name") or authorship.get("raw_author_name")
        if name:
            authors.append(name)

    primary_location = work.get("primary_location") or {}
    source_obj = primary_location.get("source") or {}
    journal = source_obj.get("display_name") or ""

    doi = _extract_bare_doi(work.get("doi"))
    url = (
        primary_location.get("landing_page_url")
        or primary_location.get("pdf_url")
        or (f"https://doi.org/{doi}" if doi else "")
        or work.get("id")
        or ""
    )

    return {
        "title": work.get("title") or work.get("display_name") or "",
        "authors": authors,
        "year": work.get("publication_year"),
        "journal": journal,
        "doi": doi,
        "citations": work.get("cited_by_count") or 0,
        "url": url,
        "openalex_id": _extract_openalex_id(work.get("id")),
        "sources": ["openalex"],
    }
