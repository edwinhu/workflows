"""Red/contract tests for scripts/lib/openalex.py and research.py OpenAlex wiring (T3). No network."""

import importlib.util
import io
import json
import re
import subprocess
import sys
import tokenize
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[1]
OPENALEX_PATH = ROOT / "scripts" / "lib" / "openalex.py"
RESEARCH_PATH = ROOT / "skills" / "research" / "scripts" / "research.py"


def _load_openalex():
    if not OPENALEX_PATH.is_file():
        return None
    if "openalex" in sys.modules:
        return sys.modules["openalex"]
    spec = importlib.util.spec_from_file_location("openalex", OPENALEX_PATH)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["openalex"] = mod
    spec.loader.exec_module(mod)
    return mod


def _load_research():
    if not RESEARCH_PATH.is_file():
        return None
    spec = importlib.util.spec_from_file_location("research_under_test", RESEARCH_PATH)
    if spec is None or spec.loader is None:
        return None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


oa = _load_openalex()
rs = _load_research()


def _require_oa(attr: str):
    assert oa is not None, f"missing implementation module: {OPENALEX_PATH}"
    assert hasattr(oa, attr), f"missing attribute {attr!r} on {OPENALEX_PATH.name}"
    return getattr(oa, attr)


def _require_rs(attr: str):
    assert rs is not None, f"missing implementation module: {RESEARCH_PATH}"
    assert hasattr(rs, attr), f"missing attribute {attr!r} on {RESEARCH_PATH.name}"
    return getattr(rs, attr)


def _sample_work(
    wid: str = "W20260001",
    title: str = "Synthetic Liquidity and Governance",
    year: int = 2022,
    citations: int = 42,
    doi: str = "https://doi.org/10.5555/synth.2022",
    journal: str = "Journal of Synthetic Finance",
    authors: list[str] | None = None,
    counts_by_year: list[dict] | None = None,
) -> dict:
    author_list = authors if authors is not None else ["Pat Example", "Sam Sample"]
    work = {
        "id": f"https://openalex.org/{wid}",
        "title": title,
        "publication_year": year,
        "doi": doi,
        "cited_by_count": citations,
        "authorships": [{"author": {"display_name": name}} for name in author_list],
        "primary_location": {
            "landing_page_url": f"https://example.org/paper/{wid}",
            "source": {"display_name": journal},
        },
    }
    if counts_by_year is not None:
        work["counts_by_year"] = counts_by_year
    return work


def test_build_url_with_and_without_env_vars(monkeypatch):
    build_url = _require_oa("build_url")

    monkeypatch.delenv("OPENALEX_API_KEY", raising=False)
    monkeypatch.delenv("OPENALEX_MAILTO", raising=False)
    u_none = urlparse(build_url("/works", {"search": "synthetic governance", "per_page": 5}))
    qs_none = parse_qs(u_none.query)
    assert u_none.scheme == "https" and u_none.netloc == "api.openalex.org"
    assert u_none.path == "/works"
    assert qs_none["search"] == ["synthetic governance"]
    assert qs_none["per_page"] == ["5"]
    assert "api_key" not in qs_none and "mailto" not in qs_none

    monkeypatch.setenv("OPENALEX_API_KEY", "test-key-001")
    qs_key = parse_qs(urlparse(build_url("/works", {"per_page": 1})).query)
    assert qs_key["api_key"] == ["test-key-001"]
    assert "mailto" not in qs_key

    monkeypatch.delenv("OPENALEX_API_KEY", raising=False)
    monkeypatch.setenv("OPENALEX_MAILTO", "polite-pool-contact")
    qs_mail = parse_qs(urlparse(build_url("/works", {"per_page": 1})).query)
    assert qs_mail["mailto"] == ["polite-pool-contact"]
    assert "api_key" not in qs_mail

    monkeypatch.setenv("OPENALEX_API_KEY", "test-key-001")
    qs_both = parse_qs(urlparse(build_url("/works", {"per_page": 1})).query)
    assert qs_both["api_key"] == ["test-key-001"]
    assert qs_both["mailto"] == ["polite-pool-contact"]


def test_resolve_work_doi_id_and_title(monkeypatch):
    resolve_work = _require_oa("resolve_work")
    _require_oa("default_fetch")

    calls: list[tuple[str, dict]] = []
    work_doi = _sample_work(wid="W111", title="DOI Work")
    work_id = _sample_work(wid="W222", title="ID Work")
    work_title = _sample_work(wid="W333", title="Title Work")

    def fake_fetch(url: str) -> dict:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query)
        calls.append((parsed.path, qs))
        if parsed.path == "/works/doi:10.5555/alpha.2020":
            return work_doi
        if parsed.path == "/works/W222":
            return work_id
        if parsed.path == "/works" and qs.get("search") == ["Title Work"]:
            return {"results": [work_title]}
        if parsed.path == "/works" and qs.get("search") == ["Missing Paper"]:
            return {"results": []}
        raise AssertionError(f"unexpected URL: {url}")

    monkeypatch.setattr(oa, "default_fetch", fake_fetch)

    assert resolve_work("10.5555/alpha.2020")["id"] == work_doi["id"]
    assert resolve_work("https://doi.org/10.5555/alpha.2020")["id"] == work_doi["id"]
    assert resolve_work("W222")["id"] == work_id["id"]
    assert resolve_work("https://openalex.org/W222")["id"] == work_id["id"]
    assert resolve_work("Title Work")["id"] == work_title["id"]
    assert resolve_work("Missing Paper") is None

    paths = [p for p, _ in calls]
    assert paths[:4] == [
        "/works/doi:10.5555/alpha.2020",
        "/works/doi:10.5555/alpha.2020",
        "/works/W222",
        "/works/W222",
    ]
    assert calls[4][0] == "/works" and calls[4][1].get("per_page") == ["1"]


def test_citing_works_pages_two_cursors_stops_at_n_descending(monkeypatch):
    citing_works = _require_oa("citing_works")
    _require_oa("default_fetch")

    seed = _sample_work(wid="W100", title="Seed Work")
    p1 = [
        _sample_work(wid="W101", title="Citer 1", citations=90),
        _sample_work(wid="W102", title="Citer 2", citations=60),
    ]
    p2 = [
        _sample_work(wid="W103", title="Citer 3", citations=40),
        _sample_work(wid="W104", title="Citer 4", citations=10),
    ]
    seen_cursors: list[str | None] = []

    def fake_fetch(url: str) -> dict:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query)
        if parsed.path == "/works/W100":
            return seed
        if parsed.path == "/works":
            assert qs.get("filter") == ["cites:W100"]
            assert qs.get("sort") == ["cited_by_count:desc"]
            cur = qs.get("cursor", [None])[0]
            seen_cursors.append(cur)
            if cur in (None, "*"):
                return {"results": p1, "meta": {"next_cursor": "CUR_PAGE_2"}}
            if cur == "CUR_PAGE_2":
                return {"results": p2, "meta": {"next_cursor": "CUR_PAGE_3"}}
        raise AssertionError(f"unexpected URL: {url}")

    monkeypatch.setattr(oa, "default_fetch", fake_fetch)

    got = citing_works("W100", n=3)
    assert len(got) == 3
    assert [w["cited_by_count"] for w in got] == [90, 60, 40]
    assert len(seen_cursors) == 2
    assert seen_cursors[1] == "CUR_PAGE_2"


def test_author_works_resolves_name_to_id_first(monkeypatch):
    author_works = _require_oa("author_works")
    _require_oa("default_fetch")

    calls: list[tuple[str, dict]] = []
    w1 = _sample_work(wid="W501", title="Author Paper 1", citations=80)
    w2 = _sample_work(wid="W502", title="Author Paper 2", citations=25)

    def fake_fetch(url: str) -> dict:
        parsed = urlparse(url)
        qs = parse_qs(parsed.query)
        calls.append((parsed.path, qs))
        if parsed.path == "/authors":
            assert qs.get("search") == ["Alex Synthetic"]
            assert qs.get("per_page") == ["1"]
            return {"results": [{"id": "https://openalex.org/A98765", "display_name": "Alex Synthetic"}]}
        if parsed.path == "/works":
            assert qs.get("filter") == ["author.id:A98765"]
            assert qs.get("sort") == ["cited_by_count:desc"]
            return {"results": [w1, w2], "meta": {"next_cursor": None}}
        raise AssertionError(f"unexpected URL: {url}")

    monkeypatch.setattr(oa, "default_fetch", fake_fetch)

    got = author_works("Alex Synthetic", n=10)
    assert [w["title"] for w in got] == ["Author Paper 1", "Author Paper 2"]
    assert [p for p, _ in calls] == ["/authors", "/works"]


def test_counts_by_year_returns_ascending(monkeypatch):
    counts_by_year = _require_oa("counts_by_year")
    _require_oa("default_fetch")

    work = _sample_work(
        wid="W100",
        counts_by_year=[
            {"year": 2024, "cited_by_count": 15},
            {"year": 2021, "cited_by_count": 3},
            {"year": 2023, "cited_by_count": 11},
        ],
    )
    monkeypatch.setattr(oa, "default_fetch", lambda url: work)

    got = counts_by_year("W100")
    assert got == [
        {"year": 2021, "cited_by_count": 3},
        {"year": 2023, "cited_by_count": 11},
        {"year": 2024, "cited_by_count": 15},
    ]


def test_to_paper_field_mapping():
    to_paper = _require_oa("to_paper")
    work = _sample_work()
    paper = to_paper(work)

    assert paper["title"] == "Synthetic Liquidity and Governance"
    assert paper["authors"] == ["Pat Example", "Sam Sample"]
    assert paper["year"] == 2022
    assert paper["journal"] == "Journal of Synthetic Finance"
    assert paper["doi"] == "10.5555/synth.2022"
    assert paper["citations"] == 42
    assert paper["url"] == "https://example.org/paper/W20260001"
    assert paper["openalex_id"] == "W20260001"
    assert paper["sources"] == ["openalex"]


def test_research_cites_mode_uses_openalex_only_and_no_subprocesses(monkeypatch, capsys):
    _require_oa("default_fetch")
    main_fn = _require_rs("main")

    def boom(*a, **k):
        raise AssertionError("subprocess must not be invoked in --cites mode")

    monkeypatch.setattr(subprocess, "run", boom)
    monkeypatch.setattr(subprocess, "Popen", boom)

    seed = _sample_work(wid="W700", title="Seed Study", doi="https://doi.org/10.5555/seed.2020")
    citer = _sample_work(wid="W701", title="Citing Study", citations=55)

    def fake_fetch(url: str) -> dict:
        parsed = urlparse(url)
        if parsed.path == "/works/doi:10.5555/seed.2020":
            return seed
        if parsed.path == "/works":
            return {"results": [citer], "meta": {"next_cursor": None}}
        raise AssertionError(f"unexpected URL: {url}")

    monkeypatch.setattr(oa, "default_fetch", fake_fetch)
    monkeypatch.setattr(sys, "argv", ["research.py", "--cites", "10.5555/seed.2020", "--n", "5"])

    try:
        main_fn()
    except SystemExit as exc:
        raise AssertionError(f"research.main() exited unexpectedly with code {exc.code}") from exc

    papers = json.loads(capsys.readouterr().out)
    assert isinstance(papers, list) and len(papers) == 1
    assert papers[0]["title"] == "Citing Study"
    assert papers[0]["sources"] == ["openalex"]


def test_research_counts_mode_returns_work_and_counts_by_year(monkeypatch, capsys):
    _require_oa("default_fetch")
    main_fn = _require_rs("main")

    def boom(*a, **k):
        raise AssertionError("subprocess must not be invoked in --counts mode")

    monkeypatch.setattr(subprocess, "run", boom)
    monkeypatch.setattr(subprocess, "Popen", boom)

    work = _sample_work(
        wid="W800",
        title="Counted Study",
        counts_by_year=[
            {"year": 2023, "cited_by_count": 9},
            {"year": 2022, "cited_by_count": 4},
        ],
    )
    monkeypatch.setattr(oa, "default_fetch", lambda url: work)
    monkeypatch.setattr(sys, "argv", ["research.py", "--counts", "W800"])

    try:
        main_fn()
    except SystemExit as exc:
        raise AssertionError(f"research.main() exited unexpectedly with code {exc.code}") from exc

    payload = json.loads(capsys.readouterr().out)
    assert payload["work"]["title"] == "Counted Study"
    assert payload["work"]["sources"] == ["openalex"]
    assert payload["counts_by_year"] == [
        {"year": 2022, "cited_by_count": 4},
        {"year": 2023, "cited_by_count": 9},
    ]


def test_research_default_search_includes_openalex_paper(monkeypatch, capsys):
    _require_oa("default_fetch")
    main_fn = _require_rs("main")

    def boom(*a, **k):
        raise AssertionError("subprocess must not be invoked when other sources are stubbed")

    monkeypatch.setattr(subprocess, "run", boom)
    monkeypatch.setattr(subprocess, "Popen", boom)
    monkeypatch.setattr(rs, "run_scholar", lambda *a, **k: [])
    monkeypatch.setattr(rs, "run_consensus", lambda *a, **k: [])
    monkeypatch.setattr(rs, "search_bib", lambda *a, **k: [])

    hit = _sample_work(wid="W900", title="Default Search OpenAlex Hit", citations=19)

    def fake_fetch(url: str) -> dict:
        parsed = urlparse(url)
        if parsed.path == "/works":
            return {"results": [hit], "meta": {"next_cursor": None}}
        raise AssertionError(f"unexpected URL: {url}")

    monkeypatch.setattr(oa, "default_fetch", fake_fetch)
    monkeypatch.setattr(sys, "argv", ["research.py", "synthetic liquidity", "--no-stream"])

    try:
        main_fn()
    except SystemExit as exc:
        raise AssertionError(f"research.main() exited unexpectedly with code {exc.code}") from exc

    papers = json.loads(capsys.readouterr().out)
    assert len(papers) == 1
    assert papers[0]["title"] == "Default Search OpenAlex Hit"
    assert "openalex" in papers[0]["sources"]


def test_openalex_source_has_no_at_address_literal():
    assert OPENALEX_PATH.is_file(), f"missing implementation module: {OPENALEX_PATH}"
    source = OPENALEX_PATH.read_text(encoding="utf-8")
    for tok in tokenize.generate_tokens(io.StringIO(source).readline):
        if tok.type in (tokenize.STRING, tokenize.COMMENT):
            assert "@" not in tok.string, f"found '@' literal in openalex.py: {tok.string!r}"
    assert not re.search(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+", source), "found address-like pattern in openalex.py"
