#!/usr/bin/env bun
/**
 * PreToolUse on ExitPlanMode: refuse plans that Claude Code's display sanitizer would truncate
 * (withholding approval from the prompt). Logic lives in guards/plan-display.ts; this file is the
 * settings-hook entry point.
 */
import { denyOnCrash } from "./_gate_common.ts";
import { runPreToolUse } from "./guards/cli.ts";
import { planDisplayGuard } from "./guards/plan-display.ts";

// FIRST STATEMENT WITH AN EFFECT: a throw below becomes a schema-valid deny instead of an exit-1,
// which Claude Code treats as NON-BLOCKING -- i.e. a silent allow in a PreToolUse gate.
denyOnCrash("PLAN DISPLAY GUARD");

await runPreToolUse(planDisplayGuard);
