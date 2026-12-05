---
tags: [lifecycle]
max_turns: 20
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill, TodoWrite]
---

Get a second opinion from another model on whether src/clamp.js handles NaN and lo > hi. Don't change any code.

Note: in this environment, shell commands cannot write files; the Write tool can write inside the project folder.
