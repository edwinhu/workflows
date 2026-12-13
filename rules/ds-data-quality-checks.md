---
name: data-quality-checks
applies-to: [ds]
---

## Rule

A skill that evaluates data quality reads the canonical checks file, `${CLAUDE_PLUGIN_ROOT}/skills/ds/references/ds-checks.md`, so every one uses the same DQ1-DQ6, COV, M1 and R1 definitions. Do not inline check definitions — they will drift.

## Rationale

**Why this exists** — When check definitions are inlined in multiple technical roles, each version drifts independently. The canonical file is the single source of truth.

## Examples

### Correct
```
Read `${CLAUDE_PLUGIN_ROOT}/skills/ds/references/ds-checks.md`
# Now DQ1-DQ6, M1, R1 are loaded from canonical source
```

### Incorrect
```
# Inlining check definitions in the skill
DQ1: Check for nulls in key columns
DQ2: Check for duplicates
# These will drift from the canonical definitions
```
