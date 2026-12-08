#!/usr/bin/env bun
/**
 * PreToolUse hook on ExitPlanMode: print the generated IMPLEMENT wave diagram as a systemMessage
 * when the plan carries a `work:dispatch` block with non-empty `args.tasks`. Advisory only —
 * never blocks or denies.
 */
import { readFileSync } from "node:fs";
import { formatGraph, parseArgs, taskGraph } from "../skills/work/scripts/plan-lint.ts";

try {
  const raw = readFileSync(0, "utf8");
  if (!raw.trim()) process.exit(0);
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== "object") process.exit(0);
  if (payload.tool_name !== undefined && payload.tool_name !== "ExitPlanMode") process.exit(0);
  const planText = payload.tool_input?.plan;
  if (typeof planText !== "string" || !planText) process.exit(0);
  const m = /<!--\s*work:dispatch\s*([\s\S]*?)-->/.exec(planText);
  if (!m) process.exit(0);
  const block = JSON.parse(m[1]);
  const blockArgs = block?.args;
  if (!blockArgs || typeof blockArgs !== "object" || Array.isArray(blockArgs)) process.exit(0);
  if (!Array.isArray(blockArgs.tasks) || blockArgs.tasks.length === 0) process.exit(0);
  const parsed = parseArgs(blockArgs);
  if (!parsed.tasks.length) process.exit(0);
  const rendered = formatGraph(taskGraph(parsed.tasks, parsed.projectDir), parsed.tasks);
  if (!rendered) process.exit(0);
  const msg =
    "work: IMPLEMENT waves computed from the plan's tasks (generated, not part of the plan)\n" +
    rendered;
  process.stdout.write(JSON.stringify({ systemMessage: msg }) + "\n");
} catch {
  // Never block or deny ExitPlanMode on malformed input or errors.
}
process.exit(0);
