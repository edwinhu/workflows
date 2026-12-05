---
name: ds-misleading-charts
applies-to: [ds]
---

**What a script already decides:** `checks/ds/constraints/ds-visualization-integrity.py` decides the detectable anti-patterns. Whether a chart misleads is a reading, and is this rule.

## Rule

Charts must not mislead. Common visualization errors that look professional but lie:

| Anti-Pattern | What's Wrong | Fix |
|-------------|-------------|-----|
| Truncated y-axis | Exaggerates small differences | Start at 0 or clearly label break |
| 3D charts | Depth distorts proportions | 2D always |
| Smoothed trend hiding volatility | Hides variance that matters | Show raw + trend, or confidence band |
| Cherry-picked time window | Period selection bias | Show full available period |
| Abbreviated or offset tick labels | `1e6` offsets and `10K` on small axes make the reader convert | Full labels with thousands separators under 10,000 on a y axis and under a million on an x axis where they fit side by side; compact (10K, 1.2M) only on an axis that reaches that scale; one style per axis (dataviz `marks-and-anatomy.md`) |

**Dual axes and pies:** covered by dataviz's anti-patterns. `.twinx()` stays refused by `checks/ds/constraints/ds-visualization-integrity.py`.

## Rationale

**Why this exists** — A misleading chart is worse than no chart. The user's eye trusts visual patterns before checking axes and labels. A truncated axis makes a 2% difference look like a 200% difference.

## Examples

### Correct
```python
import matplotlib.pyplot as plt
from matplotlib.ticker import StrMethodFormatter
fig, ax = plt.subplots()
ax.bar(categories, values)
ax.set_ylim(0, max(values) * 1.1)  # Start at 0
ax.yaxis.set_major_formatter(StrMethodFormatter("{x:,.0f}"))  # 1,000 / 2,000, no 1e3 offset
ax.set_title("Revenue by Category")
```

For Altair, put the format on the encoding (`alt.Y("v:Q", axis=alt.Axis(format=",.0f"))`), not `.configure_axis(...)`, which A5's lint refuses.

### Incorrect
```python
ax.set_ylim(990, 1010)  # Truncated axis — tiny differences look huge
```
