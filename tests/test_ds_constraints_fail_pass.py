"""Every ds constraint reports a finding on a bad input and passes a good one.

Run: python3 -m pytest tests/test_ds_constraints_fail_pass.py -v

Each constraint runs through its real CLI (checks/ds/constraints/_contract.py). The bad input must
exit 1 with a finding that names the constraint; the good input must exit 0 having examined at
least one file or plan, so a constraint that quietly stops looking cannot pass as clean. A
constraint neutered to report nothing fails the bad half; one that scopes itself empty fails the
good half's examined count.
"""

import os
import re
import subprocess
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONSTRAINTS = os.path.join(ROOT, "checks", "ds", "constraints")
GATE = os.path.join(ROOT, "tests", "fixtures", "ds-gate")


def _read(*p):
    with open(os.path.join(*p), encoding="utf-8") as f:
        return f.read()


GATE_BAD, GATE_CLEAN = _read(GATE, "bad", "pipeline.py"), _read(GATE, "clean", "pipeline.py")

CEILING_OK = (
    "import requests\nfrom concurrent.futures import ThreadPoolExecutor\n"
    "# rate limit: 10 req/s, documented ceiling https://example.org/api-limits\n"
    "EFFECTIVE_RPS = 4 / 0.5\n"
    "with ThreadPoolExecutor(4) as ex:\n    ex.map(requests.get, urls)\n"
)
CEILING_BAD = (
    "import requests\nfrom concurrent.futures import ThreadPoolExecutor\n"
    "with ThreadPoolExecutor(4) as ex:\n    ex.map(requests.get, urls)\n"
)

# (constraint, input kind, bad body, good body, finding fragment)
CODE_CASES = [
    ("ds-chart-color",
     'import altair as alt\nalt.Chart(df).encode(\n    color=alt.Color("g:N", scale=alt.Scale(scheme="viridis")))\n',
     'import altair as alt\nalt.Chart(df).encode(\n    color=alt.Color("g:N", scale=alt.Scale(scheme="tableau10")))\n',
     "continuous scheme"),
    ("ds-determinism", "d = df.sample(n=5)\n", "d = df.sample(n=5, random_state=0)\n", "sample"),
    ("ds-error-handling", GATE_BAD, GATE_CLEAN, "dropna"),
    ("ds-idempotency",
     'df.to_sql("t", con, if_exists="append")\n', 'df.to_sql("t", con, if_exists="replace")\n', "append"),
    ("ds-join-audits", GATE_BAD, GATE_CLEAN, "merge"),
    ("ds-network-politeness", CEILING_BAD, CEILING_OK, "rate"),
    ("ds-robustness-checks",
     "import statsmodels.api as sm\nm = sm.OLS(y, X)\nr = m.fit(cov_type='HC3')\n",
     "import statsmodels.api as sm\nm = sm.OLS(y, X)\nr = m.fit(cov_type='HC3')\n# placebo: shuffle the treatment\n",
     "robustness"),
    ("ds-schema-contracts", GATE_BAD, GATE_CLEAN, "schema contract"),
    ("ds-standard-error-spec",
     "import statsmodels.api as sm\nm = sm.OLS(y, X)\nr = m.fit()\n",
     "import statsmodels.api as sm\nm = sm.OLS(y, X)\nr = m.fit(cov_type='HC3')\n",
     "cov_type"),
    ("ds-table-figure-pairing",
     'tbl.to_latex("t.tex")\n', 'tbl.to_latex("t.tex")\nplt.savefig("f.png")\n', "companion figure"),
    ("ds-visualization-integrity",
     "ax2 = ax.twinx()\n", "fig, axes = plt.subplots(2, 1)\nax.set_ylim(0, 10)\n", "twinx"),
]

PLAN_CASES = [
    ("ds-data-pull-profile",
     "# Plan\nPull the full universe, about 150M rows of trades.\n",
     ("# Plan\nPull the full universe, about 150M rows of trades.\n\n## Data Pull Profile\n"
      "| Source | Raw rows | Aggregate | Ratio | Recommend |\nSee docs/investigations/2026-01-01_pull_profile.md\n"),
     "Data Pull Profile"),
    ("ds-external-skill-discovery",
     "# Plan\nFetch with the wrds skill.\n",
     "# Plan\nFetch with the wrds skill.\n\n## External Skill Discovery\nGlob skills/wrds/examples/: ADOPT.\n",
     "External Skill Discovery"),
]


def _run(constraint, project, *, files=None, plan=None):
    cmd = [sys.executable, os.path.join(CONSTRAINTS, constraint + ".py"), "--project-dir", str(project)]
    if files:
        cmd += ["--files", *map(str, files)]
    if plan:
        cmd += ["--plan", str(plan)]
    return subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)


def _examined(r):
    m = re.match(r"^[\w-]+: (\d+) ", r.stdout)
    assert m, f"no leg-count first line:\n{r.stdout}{r.stderr}"
    return int(m.group(1))


@pytest.mark.parametrize("name,bad,good,fragment", CODE_CASES, ids=[c[0] for c in CODE_CASES])
def test_code_constraint_flags_bad_and_passes_good(tmp_path, name, bad, good, fragment):
    (tmp_path / "bad").mkdir()
    (tmp_path / "good").mkdir()
    (tmp_path / "bad" / "p.py").write_text(bad)
    (tmp_path / "good" / "p.py").write_text(good)
    rb = _run(name, tmp_path, files=[tmp_path / "bad" / "p.py"])
    assert rb.returncode == 1, f"{name} must flag the bad input:\n{rb.stdout}{rb.stderr}"
    assert _examined(rb) >= 1
    assert re.search(r"p\.py[:\s]", rb.stdout) and fragment in rb.stdout, rb.stdout
    rg = _run(name, tmp_path, files=[tmp_path / "good" / "p.py"])
    assert rg.returncode == 0, f"{name} must pass the good input:\n{rg.stdout}{rg.stderr}"
    assert _examined(rg) >= 1, f"{name} examined nothing on the good input:\n{rg.stdout}"


@pytest.mark.parametrize("name,bad,good,fragment", PLAN_CASES, ids=[c[0] for c in PLAN_CASES])
def test_plan_constraint_flags_bad_and_passes_good(tmp_path, name, bad, good, fragment):
    pb, pg = tmp_path / "bad.md", tmp_path / "good.md"
    pb.write_text(bad)
    pg.write_text(good)
    rb = _run(name, tmp_path, plan=pb)
    assert rb.returncode == 1, f"{name} must flag the bad plan:\n{rb.stdout}{rb.stderr}"
    assert _examined(rb) >= 1 and fragment in rb.stdout, rb.stdout
    rg = _run(name, tmp_path, plan=pg)
    assert rg.returncode == 0, f"{name} must pass the good plan:\n{rg.stdout}{rg.stderr}"
    assert _examined(rg) >= 1, rg.stdout


@pytest.mark.parametrize("snippet", [
    "Pull 2 GB of data.",
    "Pull 2GB of data.",
    "Pull ~1.5 TB of data.",
    "Pull (800 MB) of data.",
    "Pull 2B trades.",
    "Pull ~150M rows.",
    "Pull 60 million rows.",
])
def test_data_pull_profile_triggers_on_freestanding_quantities(tmp_path, snippet):
    p = tmp_path / "plan.md"
    p.write_text(f"# Plan\n{snippet}\n")
    r = _run("ds-data-pull-profile", tmp_path, plan=p)
    assert r.returncode == 1, f"expected trigger on {snippet!r}:\n{r.stdout}{r.stderr}"
    assert _examined(r) >= 1 and "Data Pull Profile" in r.stdout, r.stdout


@pytest.mark.parametrize("snippet", [
    "Output at /tmp/workflows-test.NY2gBg/clean.parquet",
    "Output at /data/run2gb/out.parquet",
    "Using identifier v2gb for schema",
    "Using version x.2GB in config",
    "Column aB2b rows are dropped",
    "Column aB60 million rows are dropped",
])
def test_data_pull_profile_ignores_embedded_size_or_row_tokens(tmp_path, snippet):
    p = tmp_path / "plan.md"
    p.write_text(f"# Plan\n{snippet}\n")
    r = _run("ds-data-pull-profile", tmp_path, plan=p)
    assert r.returncode == 0, f"unexpected trigger on {snippet!r}:\n{r.stdout}{r.stderr}"
    assert _examined(r) >= 1, r.stdout


SECTION = "\n## External Skill Discovery\nGlob skills/wrds/examples/: ADOPT.\n"


@pytest.mark.parametrize("snippet", [
    "Read each PDF filing and export a docx summary.",
    "Open the xlsx, the pptx and the bluebook table of cases.",
    "Write out/report.pdf and a/pdf/b/notes.txt.",
    "Save to out/report.pdf only.",
    "Paths: a/pdf/b and a/docx/b.",
])
def test_external_skill_discovery_ignores_generic_names_without_a_skill_reference(tmp_path, snippet):
    p = tmp_path / "plan.md"
    p.write_text(f"# Plan\n{snippet}\n")
    r = _run("ds-external-skill-discovery", tmp_path, plan=p)
    assert r.returncode == 0, f"unexpected trigger on {snippet!r}:\n{r.stdout}{r.stderr}"
    assert _examined(r) >= 1, r.stdout


@pytest.mark.parametrize("snippet", [
    "Use the pdf skill to read filings.",
    "Use the PDF Skill to read filings.",
    "Read skills/pdf/ before extracting.",
    "Load workflows:docx for the memo.",
    "Run /xlsx on the workbook.",
    "/bluebook the cites.",
    "Submit via claude-batch.",
    "Pull from wrds.",
])
def test_external_skill_discovery_still_flags_skill_references(tmp_path, snippet):
    p = tmp_path / "plan.md"
    p.write_text(f"# Plan\n{snippet}\n")
    r = _run("ds-external-skill-discovery", tmp_path, plan=p)
    assert r.returncode == 1, f"expected trigger on {snippet!r}:\n{r.stdout}{r.stderr}"
    assert "External Skill Discovery" in r.stdout, r.stdout
    p.write_text(f"# Plan\n{snippet}\n{SECTION}")
    r = _run("ds-external-skill-discovery", tmp_path, plan=p)
    assert r.returncode == 0, f"section should satisfy {snippet!r}:\n{r.stdout}{r.stderr}"


# ds-paper-exhibits: the plan's `## Exhibits` manifest, decided only in paper mode.
EXHIBITS_HEAD = "# Plan\n\n## Exhibits\n\nMode: {mode}\n\n| Exhibit | Role | Result |\n|---|---|---|\n"
PAPER_TABLES = [
    ("Table 1", "summary", "—"),
    ("Table 2", "univariate", "R1"),
    ("Table 3", "panel", "R1"),
    ("Table 4", "identification", "R1"),
    ("Table 5", "channel", "R1"),
    ("Table 6", "robustness", "—"),
]
PAPER_FIGURES = [("Figure 1", "binscatter", "R1")]
APPENDIX_SELECTION = [("Appendix Table 1", "selection", "—")]


def _exhibits(rows, mode="paper", tail=""):
    body = "".join(f"| {e} | {r} | {res} |\n" for e, r, res in rows)
    return EXHIBITS_HEAD.format(mode=mode) + body + tail


def _run_plan(tmp_path, text):
    p = tmp_path / "plan.md"
    p.write_text(text)
    return _run("ds-paper-exhibits", tmp_path, plan=p)


def test_paper_exhibits_passes_a_well_formed_paper_manifest(tmp_path):
    r = _run_plan(tmp_path, _exhibits(PAPER_TABLES + PAPER_FIGURES))
    assert r.returncode == 0, r.stdout + r.stderr
    assert _examined(r) == 1, r.stdout


@pytest.mark.parametrize("text", [
    "# Plan\nBuild the panel and a summary table.\n",
    _exhibits([(f"Table {i}", "robustness", "—") for i in range(1, 13)]
              + [("Table 13", "sample", "—")], mode="exploratory"),
], ids=["no-exhibits-section", "exploratory-mode"])
def test_paper_exhibits_is_a_no_op_outside_paper_mode(tmp_path, text):
    r = _run_plan(tmp_path, text)
    assert r.returncode == 0, r.stdout + r.stderr
    assert _examined(r) == 1, r.stdout


def _swap(rows, a, b):
    rows = list(rows)
    (ea, ra, sa), (eb, rb, sb) = rows[a], rows[b]
    rows[a], rows[b] = (ea, rb, sb), (eb, ra, sa)
    return rows


@pytest.mark.parametrize("rows,fragment", [
    (_swap(PAPER_TABLES, 2, 3) + PAPER_FIGURES, "role order"),
    (PAPER_TABLES + [(f"Table {i}", "robustness", "—") for i in range(7, 12)] + PAPER_FIGURES,
     "more than 10 tables"),
    (PAPER_TABLES + [(f"Figure {i}", "line", "R1") for i in range(1, 12)], "more than 10 figures"),
    ([row for row in PAPER_TABLES if row[1] != "identification"] + PAPER_FIGURES, "identification"),
    (PAPER_TABLES + [("Table 7", "robustness", "R2")] + PAPER_FIGURES, "R2 has no figure"),
    (PAPER_TABLES, "R1 has no figure"),
    ([("Table 1", "sample", "—")] + PAPER_TABLES[1:] + PAPER_FIGURES, "unknown role"),
    (PAPER_TABLES + [("Figure 1", "binscatter", "R9")], "R9"),
    (PAPER_TABLES + [("Figure 1", "pie", "R1")], "unknown chart form"),
    ([row for row in PAPER_TABLES if row[0] != "Table 3"] + PAPER_FIGURES, "numbered"),
], ids=["order", "tables>10", "figures>10", "no-identification", "result-without-figure",
        "no-figures", "unknown-role", "figure-for-undeclared-result", "unknown-form", "gap"])
def test_paper_exhibits_flags_a_bad_paper_manifest(tmp_path, rows, fragment):
    r = _run_plan(tmp_path, _exhibits(rows))
    assert r.returncode == 1, f"expected a finding ({fragment}):\n{r.stdout}{r.stderr}"
    assert _examined(r) == 1 and "ds-paper-exhibits" in r.stdout and fragment in r.stdout, r.stdout


@pytest.mark.parametrize("text,fragment", [
    ("# Plan\n\n## Exhibits\n\n| Exhibit | Role | Result |\n|---|---|---|\n| Table 1 | summary | — |\n", "Mode"),
    (_exhibits(PAPER_TABLES + PAPER_FIGURES, mode="final"), "Mode"),
], ids=["no-mode-line", "unknown-mode"])
def test_paper_exhibits_refuses_an_undeclared_mode(tmp_path, text, fragment):
    r = _run_plan(tmp_path, text)
    assert r.returncode == 1, r.stdout + r.stderr
    assert fragment in r.stdout, r.stdout


# Venue: journal (the default when absent) keeps the 10/10 rule; law-review allows 5/5 and needs no
# panel or identification table, but still a summary Table 1 and a figure per main result.
def _venue_exhibits(rows, venue):
    head = EXHIBITS_HEAD.format(mode="paper").replace("Mode: paper\n", f"Mode: paper\nVenue: {venue}\n")
    return head + "".join(f"| {e} | {r} | {res} |\n" for e, r, res in rows)


LAW_TABLES = [
    ("Table 1", "summary", "—"),
    ("Table 2", "univariate", "R1"),
    ("Table 3", "channel", "R1"),
]
LAW_FIGURES = [("Figure 1", "bar", "R1")]


@pytest.mark.parametrize("text", [
    _venue_exhibits(LAW_TABLES + LAW_FIGURES, "law-review"),
    _venue_exhibits(PAPER_TABLES + PAPER_FIGURES, "journal"),
], ids=["law-review-no-identification", "journal-explicit"])
def test_paper_exhibits_passes_a_well_formed_venue_manifest(tmp_path, text):
    r = _run_plan(tmp_path, text)
    assert r.returncode == 0, r.stdout + r.stderr
    assert _examined(r) == 1, r.stdout


@pytest.mark.parametrize("rows,venue,fragment", [
    (LAW_TABLES + [(f"Table {i}", "robustness", "—") for i in range(4, 7)] + LAW_FIGURES,
     "law-review", "more than 5 tables"),
    (LAW_TABLES + [(f"Figure {i}", "line", "R1") for i in range(1, 7)], "law-review", "more than 5 figures"),
    (LAW_TABLES + [("Table 4", "robustness", "R2")] + LAW_FIGURES, "law-review", "R2 has no figure"),
    ([("Table 1", "univariate", "R1"), ("Table 2", "channel", "R1")] + LAW_FIGURES,
     "law-review", "Table 1 must be the summary-statistics table"),
    ([("Table 1", "univariate", "R1"), ("Table 2", "panel", "R1"), ("Table 3", "identification", "R1")]
     + PAPER_FIGURES, "journal", "Table 1 must be the summary-statistics table"),
    (LAW_TABLES + LAW_FIGURES, "workshop", "Venue"),
], ids=["law-tables>5", "law-figures>5", "law-result-without-figure", "law-no-summary-first",
        "journal-no-summary-first", "unknown-venue"])
def test_paper_exhibits_flags_a_bad_venue_manifest(tmp_path, rows, venue, fragment):
    r = _run_plan(tmp_path, _venue_exhibits(rows, venue))
    assert r.returncode == 1, f"expected a finding ({fragment}):\n{r.stdout}{r.stderr}"
    assert _examined(r) == 1 and "ds-paper-exhibits" in r.stdout and fragment in r.stdout, r.stdout


def test_paper_exhibits_law_review_needs_no_identification_but_journal_does(tmp_path):
    r = _run_plan(tmp_path, _venue_exhibits(LAW_TABLES + LAW_FIGURES, "journal"))
    assert r.returncode == 1 and "identification" in r.stdout, r.stdout


@pytest.mark.parametrize("text", [
    _venue_exhibits(PAPER_TABLES + APPENDIX_SELECTION + PAPER_FIGURES, "journal"),
    _exhibits(PAPER_TABLES + APPENDIX_SELECTION + PAPER_FIGURES),
    _venue_exhibits(LAW_TABLES + APPENDIX_SELECTION + LAW_FIGURES, "law-review"),
    _venue_exhibits(
        LAW_TABLES + [("Table 4", "robustness", "—"), ("Table 5", "robustness", "—")]
        + APPENDIX_SELECTION + LAW_FIGURES,
        "law-review",
    ),
], ids=["journal-explicit", "default-venue", "law-review", "law-review-5-tables-plus-appendix"])
def test_paper_exhibits_passes_with_a_selection_appendix(tmp_path, text):
    r = _run_plan(tmp_path, text)
    assert r.returncode == 0, r.stdout + r.stderr
    assert _examined(r) == 1, r.stdout


def _selection_rows(venue, case):
    tables, figures = (PAPER_TABLES, PAPER_FIGURES) if venue == "journal" else (LAW_TABLES, LAW_FIGURES)
    if case == "selection-as-table-1":
        return [("Table 1", "selection", "—")] + tables[1:] + figures
    if case == "selection-as-main-table-2":
        rest = [(f"Table {i}", role, res) for i, (_, role, res) in enumerate(tables[1:], start=3)]
        return [tables[0], ("Table 2", "selection", "—")] + rest + figures
    if case == "selection-as-appendix-2":
        return tables + [("Appendix Table 1", "robustness", "—"), ("Appendix Table 2", "selection", "—")] + figures
    if case == "appendix-gap":
        return tables + [("Appendix Table 2", "selection", "—")] + figures
    raise ValueError(case)


@pytest.mark.parametrize("venue", ["journal", "law-review"])
@pytest.mark.parametrize("case,fragment", [
    ("selection-as-table-1", "Table 1 must be the summary-statistics table"),
    ("selection-as-main-table-2", "belongs in Appendix Table 1"),
    ("selection-as-appendix-2", "the sample-selection table must be Appendix Table 1"),
    ("appendix-gap", "numbered"),
], ids=["selection-as-table-1", "selection-as-main-table-2", "selection-as-appendix-2", "appendix-gap"])
def test_paper_exhibits_places_the_selection_table_in_the_appendix(tmp_path, venue, case, fragment):
    r = _run_plan(tmp_path, _venue_exhibits(_selection_rows(venue, case), venue))
    assert r.returncode == 1, f"expected a finding ({fragment}):\n{r.stdout}{r.stderr}"
    assert _examined(r) == 1 and "ds-paper-exhibits" in r.stdout and fragment in r.stdout, r.stdout
