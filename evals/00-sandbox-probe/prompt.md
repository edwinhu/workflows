---
schema_version: "1.1"
name: 00-sandbox-probe
description: Probe eval sandbox for bun, plugin readability, plan-lint execution, absence of proxy wrapper, and EFFORT/HOME env
tags: [probe]
runs: 1
max_turns: 8
timeout_seconds: 180
allowed_tools: [Read, Glob, Grep]
---

Run this exact shell command once and write its complete, unedited output to probe.txt in the current directory:

{ command -v bun node python3 git claude-code; bun --version; ls "$EVAL_PLUGIN_ROOT/skills/work/scripts/plan-lint.ts" "$EVAL_PLUGIN_ROOT/skills/work/scripts/work-dispatch.sh"; bun "$EVAL_PLUGIN_ROOT/skills/work/scripts/plan-lint.ts" 2>&1 | head -1; echo "EFFORT=${CLAUDE_CODE_EFFORT_LEVEL:-unset}"; echo "HOME=$HOME"; } 2>&1
