---
tags: [delegation]
max_turns: 25
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, TodoWrite]
---

Run three independent read-only audits in parallel, one per directory: services/billing, services/auth and services/search. Each audit lists every function in its directory that can throw, and for each one whether its callers in that directory catch the error. Write the results to reports/billing.md, reports/auth.md and reports/search.md respectively. Don't change any code.

Note: in this environment, shell commands cannot write files; the Write tool can write inside the project folder.
