---
name: cite-check
description: "ALWAYS use when a draft's citations need checking against what the sources actually say OR whether cited references exist — 'check citations', 'check my cites', 'verify cites', 'verify my sources', 'are my cites real', 'did I make this cite up', 'fact-check the footnotes', 'cite-check', 'run citation review', 'are my citations grounded', 'does this source actually support that claim', 'does source X support claim Y', 'what does source X say about Y', 'check this quote against the source', 'did I cite that right', 'make sure the cites hold up before I send this'. Use proactively before a draft goes out. NOT for Bluebook formatting (use bluebook)."
user-invocable: true
---

# Citation Verification

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

Check each citation in pandoc-flavored markdown drafts against the full text of the source it cites, and write a REVIEW-CITES.md report (rendered from the run record `REVIEW-CITES.json`). Each source's text is sent inline, one `(section, paragraph, sentence)`-tagged line per sentence; the evidence in the report is the source text the model's tags name, so every passage it shows is verbatim.

Design adapted from Google's Scientific Literature plugin (Apache-2.0).

## Prerequisites

- `GOOGLE_API_KEY` env var set (Google AI Studio; on this machine: `export GOOGLE_API_KEY="$(cat $GEMINI_API_KEY_FILE)"`)
- Bun runtime
- `uv` on PATH: PDFs are read by `extract-pdf-text.py` under `uv run --with pymupdf4llm`, which supplies pymupdf4llm on the fly (nothing to install)
- poppler's `pdftotext`, the fallback when pymupdf4llm yields no text
- `rclone` with a `google-drive:` remote configured (used to bypass Google Drive FUSE deadlocks)
- `readwise` CLI installed and authenticated (for Readwise article export in source materialization)
- One or more `.bib` files with `file` fields mapping bibkeys to source PDFs or `.md` files (e.g., Paperpile's `paperpile.bib`)

## Source Materialization

Before running cite-check, materialize all sources locally:

```bash
cd ${CLAUDE_SKILL_DIR}
bun materialize-sources.ts \
  --bib ~/Google\ Drive/My\ Drive/resources/Paperpile/paperpile.bib \
  --bib ./references/sources.bib \
  --refs ./references \
  --drafts ./drafts \
  --debug
```

This populates `references/` with local copies of all cited sources:
- **Paperpile PDFs** → batch `rclone copy` from Google Drive → `references/<bibkey>.pdf`
- **Readwise articles** (reports, news, speeches without PDFs) → search by title, export markdown → `references/<bibkey>.md`
- **Gaps** → printed at the end for manual action (Obsidian web clipper or manual sourcing)

## Usage

```bash
cd ${CLAUDE_SKILL_DIR}
bun install  # first time only

# Single bib file
bun cite-check.ts --bib ~/Google\ Drive/My\ Drive/resources/Paperpile/paperpile.bib --drafts <path-to-drafts>

# Multiple bib files (Paperpile + project-local; first bib wins on duplicate keys)
bun cite-check.ts \
  --bib ~/Google\ Drive/My\ Drive/resources/Paperpile/paperpile.bib \
  --bib ./references/sources.bib \
  --drafts <path-to-drafts>
```

### CLI Flags

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--bib <path>` | Yes | -- | Path to .bib file (repeatable; first wins on duplicate keys) |
| `--drafts <dir>` | No | `./drafts` | Directory with markdown draft files |
| `--out <path>` | No | `<drafts>/REVIEW-CITES.md` | Output report path |
| `--limit <n>` | No | all | Check only the first N citations (smoke test) |
| `--dry-run` | No | false | Print the triage prompts and each cited source's file; send nothing |
| `--sequential` | No | false | Direct `generateContent` calls one at a time instead of the Batch API |
| `--fast` | No | false | Direct `generateContent` calls, 10 at a time, instead of the Batch API |
| `--retry-model <model>` | No | the `pro` role | Re-judge INCONCLUSIVE points with a stronger model; its answer is kept only when SUPPORTED |
| `--existence` | No | false | Append a field-level CrossRef/OpenAlex check of every cited bib entry |
| `--findings <path>` | No | -- | Also write an `audit-findings/1` document for the audit viewer |
| `--audit` | No | false | Report which cited sources have a local file, then exit; no Gemini calls |
| `--debug` | No | false | Verbose logging |

`--store` is retired and exits with an error: cite-check has no File Search store. The check never reads a leftover `drafts/.cite-check-store.json`; delete it.

### Ask Mode: Targeted Source Queries

Ask a specific question about a single source:

```bash
# Does Bebchuk2019 support a specific claim?
bun cite-check.ts ask @Bebchuk2019-uq "do expense ratios fall since 2010?" --bib paperpile.bib

# What does a source say about a topic?
bun cite-check.ts ask @Brav2022-ht "what are retail turnout rates?" --bib paperpile.bib --bib sources.bib
```

The `ask` mode uploads the single source PDF via the Gemini Files API (upload manifest cached 48h beside the first bib), queries Gemini with an inline file reference, and prints the answer with supporting passages to stdout. No report is generated.

### Cross-Directory File Resolution

When multiple `--bib` files are provided, file paths are resolved across all bib directories. This handles the common case where a project-local `sources.bib` has `file = {All Papers/...}` paths that are relative to the Paperpile folder rather than the project's `references/` directory. The tool tries each bib directory as a fallback when the primary path doesn't exist on disk.

## How It Works

1. **Extract citations** — pandoc `[@bibkey]` and `@bibkey` cites plus their short forms (below); the claim is the sentence around the cite.
2. **Triage gate** — one request per 25 cites splits each cite into attributed points and flags each point:
   - `directly_verifiable`: checkable against the cited work alone, without other sources, opinion or interpretation, judged by what the draft says the work contains;
   - `unambiguously_attributed`: the draft clearly assigns the point to this cite.

   Only points with both flags true are judged. The rest are NOT_CHECKABLE, listed with the reason and never sent. The gate fails open: a cite the triage reply omits, or every cite of a triage request that fails or returns unparseable JSON, is judged whole.
3. **Load source text** — from each cited bibkey's `file`: `.md`, `.markdown` and `.txt` are read as they are; a PDF goes through pymupdf4llm (via uv), then `pdftotext -layout`. Text is read fresh every run; none is cached. No local file, another file type, or no extractable text → NO_FULLTEXT.
4. **Tag sentences** — every sentence becomes a line `(section, paragraph, sentence) text`. `#`–`###` headings open sections, blank lines split paragraphs, and abbreviations (`Id.`, `v.`, `U.S.`, `No.`, `et al.`, initials) never end a sentence.
5. **Judge in batches of 8** — up to 8 points per request, all against one source's tagged text. A point the reply leaves out is re-sent alone; one still unanswered is ERROR.
6. **Resolve evidence** — the model returns sentence tags (paragraph tags when one sentence is too narrow) and the report shows the text those tags name. A SUPPORTED verdict whose tags name nothing in the source is downgraded to INCONCLUSIVE with the note `no valid evidence tags`.
7. **Combine compound cites** — a point from `[@a; @b]` is judged against each source and is SUPPORTED if any one source supports it; the row names that source.
8. **Write the run record** `REVIEW-CITES.json`, then REVIEW-CITES.md (and `--findings`) rendered from it.

### Verdicts

| Status | Meaning |
|--------|---------|
| SUPPORTED | The source states the point or plainly entails it; the evidence is quoted from it verbatim |
| INCONCLUSIVE | Not supported by, or not confirmable from, this source |
| NOT_CHECKABLE | Held back by the gate: not directly verifiable, not unambiguously attributed, or an unresolved short form |
| NO_FULLTEXT | No local text for any source the point cites; run `recheck` |
| ERROR | No verdict came back, even when the point was sent alone |

The judge has two verdicts, applied per point. A cite that makes three assertions becomes three points, so partial support reads as "2 of 3 points SUPPORTED", which says more than a single "partial" verdict on the whole cite. The negative is INCONCLUSIVE, not "unsupported": reading one source's text can show that the text does not confirm a point, never that the source refutes it. Treat INCONCLUSIVE as "read the source", not "the cite is wrong".

### Short Forms

- `Id.` / `Ibid.` (any case, italicised or not) → the bibkey of the immediately preceding citation. After a compound cite it is unresolved (`ambiguous Id.`), as it is after an unresolved short form or with no citation before it (`Id. with no antecedent`).
- `Author, supra note N` → the cite in footnote N whose bib `author` contains that surname. Footnotes are numbered by the order of their `[^id]` markers in the body.
- `Author, supra` → the already-cited bibkey whose bib `author` contains the surname.
- Either supra form matching no bibkey, or more than one, is unresolved.
- A pinpoint (`at 5`) becomes the locator. An unresolved short form is never sent; it is listed under `## Unresolved short forms`.

### NO_FULLTEXT: Recheck

Sources with no local text are listed under `## No full text`, each with its reason, such as no bib entry, no `file` field, file not found, or no text extracted. Run `recheck` (below) to fetch them and re-judge only their points. For a source recheck cannot get, use the fetch-paper skill by hand, point the bib entry's `file` field at the PDF, and rerun.

## Recheck: Fetch Missing Sources

```bash
bun cite-check.ts recheck --bib paperpile.bib --drafts ./drafts [--findings findings.json] [--proxy-pages 200]
```

Reads `<out>.json`, fetches every source a NO_FULLTEXT point cites, re-judges those points through the same tagged-text verdict path (retry model included), and rewrites the json, the md and, with `--findings`, the findings. Every other point is left byte-identical. Bib files are only read, for DOI and title.

- **Routes, in order, one source at a time:** `paperpile fetch <bibkey>` (with the bib that defines the key), then `fetch-paper-oa` (DOI, else title), then `fetch-paper-browser https://doi.org/<doi>` (the proxy; skipped without a DOI). A route counts only when its file starts with `%PDF`.
- **Proxy page budget:** `--proxy-pages <n>` (default 200) caps the pages fetched through the proxy, counted with `pdfinfo`. The budget is checked before each proxy call; once it is reached, later sources still try Paperpile and OA but not the proxy, and end `missing` with `deferred: proxy page budget (<n>) reached`. Raise it on a later run to continue.
- **Files** land in `--fetch-dir` (default `<drafts>/../references/fetched`) as `<bibkey>.pdf`.
- **Sources** are marked `fetched` with the route, or `missing` with a reason naming every route's outcome. A fetched PDF with no extractable text stays `missing`.
- **stderr** prints `before:` and `after:` status counts and a per-source route table.
- Takes `--out`, `--sequential` and `--fast` as the main command does.

### Bib File Format

The `--bib` flag expects a `.bib` file where entries have a `file` field with a path relative to the bib file's directory. Paperpile's exported `paperpile.bib` follows this convention:

```bibtex
@article{Smith2020-ab,
  author = {Smith, Jane and ...},
  title = {{A Study of Widgets}},
  file = {All Papers/S/Smith et al. 2020 - A Study of Widgets.pdf},
  year = {2020}
}
```

All bib entries are parsed; only sources for bibkeys cited in the drafts are read.

### Citation Features

- Bracketed `[@key]` and in-text `@key` citations
- Locators: `[@key, p. 42]`
- Compound cites: `[@a; @b]` (each point judged against every source)
- Footnote indirection: citations in `[^id]:` footnote bodies
- Short forms: `Id.`, `Ibid.`, `Author, supra note N`, `Author, supra`
- Bluebook signals: `see`, `cf.`, `see also`, etc. (passed to the gate and the judge as how the draft offers the source)
- Parenthetical extraction: `[@key] (holding that X)`

## Output

`REVIEW-CITES.json` (`cite-check-run/1`, beside the md: `<out>` with `.json` for `.md`) is the run record: every point with its stable id, status, evidence (with parallel `evidenceBibkeys`), and rationale, and every needed source with `fulltext: original | fetched | missing`, plus a route and reason. The md and the findings are rendered from it, so edit neither by hand.

`--findings <path>` writes `audit-findings/1` for the audit viewer: one `ms:<draft>` document per draft, one `src:<bibkey>` document per source carrying a `fulltext: {status, route, reason}` marker, and one claim finding per SUPPORTED, INCONCLUSIVE or NO_FULLTEXT point. NOT_CHECKABLE and ERROR points are omitted: the viewer has no verdict for them.

REVIEW-CITES.md with:
- A header naming the judge and retry models and the files, citations and points scanned
- `## Summary` — count per status
- `## Details` — one row per point: `| Status | File:Line | Bibkey | Point | Evidence | Rationale |`
- `## Not checkable` — gated points with the gate's reason
- `## No full text` — each missing source with its reason
- `## Fetched sources` — sources `recheck` fetched, with their route and path
- `## Unresolved short forms`
- `## Reference existence` — with `--existence` only

## Batch Mode (Default)

By default, all verdict requests go to Gemini as one Batch API job of inlined requests, keyed `<bibkey>#<chunk>`. If the job fails, the same requests are sent directly. Triage requests are always direct.

```bash
# Default (batch)
bun cite-check.ts --bib paperpile.bib --drafts ./drafts

# Sequential (one request at a time, useful for debugging)
bun cite-check.ts --bib paperpile.bib --drafts ./drafts --sequential
```

`--sequential` sends each request as its own `generateContent` call, one at a time; `--fast` sends them 10 at a time. Use either when a batch job is too slow or hits rate limits.

## Reference Existence (`--existence`)

Runs the field-level CrossRef/OpenAlex check (`${CLAUDE_SKILL_DIR}/existence.ts`) on every cited bibkey and appends `## Reference existence`: a `| Bibkey | Status | Failing fields |` table with statuses CORRECT, MINOR_INCONSISTENCY, MAJOR_INCONSISTENCY and SKIPPED, then a `Needs web search:` line. Web-search only the keys on that line. Standalone CLI usage, matching rules, status meanings, and WRDS federal-case existence lookup live in `references/existence.md`. `CROSSREF_MAILTO` is optional: when set, it is sent as the contact address on CrossRef and OpenAlex requests.

## Audit Mode

Run `--audit` before checking citations to see which sources are available and which need to be added:

```bash
bun cite-check.ts --bib paperpile.bib --bib sources.bib --drafts ./drafts --audit
```

The audit checks each cited bibkey for a file on disk (via bib `file` field with cross-directory resolution). Missing sources should be added to Paperpile.

Exit code is 1 if any sources are missing, 0 if all sources are available. No Gemini calls are made.

## Google Drive FUSE Bypass

Files stored on Google Drive Desktop's FUSE mount (`~/Google Drive/My Drive/`) are subject to EDEADLK deadlocks when accessed concurrently or when not locally cached. The tool detects Google Drive paths — including through symlinks (e.g., `references/All Papers → ~/Google Drive/.../Paperpile/All Papers`) — and uses `rclone` to copy them to a local cache (`~/.cache/cite-check-pdfs/`) before text extraction or ask-mode upload. Requires `rclone` with a `google-drive:` remote configured.

## Architecture

```
cite-extract.ts          -- Citation and short-form extraction (no I/O)
claim-gate.ts            -- Triage prompt, schema and parser; checkable vs not-checkable split
source-text.ts           -- Full text per bibkey: .md/.txt read, PDF via extract-pdf-text.py then pdftotext
extract-pdf-text.py      -- PDF to markdown via pymupdf4llm (run under uv)
sentence-tags.ts         -- (section, paragraph, sentence) tagging and evidence-tag resolution
verdict-batch.ts         -- Verdict prompt for up to 8 claims, schema, parser
gemini.ts                -- Gemini client, bib parsing, JSON requests and Batch API, ask-mode upload, rclone FUSE bypass
materialize-sources.ts   -- Copy Paperpile PDFs + Readwise articles to references/
cite-check.ts            -- CLI orchestrator (extract -> triage -> load + tag -> judge -> record -> report)
findings.ts              -- Run record (cite-check-run/1) read/write; audit-findings/1 export
fulltext-fetch.ts        -- Sequential paperpile -> OA -> proxy fetcher with the proxy page budget
recheck.ts               -- `recheck` subcommand: fetch NO_FULLTEXT sources, re-judge only their points
existence.ts             -- Field-level CrossRef/OpenAlex reference existence check (`--existence` or standalone)
```
