---
name: impatience-over-process
applies-to: [ds]
---

## Rule

Run the checks the plan names — the data-quality profile, the join diagnostics (E3), the gate — even when the user seems in a hurry. A check skipped now is found later, after the number has been quoted.

## Rationale

**Why this exists** — Agents have skipped these checks when a user sounded impatient; the rework after a wrong number reached the user took longer than the checks.

## Examples

### Correct
- Run the data-quality checks before building on a source
- Report a result with the command and exit code that produced it

### Incorrect
- Omitting data quality checks because "we're in a hurry"
- Reporting a first result that no command has printed
