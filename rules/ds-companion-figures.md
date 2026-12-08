---
name: ds-companion-figures
applies-to: [ds]
---

**What a script already decides:** `checks/ds/constraints/ds-table-figure-pairing.py` decides that a main-result table has a companion figure; `checks/ds/constraints/ds-paper-exhibits.py` decides a paper-mode plan's exhibit manifest (below). Whether the figure tells the table's story, and whether the identification table identifies anything, is this rule.

## Rule

Every main result table (regression output, summary statistics for key findings, cross-tabulations that support a claim) MUST be accompanied by a figure that conveys the same finding visually. The figure is not decoration --- it is an independent channel for the reader to verify the table's story.

**What counts as a "main result table":**
- Regression coefficient tables (OLS, IV, panel, logit, etc.)
- Difference-in-differences estimates
- Summary statistics that ARE the finding (not just sample description)
- Cross-tabulations or pivot tables that support a claim

**What does NOT require a companion figure:**
- Descriptive sample statistics (N, mean, SD of control variables)
- Data quality diagnostics (null counts, merge rates)
- Intermediate pipeline outputs

**Figure must match the table's story:**

| Table Shows | Figure Should Show |
|-------------|-------------------|
| Regression coefficients across specs | Coefficient plot with confidence intervals |
| Treatment effects over time | Event-study plot |
| DiD estimates | Parallel trends + treatment effect plot |
| Distribution differences across groups | Overlaid density plots or box plots; a beeswarm when the distribution spans two or three dimensions (marker size carries the third) |
| A linear relationship between two variables | Binned scatter with the fitted line |
| Cross-sectional variation | Scatter plot, binned scatter, or heatmap |
| Trends over time | Line chart, or a bar chart for few periods or categories |
| Time-series results | Time-series line plot with confidence bands |

How to build a binned scatter or a beeswarm is A5 (`ds-chart-type-system.md`, *Chart forms*); this table only says which form a result takes.

## Paper exhibits

The pairing above binds every run. Exploratory work may carry any number of tables and figures in any order. Exhibits for the paper itself follow a fixed shape, and the plan says which kind of run this is in a `## Exhibits` section. No section means exploratory.

```markdown
## Exhibits

Mode: paper
Venue: journal

| Exhibit | Role | Result |
|---|---|---|
| Table 1 | summary | — |
| Table 2 | univariate | R1 |
| Table 3 | panel | R1 |
| Table 4 | identification | R1 |
| Table 5 | channel | R1 |
| Table 6 | robustness | — |
| Figure 1 | binscatter | R1 |
| Appendix Table 1 | selection | — |
```

- **Mode** — `paper` or `exploratory`. Under `exploratory` nothing below is checked.
- **Venue** — `journal` (the default when the line is absent) or `law-review`. A law-review empirical paper is simpler in design: at most 5 tables and at most 5 figures, and no panel or identification table is required. Everything else below holds for both.
- **Table roles, in this order:** `summary` (summary statistics of the paper's main covariates: mean, median, standard deviation, Q1, Q3, min, max and N), `univariate` (the main result as summary statistics; univariate differences are fine), `panel` (pooled or panel regressions), `identification` (the main multivariate regression that identifies the effect: difference-in-differences or IV), `channel` (alternative specifications, cross-sections), `robustness`. Table 1 is always `summary`. A role may repeat or be skipped, but never come before an earlier one.
- **The sample-selection table** (each filter step and how it changes the sample) is `Appendix Table 1` with role `selection` when present, never a main table. Appendix tables are numbered from 1 with no gap, do not count toward the caps and take no part in the role order.
- **At most 10 tables and at most 10 figures** for a journal (5 and 5 for a law review), usually fewer figures. Each kind is numbered from 1 with no gap.
- **Result** — the main result a row establishes or shows (`R1`, `R2`, …; `—` for none). Every Result id on a table row is a main result, a journal paper needs an identification table that names one, and every main result needs at least one figure, even one that only restates the table simply.
- **A figure's Role is its chart form:** `line`, `bar`, `binscatter`, `beeswarm`, `coefplot`, `event-study` or `other`.

`ds-paper-exhibits.py` refuses a paper manifest that breaks any of these. Two judgements stay with the reviewer, as advice and never a gate: whether a journal paper's identification table actually identifies the effect, and whether each figure's form fits its data.

## Rationale

**Why this exists** --- A table can hide its story in a wall of numbers. A figure makes patterns, magnitudes, and anomalies immediately visible. If the figure tells a different story than the table, something is wrong with the analysis. The pairing is a built-in robustness check: table and figure must agree, or the author must explain why they don't.

Named for Terrence Hendershott, who insists that every table deserves a figure.

**Preferred tools:**
- **Python:** `great_tables` for tables, `pyobsplot` for figures because it renders SVG natively. Matplotlib/seaborn are acceptable fallbacks, under the vector rule in A5 (`ds-chart-typography.md`), which governs figure format.
- **R:** `gt` for tables, `ggplot2` for figures.

## Examples

### Correct
```python
from great_tables import GT
from pyobsplot import Plot

# Table: regression results via great_tables
coef_df = pd.DataFrame({
    "spec": ["Baseline", "+ Controls", "+ FE"],
    "coef": [m.params["treatment"] for m in [m1, m2, m3]],
    "se": [m.bse["treatment"] for m in [m1, m2, m3]],
    "ci_lo": [m.conf_int().loc["treatment", 0] for m in [m1, m2, m3]],
    "ci_hi": [m.conf_int().loc["treatment", 1] for m in [m1, m2, m3]],
})
table = (
    GT(coef_df)
    .tab_header(title="Treatment Effects Across Specifications")
    .fmt_number(columns=["coef", "se", "ci_lo", "ci_hi"], decimals=3)
)
table.save(output / "reg_results.html")

# Companion figure: coefficient plot via pyobsplot
Plot.plot({
    "marks": [
        Plot.ruleY([0], {"stroke": "gray", "strokeDasharray": "4"}),
        Plot.dot(coef_df, {"x": "spec", "y": "coef"}),
        Plot.ruleX(coef_df, {"x": "spec", "y1": "ci_lo", "y2": "ci_hi"}),
    ],
    "y": {"label": "Treatment Effect"},
})
```

### Incorrect
```python
# Table only --- no companion figure
table = GT(coef_df).tab_header(title="Treatment Effects")
table.save(output / "reg_results.html")
# "The reader can see the coefficients in the table"
```

## Facts

- A .tex or .csv table with no .pdf/.png in the same output directory shipped without its figure — the pair ships together, written in the same script. Figures deferred to "the polishing phase" never get made.
- The figure must match the table's specification: if the table has 3 columns (baseline, +controls, +FE), the coefficient plot must have 3 points. A mismatched pair is a broken robustness check, not a style issue.
- There is always a natural visual — coefficients get dot plots, distributions get densities, time variation gets line plots (see the mapping table above). "No natural visual for this result" is a claim the mapping table already refutes.
