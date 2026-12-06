# Prompt shouting pass: legal and reading skills (2026-12-05)

Every `<EXTREMELY-IMPORTANT>` block removed from the legal group of `tests/prompt-shouting.test.ts`,
one row per block, with the rule as it is now worded in the file. Blocks are counted at `e5c07205b`.
Tags were deleted, all-caps NEVER/MUST/ALWAYS became plain sentences with a reason, and "not
negotiable" was dropped. Iron Law headings stay, in sentence case; severity labels (MAJOR/SKIPPED) and
table headers were left as they were.

| file | rule kept |
|---|---|
| `skills/bluebook/SKILL.md` | Iron Law 1: write a citation only after verifying every element (name and posture, volume and page, court and year, pinpoint), because a guessed element goes to print |
| `skills/bluebook/SKILL.md` | Iron Law 2: id., supra and hereinafter require a preceding full citation; locate it, check for intervening cites and supra ambiguity; ambiguous id. is deleted and cited in full |
| `skills/bluebook/SKILL.md` | Iron Law 3: law reviews use footnote format (Rule 1), court documents text format (Bluepages); a law-review cite in text format is deleted and reformatted |
| `skills/bluebook/references/short-forms.md` | No short form without a full citation first; gate: locate the full cite, verify no ambiguity, check the reach (id.: same or immediately preceding single-authority footnote; case/statute: preceding five), then use the short form |
| `skills/bluebook/references/quotations.md` | Never begin a quotation with an ellipsis, because rule 5.3 forbids it; show a start omission by bracketed capitalization or by lowercasing into your sentence; cite 5.3's opening paragraph, not 5.3(b)(i) |
| `skills/bluebook/references/quotations.md` | Brackets mark a change, so brackets where nothing changed assert an alteration that never happened; the do-not-bracket table is unchanged |
| `skills/bluebook/references/quotations.md` | The omission-to-signal table is unchanged: an ellipsis stands only for dropped words, never for dropped apparatus or a rewritten word |
| `skills/bluebook/references/signals-parentheticals.md` | Signal verification gate: read the source, identify the proposition, ask direct vs implicit support, select the signal, re-read to verify; the wrong signal misrepresents the source |
| `skills/bluebook-audit/SKILL.md` | Iron Law: audit every footnote, no subsets and no sampling; the formatted Gemini audit covers all footnotes; skipped footnotes send errors to publication |
| `skills/bluebook-audit/SKILL.md` | Iron Law: send Gemini formatted text for typeface auditing, never plain text, because Gemini cannot see typeface in plain text (10-20x false positives) |
| `skills/bluebook-audit/SKILL.md` | Iron Law: after applying corrections, re-run the scanner to verify the fixes were applied; NBSP, run boundaries and cross-run text fail silently |
| `skills/bluebook-audit/SKILL.md` | Iron Law: never drop a mechanical finding because Gemini didn't flag it; mechanical findings are authoritative for their rule categories in merge/dedup |
| `skills/bluebook-audit/SKILL.md` | Iron Law: never auto-fix Gemini's typeface suggestions for SEC releases, executive orders, working papers or regulatory materials; the report must separate verified fixes, judgment calls and a correct-as-is section |
| `skills/bluebook-audit/SKILL.md` | Audit facts unchanged in substance: Gemini output is a lead sheet; re-run the affected scanner after every correction pass; run `bib_gaps.py` before the small-caps check; the bib journal field covers articles only; every footnote, every phase |
| `skills/bluebook-audit/SKILL.md` | Delete & Restart: if plain text went to Gemini instead of formatted text with footnote markers, delete the results and start over, because Gemini cannot audit what it cannot parse |
| `skills/bluebook-audit/skills/audit-check/SKILL.md` | Iron Law: the Gemini audit must cover every footnote, not a subset, because auditing only major or flagged footnotes guarantees missed errors |
| `skills/bluebook-audit/skills/audit-correct/SKILL.md` | Iron Law: after each category of corrections, read back the modified XML to verify the fix applied, because NBSP, run-boundary and wrong-run failures are silent |
| `skills/bluebook-audit/skills/audit-verify/SKILL.md` | Iron Law: the verify phase must re-run the scanner on the corrected DOCX; if it finds issues go back to Correct, and do not proceed to Archive with unresolved issues |
| `skills/source-verify/SKILL.md` | Iron Law: never skip Checks 1-2 (bib matching, `scripts/existence.ts`) to jump to LLM verification, because a lookup catches the common hallucinations for free |
| `skills/source-verify/SKILL.md` | Iron Law: never verify citations from memory or training data; every check goes through an external system (bib/existence, Readwise chat, rga, NLM chat) |
| `skills/elide-case/SKILL.md` | Iron Laws of Authentic Text (every word is reporter text retrieved this run, saved under docs/) and Compile-Before-Table (summary table written after the compile from the checker's output, never from an estimate) |
| `skills/courtlistener/SKILL.md` | CourtListener's federal-only scope is true of RECAP and false of opinions; `pacer_court_id: null` with `has_opinion_scraper: true` marks a scraped state court |
| `skills/court-dockets/SKILL.md` | Iron Law of identification vs retrieval: an identified document is not a retrieved one; never mark a substitute `ok`, because it inflates coverage |
| `skills/court-dockets/SKILL.md` | Iron Law of absence: never record a document unavailable because your selection rule failed; enumerate docket entries for a later public version; match it to a complaint; quarantine before re-fetching |
| `skills/blaw-edgar-search/SKILL.md` | Never call the Bloomberg JSON API yourself, because bulk use is against its terms; click the UI, read facet counts first, prefer the CSV export when a slice fits its cap |
| `skills/writing/SKILL.md` | Ask before you draft; make no claim without a fetched source; gather sources per outline node after the outline exists, never before it; training-data recall is not a source |
| `skills/writing/SKILL.md` | The outline is the user's, not yours: Claude proposes, and only text the user accepts compiles |
| `skills/replicate-paper/SKILL.md` | Iron Law: no estimate before the lock, and no bar change after an estimate; only the user changes the bar, verbatim in `check.sh`'s header |
| `skills/readwise/SKILL.md` | Iron Law: main chat never calls the Readwise CLI; every Readwise operation goes through the librarian sub-agent, which keeps raw library output out of the main conversation |
| `skills/readwise/SKILL.md` | When the user mentions items added by tag, do not use semantic search; check NLM first, then list by tag with `reader-list-documents --tag` |
| `skills/readwise-prune/SKILL.md` | Iron Law: never pass `--delete` without showing the user the dry-run output first; dry run, show candidates, get explicit confirmation, then delete |

Outside the counted blocks, `skills/elide-case/references/authenticity.md` lost its "not negotiable"
line; the sentence now gives the reason instead (a paraphrase handed to students is fabricated authority).
