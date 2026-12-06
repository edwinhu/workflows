/**
 * Bun test preload (bunfig.toml [test] preload): a run with no FARM_OUTCOMES gets a fresh one under
 * its own tmpdir, which every spawned child inherits. Without it, farm.sh and work-outcomes.ts fall
 * back to the machine-wide file under $HOME and every fixture row lands in the labelled set.
 * scripts/test.sh and callers that pin a path keep theirs.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.FARM_OUTCOMES) {
  process.env.FARM_OUTCOMES = join(mkdtempSync(join(tmpdir(), 'farm-outcomes-')), 'farm-outcomes.jsonl')
}
