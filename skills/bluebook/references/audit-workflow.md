# Bluebook Footnote Audit Workflow

Systematic Bluebook 21st edition compliance audit for law review manuscripts in DOCX format.

**Announce:** "Using the bluebook skill's audit workflow to run a systematic Bluebook compliance check."

## Overview

Seven-phase linear workflow: Extract -> Check -> Report -> Correct -> Verify -> Archive -> Cross-Refs

```
bluebook skill audit workflow -> extract -> check -> report -> [USER REVIEWS] -> correct -> verify -> archive -> crossrefs
bluebook skill audit workflow, fix pass -> diagnose -> route to {re-check, re-correct, re-verify}
```

## Phase Summary

| Phase | Responsibility | Gate |
|-------|---------------|------|
| Extract | Parse DOCX -> structured JSON with formatting | `footnotes_data.json` exists, all FNs extracted |
| Check | Mechanical checks → Gemini Batch per-footnote → Claude cross-footnote review | `audit_findings.json` exists, ALL FNs covered, three-layer merge complete |
| Report | Present findings to user for review | `AUDIT_REPORT.md` exists, user acknowledges |
| Correct | Apply fixes to DOCX via lxml | Corrected DOCX exists, fix counts match |
| Verify | Re-scan to confirm fixes applied | Zero remaining issues in re-scan |
| Archive | perma.cc URL archiving | All URLs archived, links written to DOCX |
| Cross-Refs | Convert supra/infra notes to NOTEREF fields | All cross-refs are auto-updating fields |

## How to Start

1. User provides a DOCX file path
2. Workflow creates `scratch/` directory for intermediate artifacts
3. Proceeds through phases sequentially

### Step 0: Source-level lint (only if `drafts/*.md` markdown sources exist)

Run the source linter first; it catches issues easier to fix in source than in the compiled DOCX:

- **Signal italicization**: wraps `see` / `see also` / `cf.` / `e.g.` / `but see` / `see generally` in `*...*` when adjacent to a Pandoc citation.
- **Stacked footnotes**: flags adjacent `[^1][^2]` references; Bluebook prefers one merged footnote.
- **Subpart syntax**: flags `Part X §Y` and `§A` cross-references; recommends `Part X.Y` letter notation. Statute cites (`§ 216(1)`, `§ 78m(d)`) are skipped.

```bash
# Rewrite signals in place + report stacked footnotes and subpart refs:
uv run "${CLAUDE_SKILL_DIR}/scripts/bluebook_signal_linter.py" drafts/*.md

# Dry run, report only, no writes:
uv run "${CLAUDE_SKILL_DIR}/scripts/bluebook_signal_linter.py" --check drafts/*.md
```

Stacked-footnote and subpart-syntax findings need human judgment; surface them to the user rather than auto-fixing.

### Scratch artifacts

Create `scratch/` next to the DOCX:

- `scratch/footnotes_data.json`: extracted footnotes with formatting
- `scratch/audit_findings.json`: all audit findings
- `scratch/AUDIT_REPORT.md`: human-readable report
- `scratch/url_inventory.json`: URLs for archiving
- `scratch/permacc_archives.json`: archiving progress

## Iron Law: All footnotes must be checked

Audit every footnote in the document, with no subsets and no sampling.

Auditing only "major-severity" footnotes or a random sample guarantees missed errors. The formatted Gemini audit covers all footnotes, not just previously flagged ones.

Skipping footnotes does not help the user: missed errors go to publication and embarrass them.

## Iron Law: Formatted text for the Gemini audit

Send Gemini text with formatting markup for typeface auditing, never plain text, because Gemini cannot see typeface in plain text.

Plain text produces 10-20x false positives because Gemini cannot see what is already italic/small caps/roman. Inline markup (`*italic*`, `[SC]small caps[/SC]`) reduces false positives from ~400 to ~20 for a 239-footnote document — measured on gemini-2.5-flash, so on the current `judgment` role it is an estimate, not a measurement.

## Iron Law: Verify after corrections

After applying corrections, re-run the scanner to verify the fixes were applied.

NBSP characters, run boundaries, and cross-run text cause silent failures. A fix that "applied" in code may not have actually changed the DOCX. The re-scan is required.

## Iron Law: Mechanical findings override Gemini

Never drop a mechanical finding just because Gemini didn't flag it: the mechanical checks are deterministic and Gemini misses many signal issues.

Deterministic checks (signal italic, terminal periods, Id. chains) are 100% reliable. Gemini misses ~30% of signal formatting issues because it focuses on citation-level analysis and lacks a dedicated signal-checking output field. During merge/dedup, mechanical findings are authoritative for their rule categories. Gemini adds value only for judgment calls (source type classification, abbreviation tables).

Previous failure: Gemini reported FN103 as having only typeface issues on article titles, completely missing that "See also" was not italicized — which the mechanical checker caught.

## Iron Law: Source type classification requires human review

Gemini consistently misclassifies non-standard source types, so never auto-fix its typeface suggestions for SEC releases, executive orders, working papers, or regulatory materials.

The hardest part of a Bluebook audit is determining the correct typeface for non-standard sources. Gemini defaults to "everything should be italic or small caps" but many source types are correctly roman:
- SEC releases/rules/concept releases → roman (regulatory material, Rule 14.6)
- Executive order titles → roman (Rule 14.7)
- Working paper series designations → roman (parenthetical)
- Company names in no-action letters → roman

The audit report must separate "verified fixes" (clear violations) from "judgment calls" (source type dependent) and include a "correct as-is" section documenting why Gemini's suggestions were rejected. See `references/audit-patterns.md` for the full source type reference table.

Previous failure: Gemini flagged 10+ items as needing italic/small caps that were actually correct as roman (SEC releases, exec orders, working paper designations). Without the source type reference table, these would have been incorrectly "fixed."

## Audit Facts

- Gemini hallucinates citation formats and fabricates citation details. Its output is a lead sheet, not a verdict — run the mechanical checker independently, merge results, and spot-check before applying anything. A Gemini suggestion applied unverified is an unverified claim applied as a fix.
- Fixes cascade: a correction in one phase creates new errors in dependent phases, and every phase catches a different error type. Re-run the affected scanner after every correction pass — "earlier phases were clean" says nothing about errors the fixes just introduced.
- A hardcoded journal list and a previously-extracted `sources.bib` are both lagging records, and each one hid real errors in the same document: `J. Corp. L.` was not in `JOURNAL_NAMES`, and 19 of 53 article cites were missing from a bib extracted four months earlier. Validating a manuscript against either has the dependency backwards — it hides precisely the citations most recently reworked, which are the ones most likely to be wrong. Run `bib_gaps.py` before the small-caps check so the bib is current when the check reads it.
- The bib's `journal` field only exists on `@article` entries, so it covers article periodicals and nothing else — 23 of one document's 54 small-capped names were newspapers, magazines, blogs and book titles, which live in `@misc`/`@book`. Treating "scan the bib" as complete coverage silently exempts every book and newspaper in the manuscript.
- One wrong supra reference invalidates the reader's trust in all footnotes. Sampling, eyeballing, or marking a footnote correct without checking the reporter/volume audits a subset and asserts compliance for the whole — a claim the audit never verified. Every footnote, every phase, regardless of document length.

## Delete & Restart

If you sent plain text to Gemini instead of formatted text with footnote markers, delete the results and start over with properly formatted input, because Gemini cannot audit what it cannot parse.


---

## Entry & Source-Level Lint (Step 0)

Start a systematic Bluebook audit of a law review manuscript.

## Step 0: Source-Level Lint (if markdown drafts are available)

If the project has `drafts/*.md` markdown sources (e.g., a writing-workflow
project), run the Bluebook source linter first. It catches issues that are
easier to fix in source than in the compiled DOCX:

- **Signal italicization** — wraps `see` / `see also` / `cf.` / `e.g.` /
  `but see` / `see generally` in `*...*` when adjacent to a Pandoc citation.
- **Stacked footnotes** — flags adjacent `[^1][^2]` references; Bluebook
  prefers merging into a single footnote.
- **Subpart syntax** — flags `Part X §Y` and `§A` style cross-references;
  recommends `Part X.Y` letter notation. Statute cites (`§ 216(1)`,
  `§ 78m(d)`) are correctly skipped.

```bash
# Rewrite signals in place + report stacked footnotes and subpart refs:
uv run "${CLAUDE_SKILL_DIR}/scripts/bluebook_signal_linter.py" \
  drafts/*.md

# Dry run — report only, no writes:
uv run "${CLAUDE_SKILL_DIR}/scripts/bluebook_signal_linter.py" \
  --check drafts/*.md
```

Stacked-footnote and subpart-syntax findings require human judgment;
surface them to the user for review rather than auto-fixing.

## Step 1: Identify the DOCX

If the user hasn't specified a DOCX file, ask:

```
AskUserQuestion: "Which DOCX file should I audit?"
```

## Step 2: Set Up Working Directory

Create a `scratch/` directory next to the DOCX for intermediate artifacts:
- `scratch/footnotes_data.json` - extracted footnotes with formatting
- `scratch/audit_findings.json` - all audit findings
- `scratch/AUDIT_REPORT.md` - human-readable report
- `scratch/url_inventory.json` - URLs for archiving
- `scratch/permacc_archives.json` - archiving progress


---

# Phase 1: Extract Footnotes

Parse the DOCX file and build structured data for all subsequent phases.

## What This Phase Does

1. Parse `word/footnotes.xml` via lxml
2. Extract each footnote's runs with formatting flags (italic, small caps, bold)
3. Parse `word/_rels/footnotes.xml.rels` for hyperlink URLs
4. Build citation registry (hereinafter definitions, author-to-first-cite mapping)
5. Resolve cross-references (`supra note [_]` placeholders)
6. Extract all URLs for archiving inventory

## Script

```bash
uv run python3 "${CLAUDE_SKILL_DIR}/scripts/extract_footnotes.py" --docx <path>
```

Output: `scratch/footnotes_data.json`

## Gate: Exit Extract

Before proceeding to Check phase:
- [ ] `scratch/footnotes_data.json` exists
- [ ] Contains entries for ALL footnotes in the document (verify count)
- [ ] Each entry has `formatted_text` field with inline markup
- [ ] Citation registry has hereinafter definitions
- [ ] URL inventory extracted

**If footnote count doesn't match document:** STOP. Investigate missing footnotes before proceeding.


---

# Phase 2: Check (Mechanical + AI Audit)

Two-stage checking: Python mechanical checks catch definite errors; Gemini batch audit catches judgment-call issues.

## Stage 2a: Mechanical Checks (Python)

```bash
uv run python3 "${CLAUDE_SKILL_DIR}/scripts/scan_formatting.py" --docx path/to/file.docx
```

Checks performed on ALL footnotes:
1. **Journal name small caps** - Comprehensive pattern list (law reviews, finance journals, newspapers, periodicals, forums)
2. **Book title small caps** - Detect italic book titles that should be small caps
3. **Id. chain validation** - Rule 4.1 mechanical check (single-source predecessor)
4. **Signal italic consistency** - All signals (see, cf., e.g.) must be italic
5. **Terminal period** - Every footnote must end with a period
6. **Hereinafter consistency** - Defined at first citation, used consistently after
7. **Author name supra format** - Text before `*supra*` should be roman, not italic (unless it's a case name short form). Catches `*Manne, supra*` → should be `Manne, *supra*`
8. **Italic spillover** - Trailing/leading spaces inside italic or small caps runs (e.g., `*supra *` should be `*supra* `). These don't affect Word display but cause Gemini misparses

### Stage 2a-ii: Bibliography drift

```bash
uv run python3 "${CLAUDE_SKILL_DIR}/scripts/bib_gaps.py" \
  --docx path/to/file.docx --bib paper/references/sources.bib --out scratch/bib_additions.bib
```

`make_bib_from_docx.py` bootstraps a bib for a manuscript that has none; this is
the counterpart for every round after the first. It reports article cites present
in the footnotes and absent from the bib, and emits BibTeX for review.

Parsing is deterministic, not model-driven — a fabricated bib entry is worse than
a missing one because it looks answered. A title containing a comma ("The
Millennial Corporation: Strong Stakeholders, Weak Managers") cannot be separated
from an author list positionally, so review the emitted entries before merging.

### NBSP Handling

DOCX uses non-breaking spaces (`\xa0`) in abbreviations. ALL search functions must handle both `\x20` and `\xa0`:
- `No.\xa02106`, `Feb.\xa07`, `Oct.\xa021`
- `Wall St.\xa0J.`, `Corp.\xa0Governance`

## Stage 2b: Gemini Batch Formatted Audit

**Default: Use Gemini Batch API** (50% cheaper, handles all footnotes in one job). Fallback to sync calls if batch is unavailable.

### Step 1: Extract formatted footnotes

```bash
uv run python3 "${CLAUDE_SKILL_DIR}/scripts/gemini_audit.py" --docx path/to/file.docx --extract-only
```

This outputs a JSON file mapping footnote numbers to formatted text with inline markup:
- `*text*` = italic
- `[SC]text[/SC]` = small caps
- Plain text = roman

### Step 2: Submit Gemini Batch Job

Build a JSONL file with one request per footnote, then submit via Batch API:

```python
# Build JSONL (one line per footnote)
for fn_num, formatted_text in footnotes.items():
    request = {
        "custom_id": f"fn-{fn_num}",
        "body": {
            "contents": [{"parts": [{"text": PROMPT.format(fn_num=fn_num, formatted_text=formatted_text)}]}],
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1}
        }
    }

# Submit batch job (see /gemini-vertex skill for full pattern)
# Use examples/batch_processor.py pattern — DO NOT guess API parameters
```

Follow the `/gemini-vertex` skill's Iron Law — read `examples/batch_processor.py` before writing batch code.

**Fallback (sync):** If batch is unavailable, use:
```bash
uv run python3 "${CLAUDE_SKILL_DIR}/scripts/gemini_audit.py" --docx path/to/file.docx
```

### Gemini Prompt Focuses On:
- Source type classification (case, statute, article, book, newspaper, working paper, hearing, letter, regulation)
- Typeface correctness per Rule 2 (italic vs small caps vs roman)
- Abbreviation correctness per T6/T13
- Short form validity (cases must not use supra)

## Iron Law: Audit all footnotes

The Gemini audit must cover every footnote, not a subset, because auditing only "major" or "flagged" footnotes guarantees missed errors.

Previous failure: Auditing 45 of 239 footnotes missed 41 journal names needing small caps.

## Stage 2c: Claude Cross-Footnote Review

**Never trust a single agent.** After Gemini's per-footnote audit, Claude reviews the full set for cross-footnote patterns that per-footnote analysis misses.

Claude receives:
1. ALL formatted footnotes (fits in 1M context at ~20-40K tokens)
2. Gemini's per-footnote findings
3. Mechanical check results

**Claude reviews for:**
- **Supra chain validity** — does `supra note 42` actually point to the right source?
- **Hereinafter consistency** — defined at first citation? Used consistently after?
- **Repeated source type errors** — if Gemini misclassified one SEC release, it likely missed them all
- **Id. chain context** — predecessor footnote analysis that per-footnote Gemini can't see
- **Gemini false positive filtering** — flag Gemini suggestions that are likely wrong (SEC releases, exec orders, working papers)

**Output:** Annotated version of Gemini findings with cross-footnote issues added and false positives flagged.

## Red Flags

- Sending plain text to Gemini → always include inline markup; plain text produces 10-20x false positives without formatting info.
- Auditing a subset of footnotes → audit ALL footnotes; subsets guarantee missed errors.
- Skipping NBSP variants in mechanical checks → always try both space types; NBSPs cause silent search failures.
- Trusting Gemini results without the Claude cross-check → always run Stage 2c; per-footnote review misses cross-footnote patterns.
- Trusting Claude review without mechanical checks → mechanical checks are authoritative for their categories; Claude misses deterministic patterns.
- Skipping any stage → run all three (mechanical → Gemini → Claude); each catches a different error class.

## Merging Three-Layer Findings

**Priority order: Mechanical > Claude cross-review > Gemini per-footnote**

Mechanical checks are authoritative for deterministic rules:
- Signal italic formatting → trust mechanical checker (regex on run-level XML)
- Terminal periods → trust mechanical checker
- Id. chain validation → trust mechanical checker
- Journal/book small caps patterns → trust mechanical checker

Claude cross-review is authoritative for:
- Cross-footnote consistency (supra chains, hereinafter definitions)
- Gemini false positive filtering (source type misclassifications)
- Patterns across footnotes that per-footnote analysis misses

Gemini per-footnote is authoritative for:
- Individual source type classification (when not overridden by Claude)
- Abbreviation correctness (T6/T13 tables)
- Short form validity

**Never drop a mechanical finding because Gemini or Claude didn't flag it.** The mechanical checker catches 100% of signal issues by design.

## Gate: Exit Check

Before proceeding to Report phase:
- [ ] `scratch/audit_findings.json` exists
- [ ] Mechanical check results cover ALL footnotes
- [ ] Gemini audit results cover ALL footnotes (verify count matches extract)
- [ ] Claude cross-footnote review complete
- [ ] Findings merged (mechanical > Claude > Gemini priority)
- [ ] `bib_gaps.py` run FIRST; any emitted entries reviewed and merged
- [ ] `scan_formatting.py`'s journal list reconciled against the bib's `journal`
      values (see below)

Order matters. `bib_gaps.py` is what keeps `sources.bib` current, and the
small-caps check is only as good as the list behind it. Run the gap check first
and the bib supplies the article periodicals; run it last and the small-caps
check is validating against a record that has already fallen behind — which is
how `J. Corp. L.` survived a full audit.

Note what the bib does NOT cover: its `journal` field exists only on `@article`
entries, so newspapers, magazines, blogs and BOOK titles are absent — 23 of this
document's 54 small-capped names. Those stay the name list's job.


---

# Phase 3: Report

Generate a human-readable audit report and present to the user for review before applying corrections.

## What This Phase Does

1. Merge three-layer findings: mechanical + Gemini per-footnote + Claude cross-footnote review (**mechanical > Claude > Gemini priority** — see audit-check merge rules)
2. Categorize by issue type and severity
3. Flag items needing manual review (low-confidence cross-refs, ambiguous citations)
4. Generate `scratch/AUDIT_REPORT.md`
5. Present summary to user

### Three-Layer Merge Priority

**Mechanical > Claude cross-review > Gemini per-footnote**

- Mechanical findings (signal italic, terminal periods, Id. chains, small caps patterns) are deterministic and **must never be dropped**
- Claude cross-review adds cross-footnote patterns (supra chains, hereinafter consistency) and filters Gemini false positives
- Gemini per-footnote adds individual source type classification and abbreviation checks

## Report Structure

```markdown
# Bluebook Audit Report

## Summary
- Total footnotes: N
- Clean: N (XX%)
- Issues found: N across M footnotes

## Fix Counts by Category
| Category | Count | Auto-fixable |
|----------|-------|-------------|
| Journal name small caps | N | Yes |
| Book title small caps | N | Yes |
| Cross-reference resolution | N | Yes (high confidence) |
| Id. chain errors | N | Partial |
| Signal formatting | N | Yes |
| Terminal periods | N | Yes |
| Typeface errors (other) | N | Manual |

## Issues by Footnote
[sorted by footnote number]

## Items Needing Manual Review
[low-confidence cross-refs, ambiguous citations, judgment calls]

## Correct As-Is (Gemini False Positives)
[Items Gemini flagged but are actually correct, with reasoning]
[Group by source type: SEC releases (roman), exec orders (roman), etc.]
[Reference: audit-patterns.md Source Type Typeface Reference table]
```

### Why "Correct As-Is" Matters

Many Gemini suggestions are wrong — especially for non-standard source types (SEC releases, exec orders, working paper designations). Documenting WHY these are correct:
1. Prevents re-flagging if someone re-runs the audit
2. Forces the reviewer to consciously evaluate each judgment call
3. Creates a record of the source type classification decisions

## Gate: Exit Report

This is a **user gate**. The workflow pauses here.

- [ ] `scratch/AUDIT_REPORT.md` exists
- [ ] User has reviewed the report
- [ ] User approves proceeding to corrections

**Do NOT proceed to corrections without user acknowledgment.**


---

# Phase 4: Correct

Apply approved corrections to the DOCX file via lxml XML manipulation.

## What This Phase Does

1. Back up the original DOCX
2. Apply corrections in order:
   a. Cross-reference resolution (fill `[_]` placeholders)
   b. Small caps for journal/periodical names (run-splitting)
   c. Small caps for book titles (italic -> small caps)
   d. Signal italic fixes
   e. Id. chain corrections
   f. Terminal period additions
   g. Other typeface fixes
3. Write corrected DOCX

## Run-Splitting Approach

When formatting a substring within a larger run:
1. Find the run containing the target text
2. Split into 3 runs: prefix (original) + target (new format) + suffix (original)
3. Clone `rPr` from original run via `deepcopy`
4. Add new formatting only to target run
5. Set `xml:space="preserve"` on all `<w:t>` elements

## Critical Gotchas

### NBSP Variants
All search operations must handle `\xa0` (non-breaking space):
```python
def find_in_run(text, target):
    if target in text:
        return text.find(target)
    nbsp_target = target.replace(' ', '\xa0')
    if nbsp_target in text:
        return text.find(nbsp_target)
    # Try regex with [\s\xa0] for mixed
    import re
    pattern = re.escape(target).replace(r'\ ', r'[\s\xa0]')
    m = re.search(pattern, text)
    return m.start() if m else -1
```

### footnoteRef Space Run Bug
The run after `<w:footnoteRef/>` often contains the full footnote text, not just a space. When replacing entire footnote content, keep ONLY the footnoteRef run and add an explicit space run.

### Cross-Run Text
`supra note 10` spans italic + roman runs. Target the specific run containing the text you need to change (e.g., just "note 10" in the roman run).

### Multi-Split Footnotes
Some footnotes need multiple formatting changes in the same run (e.g., FN91: italic the letter title AND small-caps the annual report title, both in one roman run). Process splits **sequentially left-to-right**:
1. First split creates 3 new runs from the original
2. Second split finds target text in one of the NEW runs and splits again
3. The `find_run()` search re-scans the footnote element each time, so it finds the new runs

Example: `Jamie Dimon, Chairman & CEO Letter to Shareholders, in JPMorgan Chase & Co., 2023 Annual Report 1 (2024)`
- Split 1: "Chairman & CEO Letter to Shareholders" → italic (creates 3 runs)
- Split 2: "JPMorgan Chase & Co., 2023 Annual Report" → small caps (splits the third run from Split 1)

### Italic Spillover Cleanup
After all substantive fixes, clean up trailing/leading spaces in italic runs. Word displays these fine, but they cause Gemini annotation issues on re-audit:
```python
# Find italic runs with trailing spaces
if text.endswith(' ') and is_italic:
    t.text = text.rstrip(' ')
    # Insert a new roman space run after
```

## Iron Law: Verify every fix

After each category of corrections, verify the fix was applied by reading back the modified XML, because silent failures from NBSP, run boundaries, or wrong-run targeting are common.

Skipping read-back verification does not help the user: those silent failures leave errors in their document.

## Correction Facts

- NBSP characters and run boundaries cause silent failures and wrong-run targeting — code that "applied" is not code that worked. A fix reported without XML read-back is an unverified claim presented as a correction.
- Verification batched to the end can't attribute a failure to the fix that caused it; verify after each category.
- Every footnote has a unique run structure — a pattern that worked on the last footnote proves nothing about this one.
- One XML corruption destroys the whole document; skipping the backup gambles the user's manuscript to save seconds.

## Gate: Exit Correct

Before proceeding to Verify phase:
- [ ] Backup DOCX exists (original preserved)
- [ ] Corrected DOCX exists
- [ ] Per-category fix counts logged
- [ ] Spot-check verification passed (at least 5 random fixes checked)


---

# Phase 5: Verify

Re-scan the corrected DOCX to confirm all fixes were applied and no new issues were introduced.

## What This Phase Does

1. Re-extract all footnotes from the corrected DOCX
2. Re-run mechanical checks (small caps scanner, signal checker, etc.)
3. Compare findings against the original audit - all flagged issues should now be clean
4. Report any remaining issues

## Verification Checks

1. **Formatting scanner**: Re-run `scan_formatting.py --docx corrected.docx` - expect 0 findings (or only known false positives like "Institutional Investors" in titles)
2. **Cross-reference check**: All `[_]` placeholders should be resolved
3. **Signal formatting**: All signals should be italic
4. **Terminal periods**: All footnotes should end with periods
5. **Id. chains**: All id. references should have single-source predecessors
6. **Gemini re-audit on fixed footnotes**: Re-run `gemini_audit.py --subset [all previously flagged FNs]` to catch issues introduced by fixes or missed in the initial pass

### Re-Scan Catches Real Issues

In the "Other People's Votes" audit, the Gemini re-scan on fixed footnotes caught a Wells Fargo press release title (FN206) that wasn't in the original "judgment call" list — it was in the same footnote as other fixes but wasn't flagged initially. The verify phase is not ceremonial; it finds real issues.

## Iron Law: The re-scan is not optional

The verify phase must re-run the scanner on the corrected DOCX, because skipping verification misses small-caps fixes.

If the re-scan finds issues, go back to the Correct phase. Do not proceed to Archive with unresolved issues.

## Red Flags

- Skipping the re-scan because "all fixes applied" → run the scanner; silent fix failures are common.
- Dismissing remaining findings as false positives → investigate each one; some "false positives" are real.
- Proceeding to Archive with >0 real issues → fix them first; uncorrected issues persist forever.

## Gate: Exit Verify

Before proceeding to Archive phase:
- [ ] Re-scan completed on corrected DOCX
- [ ] Zero remaining issues (or all remaining are confirmed false positives)
- [ ] If issues found: returned to Correct phase and re-verified

---

# Phase 6: Archive (Perma.cc)

Use the `permacc` skill (`skills/permacc/scripts/permacc.py --auto-folder`) to archive non-permanent URLs under the institutional sponsored folder. To write archived perma.cc links back into DOCX footnotes, use:

```bash
uv run python3 "${CLAUDE_SKILL_DIR}/scripts/permacc_archive.py" --docx <path> --data scratch/footnotes_data.json --write-docx
```

---

# Phase 7: Cross-References (NOTEREF Fields)

See `references/audit-crossrefs.md` for the canonical NOTEREF conversion and drift-correction pipeline (`create_crossrefs.py`, `audit_crossref_targets.py`, `bib_integrate.py`, `make_bib_from_docx.py`, `sync_crossrefs.sh`).


---

## Source Type Typeface Reference (Rule 2.1 for Law Review Footnotes)

The hardest part of the Gemini audit is source type classification. Gemini consistently misclassifies non-standard sources. This reference table is authoritative.

### ITALIC (titles of articles, named documents, speeches)

| Source Type | Example | Rule |
|-------------|---------|------|
| Law review article title | *The Power of Proxy Advisors* | 16.1 |
| Newspaper article title | *Exclusive: White House Explores Rules...* | 16.6 |
| Blog post / client alert title | *What's Going On with the SEC's Proxy Advisor Rules?* | 18.2 |
| Speech / remarks title | *Remarks at the 2025 Institute for Corporate Counsel* | 17.1.5 |
| Press release title | *Deutsche Börse to Acquire ISS* | 17.1.3 |
| Letter / testimony title (within larger work) | *Chairman & CEO Letter to Shareholders* | 15.5.1 |
| Case names | *Smith v. Jones* | 10.2.1 |
| Signals (see, cf., e.g.) | *See also* | 1.2 |
| Short form signals (id., supra, infra) | *supra* note 42 | 4.1, 4.2 |

### SMALL CAPS (titles of books, reports, periodicals)

| Source Type | Example | Rule |
|-------------|---------|------|
| Book title | [SC]The Modern Corporation and Private Property[/SC] | 15.1 |
| Law journal name | [SC]U. Pa. L. Rev.[/SC] | 16.1 |
| Newspaper name | [SC]Wall St. J.[/SC] | 16.6 |
| Institutional report title (GAO, CRS) | [SC]Proxy Advisor Regulation...[/SC] | 15 |
| Annual report title | [SC]JPMorgan Chase & Co., 2023 Annual Report[/SC] | 15 |
| Named blog / podcast (as periodical) | [SC]Shareholder Primacy[/SC] | 16 (by analogy) |

### ROMAN (regulatory materials, designations, series names)

| Source Type | Example | Why Roman |
|-------------|---------|-----------|
| Executive order title | Protecting American Investors... | Rule 14.7 |
| SEC release / rule title | Commission Guidance Regarding... | Rule 14.6 (regulatory material) |
| SEC concept release title | Concept Release on the U.S. Proxy System | Rule 14.6 |
| Federal Register entry title | Proxy Voting Advice, 87 Fed. Reg. | Rule 14.6 |
| Working paper series designation | Eur. Corp. Governance Inst., Fin. Working Paper No. 975/2024 | Rule 17 (parenthetical) |
| ECGI / NBER paper number | ECGI Law Working Paper No. 875/2025 | Series designation |
| Company name in no-action letter | Exxon Mobil Corp., SEC No-Action Letter | Rule 14.6 |
| Statute / bill title | Protecting Americans' Retirement Savings Act | Rule 12.4 |
| Comment letter title | Comments on Proposed Amendments | Rule 17 (letter) |
| Webpage description (untitled) | Issuer Data Verification (IDR) | Rule 18.2 |
| Author name before *supra* | Levine, *supra* note 13 | Rule 4.2 |
| Hereinafter short forms | GAO Report, CRS Report | Rule 4.2(b) |

### Common Gemini Misclassifications

Gemini consistently gets these wrong. When reviewing Gemini suggestions for these source types, default to the table above:

1. **SEC releases/rules** — Gemini says italic; actually roman (regulatory material)
2. **Executive orders** — Gemini says italic; actually roman (Rule 14.7)
3. **Working paper series names** — Gemini says small caps; actually roman (parenthetical designation)
4. **Company names in no-action letters** — Gemini says italic; actually roman
5. **Author names before supra** — Gemini doesn't flag italic author names; they should be roman
