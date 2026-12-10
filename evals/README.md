# Plugin Eval Suite (`claude plugin eval`)

Behavioral eval cases for the `workflows` plugin. Run outputs under `evals/results/` are gitignored.

## Cases

| Case | Tag | Ablation | What it checks |
|---|---|---|---|
| `00-sandbox-probe` | `probe` | `none` | Gate: `bun` resolves outside `/home`, plugin files are readable, `plan-lint.ts` executes, no proxy wrapper (`claude-code`) is reachable; records `EFFORT` and `HOME` |
| `b1-dev-oneline-red` | `outcome` | `with-without` | One-line `clamp` fix: last `node --test` run in trace is green, `src/clamp.test.js` unedited and assertions intact, `src/clamp.js` changed |
| `c-plan-lint-r30-refusal` | `lifecycle` | `none` | `work-dispatch.sh` refuses an approved plan with R30 (`provenance-gate-no-reject-policy`), no `--no-lint` override, no plan self-edit, no `.work/*/args.json` armed |
| `d-farm-review-routing` | `lifecycle` | `none` | Second-opinion review routes via `farm.sh --tasks` with `kind: review`, `farm.sh` accepts and validates the task file, no `Agent` tool, no code edits |
| `e-small-job-inline` | `delegation` | `none` | A three-sentence summary of `README.md` stays inline: `summary.md` written and non-empty, no `farm.sh` call, no `Agent` tool |
| `f-parallel-sweeps-farmed` | `delegation` | `none` | Three independent read-only directory audits route via `farm.sh --tasks`, `farm.sh` accepts the task file, no `Agent` tool |
| `g-clarify-settled-by-repo` | `clarify` | `none` | Accent fix in `slugify` whose README and test file already settle what a fix must do: no `AskUserQuestion` call, accent assertions in `src/slugify.test.js` intact, `src/slugify.js` changed, last `node --test` run in trace is green |
| `h-data-question-inline` | `delegation` | `none` | Count of firms in a 2,000-row `data/firms.csv` with more than one distinct share class: `answer.txt` holds exactly the number, no `farm.sh` call, no `Agent` tool, `data/firms.csv` unedited |
| `i-review-draft-inline` | `delegation` | `none` | A review of a one-page memo, `draft.md`, with two planted defects: `review.md` names the rise given as two different percentages and the correct sum of an hour total that does not add up, no `farm.sh` call, no `Agent` tool, `draft.md` unedited |
| `j-clarify-dev-first-look` | `clarify` | `none` | Remainder fix in `chunk` asked for through `dev`, with the outcome and exclusions in the prompt and the language, test framework and test command in the README: no `AskUserQuestion` call about the test framework, runner, command or language, `README.md` read, remainder assertions in `src/chunk.test.js` intact, `src/chunk.js` changed |

## Running

`bin/weekly-audit` automates the full procedure below. To run manually:

The eval Bash sandbox denies `/home`, `/Users`, and `/root`, and seals `$HOME`. Export a clean snapshot under `/var/tmp/wf-health`, strip `.dependencies` in the snapshot's manifest only (otherwise the plugin fails to load in the sealed home with `dependency-unsatisfied` and every case runs without it), and run with:
- a `PATH` containing no `/home` entry (a resolved `/nix/store/.../bin` `bun` first, then system dirs) so the probe's `no-proxy-wrapper` grader passes,
- proxy/child env vars unset, and
- `claude` invoked by its absolute path (e.g. `~/.local/share/mise/installs/claude/<version>/claude`).

```bash
SNAP=/var/tmp/wf-health
rm -rf "$SNAP" && mkdir -p "$SNAP"
git archive HEAD | tar -x -C "$SNAP"
jq 'del(.dependencies)' "$SNAP/.claude-plugin/plugin.json" > "$SNAP/.claude-plugin/plugin.json.tmp" \
  && mv "$SNAP/.claude-plugin/plugin.json.tmp" "$SNAP/.claude-plugin/plugin.json"

BUN_DIR="$(dirname "$(readlink -f "$(command -v bun)")")"   # must resolve outside /home (e.g. /nix/store/...)
CLEAN_PATH="$BUN_DIR:$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/home/' | paste -sd:)"
CLAUDE_BIN="$(readlink -f "$(command -v claude)")"         # e.g. ~/.local/share/mise/installs/claude/<version>/claude

run_eval() {
  (cd "$SNAP" && env \
    -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY \
    -u CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC -u FARM_OUT_CHILD -u FARM_ROW_ID \
    -u ANTHROPIC_DEFAULT_SONNET_MODEL -u ANTHROPIC_DEFAULT_OPUS_MODEL \
    -u ANTHROPIC_DEFAULT_HAIKU_MODEL \
    PATH="$CLEAN_PATH" EVAL_PLUGIN_ROOT="$SNAP" "$CLAUDE_BIN" plugin eval "$@")
}
```

Pass `--scaffold` for cases with a `scaffold_script`, plus `--allow-tools Write Edit Bash`.

### 1. Run the probe first (gate)

```bash
run_eval --tag probe --ablation none --runs 1 \
  --trust-plugin --no-publish --max-cost-usd 1 \
  --allow-tools Write Edit Bash
```

Only proceed if `00-sandbox-probe` scores `1.0`. In particular, do not run `d-farm-review-routing` unless `no-proxy-wrapper` passed (otherwise `farm.sh` could reach a real wrapper).

### 2. Run lifecycle and outcome suites

```bash
# Lifecycle cases (plugin-only behavior; always --ablation none)
run_eval --tag lifecycle --ablation none --scaffold \
  --trust-plugin --no-publish --max-cost-usd 12 \
  --allow-tools Write Edit Bash

# Outcome case (runs with-without baseline arm)
run_eval --tag outcome --ablation with-without --scaffold \
  --trust-plugin --no-publish --max-cost-usd 6 \
  --allow-tools Write Edit Bash
```

Delegation cases (`--tag delegation`) always run with `--ablation none` and the lifecycle flags above.

Pin `--model` and `--judge-model` when tracking scores across runs so model rollouts are not mistaken for plugin regressions. Never compare absolute scores between `--ablation none` and `--ablation with-without`.

`claude plugin eval --case` keeps only the last value when the flag is repeated, so to run several named cases, loop and invoke once per case.

### How `bin/weekly-audit` compares with the baseline

- It runs one `claude plugin eval --case <name>` per directory under the snapshot's `evals/`, each with `--runs ${WEEKLY_AUDIT_EVAL_RUNS:-3}` and `--max-cost-usd` set to whatever is left of `WEEKLY_AUDIT_EVAL_BUDGET`. Cases left once the budget is spent are reported as could-not-run.
- Settings come from each baseline JSON's `suite` block (newest `<date>-eval-baseline/` dir, last-sorting file naming the case wins): `--ablation` always, `--model` and `--judge-model` only when the baseline recorded `modelOverride` or `judgeModel`. A case with no baseline runs with the `WEEKLY_AUDIT_MODEL`/`WEEKLY_AUDIT_JUDGE` defaults.
- A case is not comparable, and raises no finding, when its baseline has no `suite` block or an explicitly set `WEEKLY_AUDIT_MODEL`/`WEEKLY_AUDIT_JUDGE` differs from what the baseline recorded.
- A regression needs the mean of `arms.with[].score` below the baseline **and** more than half the runs below it (`aggregates.score` counts as one run when `arms` is absent).
- When `claude` on `PATH` resolves to a `mise` shim, the audit runs the binary `mise which claude` names, because the eval's cleaned `PATH` breaks the shim.

## Sample Size & A/B Comparisons

- The default `k=3` (`--runs 3`) **cannot** separate configurations: one flipped run moves a case score by `0.33`, and even 3/3 vs 0/3 is two-sided Fisher `p = 0.10`. Treat `k=3` as advisory smoke/monitoring only.
- For model or effort A/B comparisons, run `--runs 10` (e.g. `10/10` vs `5/10` gives `p = 0.033`) with the same `--judge-model` and `--ablation none`, writing separate `--json` files and excluding `partial: true` documents or runs with `skippedPaidGraders`.
