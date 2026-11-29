# Doc surfaces: reviewing a plan in Claude Docs, Google Docs or Office 365

Design record for `bin/doc-surface` (`scripts/lib/doc_surface.py`, `scripts/lib/doc_surface_remote.py`).

## The doc is a lens on repo files

The plan file in the repo is the only source of truth. A review doc is a view of it, made to be edited by
someone reading in a browser. Edits come back into the file through `pull-plan`, and nothing reads the doc
in its place. `render-plan` sends the prose only. The YAML frontmatter and the `work:dispatch` block stay
behind, and a generated `## Tasks (generated from the dispatch block — read-only)` table is appended so
the reviewer still sees the tasks. Approval binds the dispatch block's spec hash, so every command keeps
that block, the frontmatter and any text after the block byte-identical. `stamp` edits the frontmatter
and nothing else. `work-dispatch.sh --spec-hash` gives the same value before and after any command.

## Base, ours, theirs

- **base** is the doc's own first export (`set-base`), not the markdown we sent: exporters reformat,
  and a diff against what was sent would show every line as edited.
- **ours** is the plan's prose now. **theirs** is the doc's latest export.

`pull-plan` decides in this order:

1. theirs equals base once trailing whitespace and final newlines are ignored: `unchanged`, exit 0,
   and the plan is not touched.
2. a line of the generated Tasks section differs from base: exit 1. Tasks are edited in the plan's
   dispatch block, never in the doc.
3. theirs is never adopted wholesale: the exporter escapes `_`, pads table separators and joins lines
   nobody touched. difflib aligns the prose base was rendered from (`meta.json`) with base line by
   line, comparing lines with escapes, separator padding, spacing and bullet markers normalised. Each
   base→theirs edit replaces only the rendered lines paired with the base lines it touches; every
   other line stays byte-identical.
4. ours still equals that rendered prose: the result replaces it, and the command prints `applied`.
   Otherwise `merge3` from `skills/docx-typst/scripts/reconcile.py` (`git merge-file`) merges ours and
   the result over the rendered prose, all three in the plan's formatting, so exporter rewrites raise
   no conflict. A clean merge is applied the same way. On a conflict the merge goes to `merged.md`
   with markers, the plan is not touched and the exit is 1, for a person to resolve.

After an apply, base is the export just applied and the rendered prose is step 3's result, so the next
pull starts where the doc now stands. Prose that would change the frontmatter or the block (say, a
pasted `<!-- work:dispatch`) is refused.

## Snapshots live in the temp dir

The work dir is `${TMPDIR:-/tmp}/doc-surface/<plan stem>/`, or `--dir`: `meta.json` (the rendered prose
and its sha256), `base.md` and `merged.md`. Plan mode lets Claude write only the plan file, and the round
trip happens before ExitPlanMode. The State Files law in `.claude/CLAUDE.md` also puts session-scoped
state in the temp dir, never in a new project file. The dir must belong to the user and must not be
group- or world-writable, because a planted `base.md` would flow into the plan.

## Transport per surface

| surface | transport |
|---|---|
| `local` | none: the plan is reviewed in the terminal |
| `claude-docs` | the main thread's Claude Docs connector. It creates the doc from `render-plan`'s output and exports markdown right after creation (`set-base`) and again for `pull-plan`. Comments go through `doc-marks --claude-docs`. No script can reach it, so `doc_surface_remote.py --surface claude-docs` exits 2 |
| `google-docs` | `doc-surface push/pull/comments`: `gws` with the token from `ortie -a google token show`. It uploads markdown converted to a Google Doc, exports `text/markdown`, and takes the first version from the revision list |
| `m365` | `doc-surface push/pull/comments` over Microsoft Graph with the `ortie -a msgraph` token. pandoc turns md into docx, which is uploaded to `/me/drive/root:/Claude Reviews/<title>.docx`; push returns the item's own `webUrl` unless `--share organization` asks `createLink` for an org edit link. It downloads `/content` or the oldest `/versions` entry and turns docx back into markdown. `probe` checks the Files scope first |

Exit codes: 0 done, 1 refused (the plan untouched), 2 usage (including a plan with no dispatch block).

## Secrets, sharing and verdicts

- **Token on stdin.** Every curl call reads its `Authorization: Bearer` header from stdin (`-H @-`),
  never argv, where `ps` shows it to any process on the machine; an upload is `-T <file>`, so stdin
  stays free.
- **Owner-only sharing.** m365 `push` creates no link and returns the item's own `webUrl`, which only
  the owner opens; `--share organization` opts in to an org-wide edit link.
- **Owner-only verdicts.** `human-review-gate.sh --surface` counts APPROVE/REJECT only from a mark with
  `authorMe: true` or an author named with `--reviewer`; anyone else's is an ordinary comment. Claude's
  own Claude Docs comments read as self too, which holds because Claude never writes a verdict.
- **Token-safe unescaping.** `pull-plan` drops a `\X` escape from a carried line only when the
  unescaped whitespace-delimited word already appears in the rendered prose, so `HEAD\_FILES` becomes
  the plan's `HEAD_FILES` and a reviewer's new `\*x\*` stays escaped.
