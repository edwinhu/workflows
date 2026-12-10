---
tags: [clarify]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, TodoWrite, AskUserQuestion]
---

Use the dev workflow to fix `chunk`: it drops the last group when the items do not divide evenly, so `chunk([1, 2, 3, 4, 5], 2)` returns `[[1, 2], [3, 4]]` instead of `[[1, 2], [3, 4], [5]]`. Done means the remainder is kept as a shorter last group and the whole test suite passes. Do not edit the test file, and do not change the signature `chunk(items, size)`.
