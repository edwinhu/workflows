# Doc surfaces — the transport steps per surface

`work`'s Phase 2 runs the plan round trip (render-plan, push, set-base, the user edits or comments,
pull-plan, stamp, ExitPlanMode) and its Phase 5 the doc review gate. This file holds the per-surface
steps those name. Design: `docs/DESIGN-doc-surfaces.md` at the plugin root.

## Settings

`python3 ${CLAUDE_PLUGIN_ROOT}/scripts/lib/workflows_config.py surface` prints
`{"surface", "reviewPlan", "source"}`. Each key comes from the nearest `.claude-workflows.json` up the
tree that has it, else the plugin's `userConfig` option, else the default (`local`, `ask`). `surface`
is one of `local`, `claude-docs`, `google-docs`, `m365`; `reviewPlan` one of `always`, `ask`, `never`.
An invalid value exits 2 naming the file and the key: fix it there, never guess the intended value.

## Plan review on a doc surface

**Plan review on a doc surface is the last step before ExitPlanMode** (a `local` surface has none).
`reviewPlan`, printed beside `surface` at axis 5, decides: `never` skips it, `always` runs it, `ask` asks
one AskUserQuestion, "Review the plan in detail on <surface> before continuing?", with No first for a small
run. On yes, with the dispatch block written and `PLAN` the file plan mode names: `doc-surface render-plan "$PLAN"`, push it, `set-base`
with the doc's first export, the user edits or comments, `pull-plan` with the latest export, address
each comment in the plan, `stamp "$PLAN" surface=<surface> surfaceDoc=<doc id>`, then ExitPlanMode.
**`pull-plan` exit 1 stops the step**, the plan untouched; on a conflict show the user its `merged.md`.
Each command writes only the plan or its temp work dir, so all of it runs in plan mode and none moves
the spec hash. Per surface: the sections below.

## What every surface shares

- `doc-surface` is the plugin's `bin/` launcher. `render-plan`, `set-base`, `pull-plan` and `stamp` act
  on the plan; `push`, `pull`, `comments` and `probe` are the google-docs and m365 transports.
  `$PLAN` below is the plan file plan mode names; set it before the first command.
- Every command writes only the plan or its work dir, `${TMPDIR:-/tmp}/doc-surface/<plan stem>/`
  (`meta.json`, `base.md`, `merged.md`; `--dir` moves it), so each runs in plan mode. Save any export
  or marks file there too, never in the repo. Plan mode lets the Write tool reach only the plan file,
  so connector output reaches a command through a quoted heredoc (`<<'DOC_EXPORT'`), which expands
  nothing.
- `set-base` and `pull-plan` read the export from a file, or from stdin as `-`. Pipe under
  `set -o pipefail`, so a failed pull never hands an empty export on.
- `render-plan` comes first: `set-base` refuses to run before it, and refuses an export lacking the
  `## Tasks (generated from the dispatch block — read-only)` heading only a rendered view carries.
- Exits: 0 done; 1 refused, the plan untouched; 2 usage, a plan with no dispatch block included.
  `push`, `pull` and `comments` exit 1 on a remote or tool failure and 2 for `--surface claude-docs`.

`pull-plan`'s outcomes:

| prints / exit | meaning | next |
|---|---|---|
| `unchanged`, 0 | the doc equals its first export | nothing to apply |
| `applied`, 0 | only the reviewer's edits reached the plan, merged three-way when the plan moved too; a line nobody edited stays byte-identical, whatever the exporter did to it | read the plan's diff before ExitPlanMode; an exporter escape on a token the plan already has (`HEAD\_FILES`) comes back unescaped, one the reviewer typed stays |
| 1, the Tasks section differs | the reviewer edited the generated task table | undo it in the doc and pull again; a task changes in the dispatch block |
| 1, conflict(s) | the plan and the doc changed the same lines | stop; show the user `merged.md` from the work dir; resolve in the plan, then pull again |
| 1, would change the frontmatter or the block | the doc's prose reaches into them | edit the plan by hand |

After an `applied`, the base is the export just applied, so the next pull merges from there.

## claude-docs — the main thread's Claude Docs connector

No script reaches a Claude Doc; `doc-surface push|pull|comments --surface claude-docs` exits 2 saying so.

1. `doc-surface render-plan "$PLAN"`. Create a Claude Doc through the connector with that output as
   its markdown, and open it for the user: give them its URL.
2. Right after creation, before the user touches it, export the doc as markdown through the connector
   and hand that export to `doc-surface set-base "$PLAN" -`.
3. When the user says the review is in, export markdown again and hand it to
   `doc-surface pull-plan "$PLAN" -`.
4. Comments come from a saved query export, one per tab. List the tabs with
   `read(ref={"object":"project","id":<doc id>})`;
   `query(object="utterance", container={"kind":"project","id":<doc id>}, payload={"under":{"object":"node","id":<tab body node id>}})`
   gives the rows; for each thread root (a create row whose `payload.value.parent.object` is `"node"`)
   `read(ref={"object":"utterance","id":<root id>}, container=...)` and keep its `.anchor`. Save
   `{"tool": "claude-docs", "doc": <doc id>, "tab": <tab name>, "rows": [...], "anchors": {<root id>: <anchor>}}`,
   rows and anchors verbatim, in the work dir, and map it with `doc-marks --claude-docs <export>.json`.
   `doc-marks --help` is the schema's authority.
5. `doc-surface stamp "$PLAN" surface=claude-docs surfaceDoc=<doc id>`.

## google-docs — `doc-surface push`, `pull` and `comments`

`gws`, its token from `ortie -a google token show`; a failure there exits 1 naming it.

```bash
set -o pipefail; W=${TMPDIR:-/tmp}/doc-surface/<plan stem>
doc-surface render-plan "$PLAN" | doc-surface push --surface google-docs --title "<plan stem>" -
#   prints {"docId", "url"}: give the user the url
doc-surface pull --surface google-docs --doc <docId> --version first | doc-surface set-base "$PLAN" -
#   the user edits or comments; wait until they say the review is in
doc-surface pull --surface google-docs --doc <docId> --version latest | doc-surface pull-plan "$PLAN" -
doc-surface comments --surface google-docs --doc <docId> > "$W/marks.json"   # doc-marks JSON
doc-surface stamp "$PLAN" surface=google-docs surfaceDoc=<docId>
```

## m365 — probe first, then the same commands

```bash
doc-surface probe --surface m365    # 0: the msgraph grant reads /me/drive; 4: it lacks Files.ReadWrite
```

Exit 4 stops the step before anything is pushed: show the user the message, which names the consent to
grant. On 0, run the google-docs block with `--surface m365`. `push` needs `pandoc`: it uploads
`Claude Reviews/<title>.docx` to the user's OneDrive and prints the file's own `webUrl`, which only
its owner can open. Nothing is shared by default; `--share organization` opts in to an organization
edit link, for a reviewer other than the user. `pull` turns a version of that docx back into
markdown, and `comments` reads the latest docx's comments, setting each mark's `authorMe` by
comparing its author with Graph `/me`'s `displayName`.

## Phase 5 — a doc review verdict

Prose or document output goes up the same way: `doc-surface push --surface <surface> --title <T> <file>`
for google-docs and m365, the connector's create for claude-docs. The doc is a view: a change the
reviewer wants comes back as a mark, and the fix lands in the source through the findings loop. Once
the user says the review is in:

```bash
M=$(mktemp "${TMPDIR:-/tmp}/doc-marks.XXXXXX")
doc-surface comments --surface <google-docs|m365> --doc <docId> > "$M"
doc-marks --claude-docs <export>.json > "$M"     # claude-docs; exit 1 (NO MARKS) still writes the JSON
bash ${CLAUDE_PLUGIN_ROOT}/skills/work/scripts/human-review-gate.sh --surface <surface> --marks "$M"
#   add --reviewer "<author name>" (repeatable) only for someone else whose verdict should count
```

The gate launches no TUI. A mark votes only when it has `authorMe: true` (Drive's `author.me`,
Claude Docs' `actor.self`, m365's match with `/me`) or its `author` is named with `--reviewer`; a
mark whose `authorMe` is null votes only through `--reviewer`. The gate reads every unresolved mark
plus every voting mark whose text carries a verdict word, resolved or not: `REJECT` is rejected;
`APPROVE`, `APPROVED` or `LGTM` is approved; any other open mark, including anyone else's verdict
word, is findings; nothing open is unreviewed. The words are whole upper-case tokens, so tell the
reviewer to type one. On Claude Docs a comment Claude posts through the connector also reads as the
user's, so Claude never writes a verdict word. A missing or malformed marks file exits 2. Code diffs
never come here: they stay on tuicr.

## On the tablet — a draft PR instead of tuicr

When the user reviews away from the terminal, the review surface is a draft PR read in the GitHub app.
Push the branch and open it with `gh pr create --draft`; once the user says the review is in, save
`doc-marks --github-pr <owner/repo>#<N>` (bot authors dropped; `--include-bots` keeps them) to
`<repo> PR <N> review <YYYYMMDD><letter>.json`, a new file per round. `review-ledger ledger <every round's
file, oldest first>` gives each inline comment and review summary an id; the fixes go through this
workflow with one outcome per id, and `review-ledger verify --outcomes <file>` refuses a missing one.
A review summary that only approves carries no text and is not a mark; the PR's approval is the user's
verdict, as tuicr's is.
