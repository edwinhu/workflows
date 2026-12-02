---
name: audit-viewer
description: "Use when the user asks to 'publish audit findings for review', 'publish the cite-check results', 'share findings with coauthors', 'open the audit viewer', 'review cite-check findings', 'review provenance findings', 'coauthor review of cite-check or provenance findings', 'read back review marks', 'pull reviewer marks', 'build a fix list', or 'collect coauthor judgments' on an existing audit run. NEGATIVE ROUTING: running the audit itself is cite-check (citation verification) or batch-router's verify_provenance.py (extraction provenance), not this skill."
user-invocable: true
---

# Audit Viewer

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

Publish normalized `audit-findings/1` findings (`references/findings.schema.json`) as an interactive `claude-artifacts` review app with PDF quote highlighting and multi-reviewer marks, then read marks back into a fix list.

## Prerequisites

- **`claude-artifacts` MCP tools:** `publish_files`, `publish_version`, `declare_capabilities`, `upload_asset`, `db_list`, `db_profiles`.
- **Persona agents:** a session running as a persona agent needs `mcp__claude-artifacts__*` in that agent's `tools:` list; without it, the `claude-artifacts` MCP tools are unavailable.
- **Skill dependencies:** if `pdfjs-dist` is not yet installed under `${CLAUDE_SKILL_DIR}`, run `bun install --cwd "${CLAUDE_SKILL_DIR}" --frozen-lockfile` once before bundling.

## Publish Procedure

Follow these steps in order. One artifact per audit run: record the artifact slug beside the producer's output so a re-run republishes the same artifact and preserves existing marks (finding IDs are deterministic hashes of producer name, `refIds`, finding text, and anchor quote).

1. **Adapt and validate findings.** Run the producer's adapter, then validate the output against `audit-findings/1`.
   - Google `citation_checker` run (`extraction.json`, `verification.json`, `fact_check.json`, plus optional `manuscript.pdf` and `ref-N.pdf`):
     ```bash
     bun "${CLAUDE_SKILL_DIR}/adapters/google-citation-checker.ts" \
       --run <RUN_DIR> \
       --out <FINDINGS_JSON> \
       [--title "<TITLE>"]
     ```
   - Provenance verifier output (`records.jsonl`, `verified.jsonl`, `summary.json`):
     ```bash
     bun "${CLAUDE_SKILL_DIR}/adapters/provenance.ts" \
       --records <IN_JSONL> \
       --verified <OUT_JSONL> \
       --summary <SUMMARY_JSON> \
       --out <FINDINGS_JSON> \
       [--title "<TITLE>"]
     ```
   - Validate (exit 0 = valid, 1 = schema errors on stderr, 2 = usage or unreadable input; stop on non-zero):
     ```bash
     bun "${CLAUDE_SKILL_DIR}/schema.ts" validate <FINDINGS_JSON>
     ```

2. **Build the bundle into `${TMPDIR}`.**
   ```bash
   bun "${CLAUDE_SKILL_DIR}/build-bundle.ts" \
     --findings <FINDINGS_JSON> \
     --out "${TMPDIR:-/tmp}/audit-bundle-<run>"
   ```
   Writes `index.html`, `viewer.js`, `viewer.css`, `findings.json`, `docs.json` (`{}`), `pdf.min.mjs`, `pdf.worker.min.mjs`, and `LICENSE-pdfjs.txt` (pdf.js and its worker ship inside the bundle because the artifact CSP blocks cross-origin fetches and workers).

3. **Publish with `publish_files`.** Publish the bundle directory as a new artifact, or pass the run's existing slug on a re-run. Record the returned slug beside the producer's output so future re-runs target the same artifact.

4. **Declare capabilities with `declare_capabilities`.** Apply this exact capability declaration to the slug:
   ```json
   {
     "db": {
       "rules": [
         { "path": "marks", "read": "view", "write": "owner" },
         { "path": "marks/{self}", "read": "view", "write": "interact" }
       ]
     },
     "user": { "scopes": ["profile"] },
     "sample": {},
     "assets": {}
   }
   ```

5. **Upload PDFs with `upload_asset`.** Upload `manuscript.pdf` and each available source PDF named by `documents[].file` in `findings.json`. Write the returned URLs to a temp JSON map `${TMPDIR:-/tmp}/assets.json` keyed by `documents[].id` (`{ "<documentId>": "<assetUrl>" }`). Omit documents with no PDF; the viewer renders "No PDF for this document" for them while keeping all other controls usable.

6. **Bind asset URLs with `set-docs.ts` and republish `docs.json`.**
   ```bash
   bun "${CLAUDE_SKILL_DIR}/set-docs.ts" \
     --bundle "${TMPDIR:-/tmp}/audit-bundle-<run>" \
     --assets "${TMPDIR:-/tmp}/assets.json"
   ```
   Exits 1 if any key is not a `documents[].id` in `findings.json`. Republish only `docs.json` with `publish_files` (patch mode, the default) on the same slug, passing the version the previous step returned as `base_version`; `publish_version` cannot do this, because it replaces the page HTML.

7. **Report the artifact URL** and the recorded slug to the user.

## Read-Back Procedure

1. **List reviewer marks with `db_list`** on collection `marks` for the artifact slug. Write the returned array (`[{"id": "<userId>", "data": {"marks": {...}}}]`) to a temp file `${TMPDIR:-/tmp}/marks.json`.

2. **Resolve display names with `db_profiles`** for the reviewer user IDs from step 1. Write the `{ "<userId>": { "name": "..." } }` map to a temp file `${TMPDIR:-/tmp}/profiles.json`. (`--profiles` is optional; omitted IDs display by user ID.)

3. **Join marks to findings with `fix-list.ts`.**
   ```bash
   bun "${CLAUDE_SKILL_DIR}/fix-list.ts" \
     --findings <FINDINGS_JSON> \
     --marks "${TMPDIR:-/tmp}/marks.json" \
     --profiles "${TMPDIR:-/tmp}/profiles.json"
   ```
   Pass `--json` for `{ "items": [...], "unknownIds": [...] }` instead of markdown. Output lists every finding marked `fix` by at least one reviewer in findings order, flags items as `disputed` when `fix` appears alongside `fine` or `dismiss`, and warns once on stderr for any unknown finding ID without failing. Exits 0 even when nothing is marked `fix`, 1 if `--findings` fails validation, and 2 on usage or unreadable input.

4. **Hand the fix list to `cite-check`** (or the drafting session) to draft and apply fixes. After re-running the audit, republish to the recorded slug so remaining marks stay attached.

## Database Layout

- Collection `marks`: one document per reviewer at `marks/<user.id()>`:
  ```json
  {
    "marks": {
      "<findingId>": {
        "mark": "fix | fine | dismiss",
        "note": "<string>",
        "at": "<ISO-8601>"
      }
    }
  }
  ```
- Every viewer with access reads all reviewer documents in `marks` (live via `onSnapshot`); each reviewer writes only their own document `marks/{self}` (`write: "interact"`), while collection-level writes on `marks` remain `"owner"` only.
- Display names are resolved at render via `user.profiles(ids)` and are never stored in `db`.

## Red Flags — STOP

- **About to publish without running `schema.ts validate`** → STOP; invalid findings break viewer rendering or drop anchors silently.
- **About to create a new slug on a re-run instead of reusing the recorded slug** → STOP; a new slug strands existing reviewer marks in the old artifact.
- **About to grant `write: "interact"` on `marks` instead of `marks/{self}`** → STOP; reviewers must only be able to write their own document.
- **About to store reviewer names in `db`** → STOP; resolve names via `user.profiles(ids)` / `db_profiles` only.
