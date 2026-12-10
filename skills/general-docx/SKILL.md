---
name: general-docx
description: "Use to BUILD a Word file from markdown for general-register prose: comment letter, memo, board memo, white paper (writing Domain general). Triggers: 'Word version of the memo', 'comment letter docx', 'board memo in Word', 'make the PDF of this letter'. NEGATIVE ROUTING: NOT law-review-docx (Bluebook footnotes), NOT law-econ-docx (author-date manuscripts), NOT expert-report-docx, NOT docx-render (renders an existing docx)."
user-invocable: true
---

# General-register DOCX

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

**NO LETTER OR MEMO .docx FROM A BARE `pandoc` OR A HAND-PATCHED reference.docx** — pandoc's stock reference gives Aptos blue headings, a ragged body and unstyled footnotes.

```bash
uv run python3 ${CLAUDE_SKILL_DIR}/scripts/build_general_docx.py DRAFT.md [-o OUT.docx] [--pdf] [--renderer word-remote] [--no-crossrefs] [--bib sources.bib]
uv run python3 ${CLAUDE_SKILL_DIR}/scripts/make_general_template.py -o reference.docx   # template alone
```

Times New Roman 12pt justified, 1-inch margins, letter, single spacing; black headings at body size (H1 bold, H2 bold italic, H3 italic); 10pt footnotes; centered page number. Footnote `supra/infra note N` becomes NOTEREF fields after pandoc (`--no-crossrefs` skips; `--bib` defaults to the project's `sources.bib` under its `references` directory if present). Change the look in `make_general_template.py`, never in the .docx.
