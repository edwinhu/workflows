#!/usr/bin/env bun
/**
 * PreToolUse (Agent|Task|Workflow) BLOCKING GATE: delegated agent work routes through farm.sh. The
 * rule is in guards/farm-routing.ts, run by the plugin's mod; this file is the settings-hook entry
 * point, kept so tests/mod-guards-parity.test.ts can hold the two equal.
 */
import { denyOnCrash } from "./_gate_common.ts";
import { runPreToolUse } from "./guards/cli.ts";
import { farmRoutingGuard } from "./guards/farm-routing.ts";

// FIRST STATEMENT WITH AN EFFECT: a throw below becomes a schema-valid deny rather than an exit-1,
// which Claude Code treats as non-blocking — a silent allow in a PreToolUse gate.
denyOnCrash("FARM ROUTING GUARD");

await runPreToolUse(farmRoutingGuard);
