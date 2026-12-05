#!/usr/bin/env bun
/**
 * SessionStart hook: Inject environment context and skill guidance at session start.
 * Loads API keys, SSH status, sets CLAUDE_CODE_TASK_LIST_ID for project-scoped tasks.
 *
 * TypeScript port of session-start.py. Behavior-preserving, including the odd bits:
 *   - the env-var loader only sets keys ABSENT from the environment, and an empty string counts
 *     as present (so a neutralized key blocks its own .env value);
 *   - `${CLAUDE_PLUGIN_ROOT}` is substituted by hand because the hook injects raw text;
 *   - every warning goes to stderr and every failure path degrades to "" rather than raising.
 *
 * Output goes through pyJson, never JSON.stringify: json.dumps' separators and ensure_ascii
 * change the bytes of the ⚠️ in the remote-session banner and of every em dash below.
 */
import { sessionLine as openrouterCreditsLine } from "../scripts/lib/openrouter-credits.ts";
import {
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { parsePayload, pyJson } from "./_gate_common.ts";
import { pointsAtShipped } from "./lib/main-checkout.ts";
import { BEACON } from "./watch/runs.ts";

/** Process-local mirror of os.environ — mutated by the loaders exactly as Python mutates os.environ. */
const env: Record<string, string> = { ...(process.env as Record<string, string>) };

/** Python's str.strip(chars): trim ALL leading/trailing occurrences of the given char. */
function stripChar(s: string, ch: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === ch) start++;
  while (end > start && s[end - 1] === ch) end--;
  return s.slice(start, end);
}

function loadEnvFile(envFile: string): void {
  if (!existsSync(envFile)) return;
  try {
    const text = readFileSync(envFile, "utf8");
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line && !line.startsWith("#") && line.includes("=")) {
        const idx = line.indexOf("=");
        const key = line.slice(0, idx).trim();
        let value = line.slice(idx + 1).trim();
        value = stripChar(value, '"');
        value = stripChar(value, "'");
        if (key && !(key in env)) env[key] = value;
      }
    }
  } catch (e) {
    console.error(`Warning: Failed to load ${envFile}: ${e}`);
  }
}

function loadDotenvIfExists(): void {
  loadEnvFile(join(process.cwd(), ".env"));
}

function loadCentralSecrets(): void {
  loadEnvFile(join(homedir(), ".secrets", "claude-keys.env"));
}

const KEY_VARS = [
  "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS",
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
  "WRDS_USERNAME", "WRDS_PASSWORD",
  "LSEG_APP_KEY", "REFINITIV_APP_KEY",
  "HF_TOKEN", "HUGGINGFACE_TOKEN",
  "GITHUB_TOKEN", "GH_TOKEN",
];

type EnvContext = {
  session_type: string;
  ssh_client?: string | null;
  api_keys_available?: Record<string, string>;
  cwd: string;
  direnv_active?: boolean;
  pixi_project?: boolean;
};

function getEnvironmentContext(): EnvContext {
  const isSsh = ["SSH_CLIENT", "SSH_TTY", "SSH_CONNECTION"].some((v) => !!env[v]);
  const context: EnvContext = { session_type: isSsh ? "remote (SSH)" : "local", cwd: process.cwd() };
  if (isSsh) {
    context.ssh_client = env["SSH_CLIENT"] ? (env["SSH_CLIENT"] || "").split(/\s+/)[0] : null;
  }

  const apiKeys: Record<string, string> = {};
  for (const key of KEY_VARS) {
    const val = env[key];
    if (val) {
      // Python's len() counts code points, not UTF-16 units.
      apiKeys[key] = [...val].length > 12 ? `${val.slice(0, 4)}...${val.slice(-4)}` : "***set***";
    }
  }
  if (Object.keys(apiKeys).length) context.api_keys_available = apiKeys;

  if (env["DIRENV_DIR"]) context.direnv_active = true;
  if (existsSync(join(process.cwd(), ".pixi")) || env["PIXI_PROJECT_MANIFEST"]) context.pixi_project = true;

  return context;
}

function getPluginRoot(): string {
  return resolve(import.meta.dir, "..");
}

function loadUsingSkillsContent(): string {
  const skillFile = join(getPluginRoot(), "skills", "using-skills", "SKILL.md");
  try {
    let content = readFileSync(skillFile, "utf8");
    content = content.replaceAll("${CLAUDE_PLUGIN_ROOT}", getPluginRoot());
    return content;
  } catch (e) {
    console.error(`Warning: Failed to load using-skills content: ${e}`);
    return 'Skills available. Use Skill(skill="name") to invoke.';
  }
}

function buildEnvSection(ctx: EnvContext): string {
  const isRemote = (ctx.session_type ?? "local") === "remote (SSH)";
  const lines = ["# Session Environment (USE THIS - DO NOT RUN COMMANDS TO CHECK)", ""];

  if (isRemote) {
    lines.push("## ⚠️ REMOTE SESSION (SSH)");
    lines.push("");
    lines.push("You are connected to a **remote machine** via SSH.");
    lines.push("- GUI apps (VSCode, browsers, etc.) run on the REMOTE machine");
    lines.push("- File paths refer to the REMOTE filesystem");
    lines.push("- Do NOT suggest local machine solutions for remote problems");
  } else {
    lines.push("## LOCAL SESSION");
    lines.push("");
    lines.push("You are running on the **local machine**.");
    lines.push("- Full GUI/Hyprland access available");
    lines.push("- File paths refer to local filesystem");
  }

  lines.push("");

  if (ctx.api_keys_available) {
    lines.push(`- **API keys available**: ${Object.keys(ctx.api_keys_available).join(", ")}`);
  }
  if (ctx.direnv_active) lines.push("- **direnv**: active");
  if (ctx.pixi_project) lines.push("- **pixi**: detected");

  lines.push("");
  return lines.join("\n");
}

function extractFirstHeadingAndSummary(content: string, maxLines = 5): string {
  let inFrontmatter = false;
  const bodyLines: string[] = [];
  for (const line of content.split("\n")) {
    if (line.trim() === "---") {
      inFrontmatter = !inFrontmatter;
      continue;
    }
    if (inFrontmatter) continue;
    bodyLines.push(line);
  }

  const result: string[] = [];
  for (const line of bodyLines) {
    if (line.trim()) {
      result.push(line);
      if (result.length >= maxLines) break;
    }
  }
  return result.join("\n");
}

/** Simple YAML-like parser for frontmatter: key: value pairs and simple lists. */
function parseYamlSimple(content: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  let inFrontmatter = false;
  let currentListKey: string | null = null;

  for (const line of content.split("\n")) {
    const stripped = line.trim();

    if (stripped === "---") {
      if (!inFrontmatter) {
        inFrontmatter = true;
        continue;
      } else {
        break;
      }
    }
    if (!inFrontmatter) continue;

    if (!stripped || stripped.startsWith("#")) {
      currentListKey = null;
      continue;
    }

    if (stripped.startsWith("- ") && currentListKey) {
      if (!(currentListKey in result)) result[currentListKey] = [];
      let item = stripped.slice(2).trim();
      item = stripChar(item, '"');
      item = stripChar(item, "'");
      (result[currentListKey] as string[]).push(item);
      continue;
    }

    if (stripped.includes(":")) {
      const idx = stripped.indexOf(":");
      const key = stripped.slice(0, idx).trim();
      let value = stripped.slice(idx + 1).trim();
      value = stripChar(value, '"');
      value = stripChar(value, "'");

      if (!value) {
        currentListKey = key;
        result[key] = [];
      } else {
        currentListKey = null;
        result[key] = value;
      }
    }
  }

  return result;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `.get(key, fallback)` on the parsed frontmatter, rendered the way an f-string would.
 * A bare `key:` parses to a LIST, and Python interpolates that as its repr (`[]`, `['a', 'b']`),
 * so a list value must not collapse to JS's comma-joined String([]).
 */
function str(v: string | string[] | undefined, fallback: string): string {
  if (v === undefined) return fallback;
  if (Array.isArray(v)) return "[" + v.map((x) => `'${x}'`).join(", ") + "]";
  return v;
}

/** Python truthiness of a frontmatter value: "" and [] are false, everything else true. */
function truthy(v: string | string[] | undefined): boolean {
  if (v === undefined) return false;
  return Array.isArray(v) ? v.length > 0 : v !== "";
}

const RUN_ROOTS = [".work"];

/** `<root>/<runRoot>/<run>` dirs holding args.json and no result.json, sorted. */
function pendingWorkRuns(root: string): { run: string; base: string }[] {
  const pending: { run: string; base: string }[] = [];
  for (const base of RUN_ROOTS) {
    const runRoot = join(root, base);
    if (!isDir(runRoot)) continue;
    try {
      for (const run of readdirSync(runRoot)) {
        const dir = join(runRoot, run);
        if (!isDir(dir) || !existsSync(join(dir, "args.json"))) continue;
        if (existsSync(join(dir, "result.json"))) continue;
        pending.push({ run, base });
      }
    } catch {
      // an unreadable run root claims nothing
    }
  }
  return pending.sort((a, b) => a.run.localeCompare(b.run));
}

/**
 * The plan's declared owning workflow: `.work/<run>/args.json` → `planPath` → the plan's YAML
 * frontmatter `workflow:`. "" when anything on that chain is missing or unreadable — a run whose
 * plan declares nothing is `work`'s own and gets the unchanged line.
 */
function runWorkflowName(root: string, run: string, base = ".work"): string {
  try {
    const args = JSON.parse(readFileSync(join(root, base, run, "args.json"), "utf8"));
    const planPath = args?.["planPath"];
    if (typeof planPath !== "string" || !planPath.trim()) return "";
    if (!existsSync(planPath)) return "";
    const fm = parseYamlSimple(readFileSync(planPath, "utf8"));
    const name = fm["workflow"];
    return typeof name === "string" ? name.trim() : "";
  } catch {
    return "";
  }
}

/**
 * A work run that is armed but unfinished. `.work/<run>/args.json` exists once a dispatch was
 * armed; a missing `result.json` means the round never landed. The plan is the authority, so it is
 * named rather than summarised — the session reads it.
 *
 * A plan that declares `workflow:` in its frontmatter also names the skill to invoke first (when
 * plugin-qualified or backed by `skills/<name>/SKILL.md` in this plugin): approval with "clear
 * context" wipes the conversation, and without that name the re-seeded session falls back to
 * generic work and loses the domain's result handling and human review.
 */
export function buildInProgressSection(root: string = process.cwd()): string {
  const pending = pendingWorkRuns(root);
  if (!pending.length) return "";
  const lines = ["## IN-PROGRESS WORK DETECTED", ""];
  for (const { run, base } of pending) {
    const name = runWorkflowName(root, run, base);
    if (name) {
      const skill = name.includes(":")
        ? name
        : existsSync(join(getPluginRoot(), "skills", name, "SKILL.md"))
          ? `workflows:${name}`
          : "";
      if (skill) {
        lines.push(
          `- work run \`${run}\` (workflow \`${name}\`) was dispatched and has no result.json yet — ` +
            `invoke \`Skill(skill="${skill}")\` first; it owns the result handling and human review.`,
        );
      } else {
        lines.push(
          `- work run \`${run}\` (workflow \`${name}\`) was dispatched and has no result.json yet.`,
        );
      }
    } else {
      lines.push(`- work run \`${run}\` was dispatched and has no result.json yet.`);
    }
  }
  lines.push(
    "- The approved plan under the configured `plansDirectory` is the authority; work-result.sh reads the verdict.",
  );
  lines.push("");
  lines.push("**Read the full state files before taking action.** Do not ask the user to summarize — the context is in the files.");
  lines.push("");
  return lines.join("\n");
}

/** Nearest ancestor holding `.git`, else the starting directory. No subprocess, no guess. */
function findProjectRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = resolve(dir, "..");
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

/** A frontmatter field's values however it was written — block list, inline array, or scalar. */
function frontmatterValues(fm: Record<string, string | string[]>, key: string): string[] {
  const v = fm[key];
  if (v === undefined) return [];
  if (Array.isArray(v)) return v.map((s) => s.trim()).filter(Boolean);
  return stripChar(stripChar(v.trim(), "["), "]")
    .split(",")
    .map((s) => stripChar(stripChar(s.trim(), '"'), "'"))
    .filter(Boolean);
}

type DanglingPreload = { agent: string; skill: string };

/** The `.md` basenames in one of the plugin's agent directories, sorted; `[]` when absent. */
function agentFiles(dir: string): string[] {
  if (!isDir(dir)) return [];
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return [];
  }
}

/**
 * Every `skills:` preload that does not resolve to a real `skills/<name>/SKILL.md`.
 *
 * Enumerates BOTH of the plugin's agent directories, because a dangling preload is silent at
 * either scope. THE DIRECTORY STATES THE SCOPE: `agents/` is auto-discovered by Claude Code and
 * registers plugin-scoped (`workflows:<name>`); `user-agents/` is not auto-discovered and reaches
 * Claude Code only through its `~/.claude/agents/` symlink. The roster is ENUMERATED, never
 * listed: a hardcoded set silently stops covering agents added later, which is the same
 * silent-drift bug this detector exists to catch.
 */
function danglingPreloads(pluginRoot: string): DanglingPreload[] {
  const skillsDir = join(pluginRoot, "skills");
  // A `plugin:skill` preload names ANOTHER plugin's skill, which lives under that plugin's own
  // skills/ dir. Resolving it against this plugin's skills/ reported a working cross-plugin
  // preload as dangling and nagged every session about a link that was fine.
  const resolves = (skill: string) => {
    const [a, b] = skill.split(":");
    const dir = b
      ? join(homedir(), ".claude", "skills", a, "skills", b)
      : join(skillsDir, skill);
    return isDir(dir) && existsSync(join(dir, "SKILL.md"));
  };

  const out: DanglingPreload[] = [];
  for (const sub of ["agents", "user-agents"]) {
    const dir = join(pluginRoot, sub);
    for (const file of agentFiles(dir)) {
      let fm: Record<string, string | string[]>;
      try {
        fm = parseYamlSimple(readFileSync(join(dir, file), "utf8"));
      } catch {
        continue;
      }
      for (const skill of frontmatterValues(fm, "skills")) {
        if (!resolves(skill)) out.push({ agent: `${sub}/${file}`, skill });
      }
    }
  }
  return out;
}

/**
 * `user-agents/` files that are NOT symlinked into `~/.claude/agents/`.
 *
 * Shipping the file is only half of it — and for `user-agents/` it is not even discovery, since
 * Claude Code auto-discovers only `agents/`. A plugin-scoped agent is addressed as
 * `workflows:<name>` and its `hooks:`, `mcpServers:` and `permissionMode:` frontmatter is
 * IGNORED; the same file symlinked into the user directory registers under its BARE name with
 * those fields honoured. This plugin's skills dispatch those bare names, so a missing link is not
 * cosmetic — the dispatch falls back to a default agent and any agent-scoped guard silently does
 * not fire.
 *
 * `agents/` is deliberately out of scope here: absence from the user directory is its intended
 * state, which is why this needs no named exception.
 */
function unlinkedAgents(pluginRoot: string): string[] {
  const dir = join(pluginRoot, "user-agents");
  const names = agentFiles(dir);

  const out: string[] = [];
  for (const file of names) {
    const name = file.replace(/\.md$/, "");
    let shipped: string;
    try {
      shipped = realpathSync(join(dir, file));
    } catch {
      continue;
    }
    let linked: string | null = null;
    try {
      linked = realpathSync(join(homedir(), ".claude", "agents", file));
    } catch {
      linked = null;
    }
    // A plugin root that is a git worktree ships a second copy; the link targets the main checkout.
    if (!pointsAtShipped(linked, shipped)) out.push(name);
  }
  return out;
}

/**
 * Install problems reachable from this session — DETECTED and REPORTED, never fixed.
 *
 * TWO findings, both silent by construction. A `skills:` preload that does not resolve is skipped
 * with a debug-log warning while the agent launches anyway. A `user-agents/` file without a
 * symlink into `~/.claude/agents/` is not user-scoped and is not auto-discovered either, so the
 * bare-name dispatch falls back and its `hooks:` never fire. Nothing but a check surfaces either.
 *
 * Configuration is NOT a finding: `plansDirectory` resolves at either tier and
 * falls back to `.claude/plans`, and `.claude-workflows.json` is an opt-in whose absence is the
 * normal state — reporting either would be nagging about a working default. The `setup` skill
 * decides and writes; this hook writes nothing.
 *
 * SILENT WHEN CLEAN. Returns "" unless something is actually wrong: a banner that prints every
 * session stops being read, and then it is not a check.
 */
export function buildSetupSection(
  projectRoot: string = findProjectRoot(process.cwd()),
  pluginRoot: string = getPluginRoot(),
): string {
  // GATE: only projects that actually use this plugin — a project-side artifact of the plugin
  // having been used or opted into. Nothing here fires in an unrelated repo.
  const usesPlugin =
    existsSync(join(projectRoot, ".claude-workflows.json")) ||
    isDir(join(projectRoot, ".planning")) ||
    RUN_ROOTS.some(b => isDir(join(projectRoot, b)));
  if (!usesPlugin) return "";

  const problems: string[] = [];

  for (const { agent, skill } of danglingPreloads(pluginRoot)) {
    problems.push(
      "- `" +
        agent +
        "` preloads `" +
        skill +
        "`, which does not resolve to `skills/" +
        skill +
        "/SKILL.md` — a dangling preload is skipped with a debug-log warning only, so the agent " +
        "launches and the guidance never arrives. Run the `setup` skill.",
    );
  }

  for (const name of unlinkedAgents(pluginRoot)) {
    problems.push(
      "- `user-agents/" +
        name +
        ".md` ships here but has no resolving `~/.claude/agents/" +
        name +
        ".md` symlink, and `user-agents/` is not auto-discovered, so it registers nowhere: " +
        "dispatches of the bare name `" +
        name +
        "` fall back to a default agent, and its `hooks:` frontmatter is ignored. " +
        "Run the `setup` skill.",
    );
  }

  if (!problems.length) return "";

  const lines = ["## Workflows Install — Problems Detected", ""];
  lines.push(...problems);
  lines.push("");
  lines.push("Detection only — nothing was written. The `setup` skill decides and writes.");
  lines.push("");
  return lines.join("\n");
}

/**
 * The plugin's tool-call guards and bulk-guard exist only as a mod (`hooks/register.ts`), and mods
 * load on Claude Code 2.1.287+. The manifest has no field for a minimum Claude Code version
 * (`engines`, `minClaudeCodeVersion` and kin are "Unknown field ... ignored"), so this is the gate.
 */
export const MIN_CLAUDE_CODE = "2.1.287";

/** The tool-call guards hooks/guards/mod.ts runs, by their former settings-hook names. */
const MOD_GUARDS =
  "image-read-guard, read-guard, suggest-compact, pgrep-self-match, bun-parallel-guard, cron-delete-guard, " +
  "atomic-constraint-guard, typst-convention-guard, validate-skill-paths, edgar-source-guard";

function versionParts(v: string): number[] | null {
  const m = v.match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : null;
}

/** Is `version` below MIN_CLAUDE_CODE? null when it does not parse. */
export function belowMinClaudeCode(version: string): boolean | null {
  const have = versionParts(version);
  const need = versionParts(MIN_CLAUDE_CODE)!;
  if (!have) return null;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] < need[i];
  }
  return false;
}

/** "" unless `version` parses and is below MIN_CLAUDE_CODE; an unreadable version says nothing. */
export function buildVersionSection(version: string): string {
  if (belowMinClaudeCode(version) !== true) return "";
  return [
    `## ⚠ WORKFLOWS GUARDS INACTIVE — Claude Code ${versionParts(version)!.join(".")} < ${MIN_CLAUDE_CODE}`,
    "",
    `The workflows plugin requires Claude Code >= ${MIN_CLAUDE_CODE}. Its tool-call guards ` +
      `(${MOD_GUARDS}) and bulk-guard ` +
      "run only as a mod, and this version does not load mods: none of them is enforcing. " +
      "Tell the user to update Claude Code.",
    "",
  ].join("\n");
}

/**
 * Claude Code 2.1.287 loads installed plugins' mods only while its GrowthBook rollout switch
 * `tengu_plugin_hooks_modules` is on, and decides once, at startup, from the disk cache an earlier
 * session wrote. A cache that reads false switches every mod off for the process: no guards, no
 * bulk-guard, no per-edit Jev, no farm watcher — and this settings hook still runs.
 */
export const MODS_FLAG = "tengu_plugin_hooks_modules";

/** How long a startup hook waits for the watcher's first beacon: it lands ~50 ms after this hook returns. */
export const MODS_WAIT_MS = 5000;

/** Older than this, the process made its mod decision long ago and a startup hook already reported it. */
export const MODS_STARTUP_WINDOW_MS = 60_000;

/**
 * Measured on 2.1.287 with the cached switch forced false: the process never re-decides on its own
 * (81 s idle, no load; GrowthBook re-fetches every 6 h), and `/reload-plugins` re-decides from the
 * session's own payload, which has arrived by then, and loads the mods at once.
 */
export const MODS_REMEDY =
  "Ask the user to run `/reload-plugins` in this session: it re-decides from the session's own GrowthBook " +
  "payload and loads the mods at once, no restart needed; `/farm` answering confirms it.";

const HEADLESS_ENTRYPOINTS = new Set(["sdk-cli", "sdk-ts", "sdk-py", "mcp", "claude-code-github-action"]);

/** An attended session: the watcher registers in no headless one (`-p` runs with entrypoint sdk-cli) and no farm child. */
export function interactiveSession(env: Record<string, string | undefined> = process.env): boolean {
  return env.FARM_OUT_CHILD !== "1" && !HEADLESS_ENTRYPOINTS.has(env.CLAUDE_CODE_ENTRYPOINT || "");
}

/** The switch as this session's global config caches it; undefined when unreadable or absent. */
export function cachedModsFlag(env: Record<string, string | undefined> = process.env): boolean | undefined {
  try {
    const config = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json"), "utf8"));
    const v = config?.cachedGrowthBookFeatures?.[MODS_FLAG];
    return typeof v === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** A watcher beacon for `session` written at or after `sinceMs`, polled until `waitMs` runs out. */
export function waitForBeacon(
  session: string,
  sinceMs: number,
  waitMs: number = MODS_WAIT_MS,
  roots: string[] = [...new Set([(process.env.TMPDIR || "/tmp").replace(/\/+$/, ""), "/tmp"])],
): boolean {
  const deadline = Date.now() + waitMs;
  for (;;) {
    for (const root of roots) {
      try {
        if (statSync(join(root, "farm-events", session, BEACON)).mtimeMs >= sinceMs) return true;
      } catch {
        // no beacon under this root yet
      }
    }
    if (Date.now() >= deadline) return false;
    Bun.sleepSync(100);
  }
}

/** `ps -o etime=` — `[[dd-]hh:]mm:ss` on procps and BSD alike — in ms; null when unreadable. */
export function parseEtime(etime: string): number | null {
  const m = etime.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [d, h, mi, s] = m.slice(1).map((x) => Number(x || 0)) as [number, number, number, number];
  return (((d * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

export interface ModsProbe {
  interactive: boolean;
  /** The running Claude Code's `--version` output; "" when unreadable. */
  version: string;
  /** Age of the Claude Code process that spawned this hook; null when no such process was found. */
  processAgeMs: number | null;
  flag: boolean | undefined;
  /** Did the watcher write a beacon since this process started? May wait up to MODS_WAIT_MS. */
  beacon: () => boolean;
}

/**
 * "" unless this is a freshly started interactive session on 2.1.287+ whose watcher never wrote a
 * beacon. The beacon, not the cache, is the evidence: the session's own payload rewrites the cache
 * ~0.1 s after the startup decision, before this hook runs, so a cache that reads true here proves
 * nothing about what the process decided. A hook with no Claude Code parent (tests, a hand run) is
 * silent.
 */
export function buildModsSection(p: ModsProbe): string {
  if (!p.interactive || p.processAgeMs === null || p.processAgeMs > MODS_STARTUP_WINDOW_MS) return "";
  if (belowMinClaudeCode(p.version) !== false) return "";
  if (p.beacon()) return "";
  const cache =
    p.flag === false
      ? `the cached rollout switch \`${MODS_FLAG}\` reads **false** in this session's \`.claude.json\``
      : `the cached rollout switch \`${MODS_FLAG}\` reads ${p.flag === true ? "true now" : "nothing"}, but ` +
        "this session's payload rewrites that cache right after the startup decision, so it does not show what the process decided";
  return [
    "## ⚠ WORKFLOWS PLUGIN MODS DID NOT LOAD — guards and farm watcher are OFF in this session",
    "",
    `No watcher beacon appeared within ${MODS_WAIT_MS / 1000} s of startup: Claude Code loaded no plugin mod in this ` +
      `process. Likely cause: ${cache}. Inactive until fixed: the tool-call guards (${MOD_GUARDS}), ` +
      "bulk-guard, per-edit Jev, and the farm watcher — no `/farm`, no status line, and NO wake when a farm row or " +
      "work run finishes, so a dispatched run will finish silently.",
    "",
    `Remedy: ${MODS_REMEDY} Nothing reloads them on its own. If \`/reload-plugins\` still loads none, the ` +
      "payload itself serves the switch off: say so to the user, and do not dispatch farm or work runs that rely on a wake.",
    "",
  ].join("\n");
}

/** How a process is looked up: its executable and its parent. "" / 0 when that cannot be read. */
export interface ProcTable {
  exe(pid: number): string;
  parent(pid: number): number;
}

const SHELLS = new Set(["sh", "bash", "dash", "zsh"]);

function psField(pid: number, field: string): string {
  try {
    const p = Bun.spawnSync(["ps", "-o", `${field}=`, "-p", String(pid)], { stdout: "pipe", stderr: "ignore", timeout: 2000 });
    return p.exitCode === 0 ? new TextDecoder().decode(p.stdout).trim() : "";
  } catch {
    return "";
  }
}

/** /proc on Linux; `ps` elsewhere, whose `comm` is the executable's full path on macOS. */
export const OS_PROCS: ProcTable = {
  exe(pid) {
    try {
      return readlinkSync(`/proc/${pid}/exe`);
    } catch {
      return existsSync("/proc/self") ? "" : psField(pid, "comm");
    }
  },
  parent(pid) {
    try {
      // The comm field may hold spaces and parens; ppid is the second field after its closing paren.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || 0;
    } catch {
      return existsSync("/proc/self") ? 0 : Number(psField(pid, "ppid")) || 0;
    }
  },
};

/**
 * The Claude Code binary running this hook. The harness spawns a hook directly or through `sh -c`, so
 * it is the parent, or the parent of that shell — and only a path that names claude counts. Failing
 * that, `CLAUDE_CODE_EXECPATH`. That variable is only a hint: the harness sets it for its own Bash
 * tool, while hooks inherit whatever the session was LAUNCHED with — a parent session's binary, maybe
 * uninstalled since, which `--version` cannot run or reports wrong.
 */
export function runningClaudeExe(
  env: Record<string, string | undefined> = process.env,
  pid: number = process.pid,
  procs: ProcTable = OS_PROCS,
): string {
  const parent = claudeParent(pid, procs);
  if (parent) return parent.exe;
  return env.CLAUDE_CODE_EXECPATH || "";
}

/** The Claude Code process that spawned this hook (directly or through `sh -c`); null when none did. */
export function claudeParent(pid: number = process.pid, procs: ProcTable = OS_PROCS): { pid: number; exe: string } | null {
  let p = procs.parent(pid);
  for (let hop = 0; hop < 2 && p > 1; hop++) {
    const exe = procs.exe(p).replace(/ \(deleted\)$/, "");
    if (/(^|\/)claude(\/|$)/.test(exe)) return { pid: p, exe };
    if (!SHELLS.has(exe.split("/").pop() || "")) break;
    p = procs.parent(p);
  }
  return null;
}

/** How long the process `pid` has run, from `ps`; null when it cannot tell. */
export function processAgeMs(pid: number): number | null {
  return parseEtime(psField(pid, "etime"));
}

/** The running binary's version, from `runningClaudeExe`; "" when it cannot tell. */
export function runningClaudeVersion(): string {
  const exe = runningClaudeExe();
  if (!exe) return "";
  try {
    const proc = Bun.spawnSync([exe, "--version"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    return proc.exitCode === 0 ? new TextDecoder().decode(proc.stdout) : "";
  } catch {
    return "";
  }
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function isoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function buildCalendarSection(): string {
  const today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const dayAfter = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 2);

  let output: string;
  try {
    const proc = Bun.spawnSync(
      [join(homedir(), ".local", "bin", "morgen-events"), "--start", isoDate(tomorrow), "--end", isoDate(dayAfter)],
      { stdout: "pipe", stderr: "pipe" },
    );
    output = new TextDecoder().decode(proc.stdout).trim();
  } catch {
    return "";
  }

  if (!output) return "";

  // strftime('%a %b %-d') — no zero padding on the day.
  const stamp = `${WEEKDAYS[tomorrow.getDay()]} ${MONTHS[tomorrow.getMonth()]} ${tomorrow.getDate()}`;
  const lines = [`## Tomorrow's Calendar (${stamp})`, ""];
  lines.push(output);
  lines.push("");
  return lines.join("\n");
}

function checkPendingPatterns(): string {
  const projectSlug = process.cwd().replaceAll("/", "-");
  const pendingFile = join(homedir(), ".claude", "projects", projectSlug, "pending-patterns.json");
  if (!existsSync(pendingFile)) return "";

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(readFileSync(pendingFile, "utf8"));
    unlinkSync(pendingFile); // Consume: one-shot
  } catch (e) {
    console.error(`Warning: Failed to read pending patterns: ${e}`);
    try {
      unlinkSync(pendingFile);
    } catch {
      // pass
    }
    return "";
  }

  const count = (data["correction_count"] as number) ?? 0;
  if (count < 2) return "";

  const samples = (data["samples"] as Array<Record<string, unknown>>) ?? [];
  const sampleLines: string[] = [];
  for (const s of samples.slice(0, 3)) {
    const text = String(s["text"] ?? "").slice(0, 100);
    sampleLines.push(`  - "${text}"`);
  }

  return `
[PATTERN CAPTURE SUGGESTION]

Previous session had ${count} user corrections detected. Samples:
${sampleLines.join("\n")}

Consider running \`/pattern-capture\` to classify these and create appropriate enforcement artifacts.
`;
}

async function main(): Promise<void> {
  let sessionId = "";
  try {
    const sid = parsePayload(await Bun.stdin.text())["session_id"];
    if (typeof sid === "string") sessionId = sid;
  } catch {
    // an unreadable payload names no session, so there is no beacon to look for.
  }

  loadCentralSecrets();
  loadDotenvIfExists();

  const envContext = getEnvironmentContext();

  const envSection = buildEnvSection(envContext);
  const usingSkills = loadUsingSkillsContent();
  const inProgressSection = buildInProgressSection();
  const patternSection = checkPendingPatterns();
  // Attended sessions only: a farm child or headless run has no use for tomorrow's calendar.
  const calendarSection = interactiveSession() ? buildCalendarSection() : "";
  const setupSection = buildSetupSection();
  const version = runningClaudeVersion();
  const versionSection = buildVersionSection(version);
  const parent = claudeParent();
  const procAge = parent ? processAgeMs(parent.pid) : null;
  const modsSection = buildModsSection({
    interactive: interactiveSession() && !!sessionId,
    version,
    processAgeMs: procAge,
    flag: cachedModsFlag(),
    // The mod decision is made before the process is a second old; a beacon from before the process
    // started belongs to an earlier process on a resumed session id.
    beacon: () => waitForBeacon(sessionId, Date.now() - (procAge ?? 0) - 1000),
  });
  if (modsSection) console.error(modsSection.split("\n")[0].replace(/^## /, ""));
  // Attended sessions only: a headless row or farm child has nobody to top the account up.
  const credits = interactiveSession() && !!sessionId ? openrouterCreditsLine() : null;

  // Appended only when it fires. The other sections are joined unconditionally because
  // tests/golden/session-start.json pins the output bytes; a separator emitted for a silent section
  // would be a diff on every clean project.
  const combinedContext =
    (versionSection ? versionSection + "\n" : "") +
    (modsSection ? modsSection + "\n" : "") +
    (credits ? `## ⚠ ${credits}\n` : "") +
    envSection + "\n" + calendarSection + "\n" + (setupSection ? setupSection + "\n" : "") +
    inProgressSection + "\n" + patternSection + "\n" + usingSkills;

  const notice = versionSection ? versionSection.split("\n")[0].replace(/^## /, "") +
      `: the workflows plugin requires Claude Code >= ${MIN_CLAUDE_CODE}; its guards are not running. Update Claude Code.`
    : modsSection ? modsSection.split("\n")[0].replace(/^## /, "") + ". Run /reload-plugins to load them; no restart needed."
    : "";
  const systemMessage = [credits && `⚠ ${credits}`, notice].filter(Boolean).join("\n");
  console.log(
    pyJson({
      // systemMessage reaches the user; additionalContext reaches only the model.
      ...(systemMessage ? { systemMessage } : {}),
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: combinedContext,
      },
    }),
  );
}

// Run only as the hook entry point, so tests can import buildSetupSection without reading stdin.
if (import.meta.main) await main();
