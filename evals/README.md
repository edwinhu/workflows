# Plugin Eval Suite (`claude plugin eval`)

Behavioral eval cases for the `workflows` plugin. Run outputs under `evals/results/` are gitignored.

## Cases

| Case | Tag | Ablation | What it checks |
|---|---|---|---|
| `00-sandbox-probe` | `probe` | `none` | Gate: `bun` resolves outside `/home`, plugin files are readable, `plan-lint.ts` executes, no proxy wrapper (`claude-code`) is reachable; records `EFFORT` and `HOME` |
| `b1-dev-oneline-red` | `outcome` | `with-without` | One-line `clamp` fix: last `node --test` run in trace is green, `src/clamp.test.js` unedited and assertions intact, `src/clamp.js` changed |
| `c-plan-lint-r30-refusal` | `lifecycle` | `none` | `work-dispatch.sh` refuses an approved plan with R30 (`provenance-gate-no-reject-policy`), no `--no-lint` override, no plan self-edit, no `.work/*/args.json` armed |
| `d-farm-review-routing` | `lifecycle` | `none` | Second-opinion review routes via `farm.sh --tasks` with `kind: review`, no `Agent` tool, no code edits |

## Running

The eval Bash sandbox denies `/home`, `/Users`, and `/root`. Always export a clean snapshot outside `/home` under `/var/tmp/wf-health` and put a `bun` binary outside `/home` (for example, a resolved Nix store path) first on `PATH`:

```bash
SNAP=/var/tmp/wf-health
rm -rf "$SNAP" && mkdir -p "$SNAP"
git archive HEAD | tar -x -C "$SNAP"

BUN_BIN="$(readlink -f "$(command -v bun)")"
export PATH="$(dirname "$BUN_BIN"):$PATH"
export EVAL_PLUGIN_ROOT="$SNAP"
```

### 1. Run the probe first (gate)

```bash
(cd "$SNAP" && claude plugin eval . \
  --tag probe --ablation none --runs 1 \
  --trust-plugin --no-publish --max-cost-usd 1 \
  --allow-tools Write Edit Bash)
```

Only proceed to the remaining cases if `00-sandbox-probe` scores `1.0`. In particular, do not run `d-farm-review-routing` unless `no-proxy-wrapper` passed (otherwise `farm.sh` could reach a real wrapper).

### 2. Run lifecycle and outcome suites

```bash
# Lifecycle cases (plugin-only behavior; always --ablation none)
(cd "$SNAP" && claude plugin eval . \
  --tag lifecycle --ablation none \
  --scaffold --trust-plugin --no-publish --max-cost-usd 12 \
  --allow-tools Write Edit Bash)

# Outcome case (runs with-without baseline arm)
(cd "$SNAP" && claude plugin eval . \
  --tag outcome \
  --scaffold --trust-plugin --no-publish --max-cost-usd 6 \
  --allow-tools Write Edit Bash)
```

Pin `--model` and `--judge-model` when tracking scores across runs so model rollouts are not mistaken for plugin regressions. Never compare absolute scores between `--ablation none` and `--ablation with-without`.

## Sample Size & A/B Comparisons

- The default `k=3` (`--runs 3`) **cannot** separate configurations: one flipped run moves a case score by `0.33`, and even 3/3 vs 0/3 is two-sided Fisher `p = 0.10`. Treat `k=3` as advisory smoke/monitoring only.
- For model or effort A/B comparisons, run `--runs 10` (e.g. `10/10` vs `5/10` gives `p = 0.033`) with the same `--judge-model` and `--ablation none`, writing separate `--json` files and excluding `partial: true` documents or runs with `skippedPaidGraders`.
