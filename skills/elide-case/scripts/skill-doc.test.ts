import { test, expect } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const plugin = join(root, "..", "..")
const read = (p: string) => readFileSync(join(root, p), "utf8")

test("serial-loop exemption is region-scoped (not whole-file) over the fence holding the retrieve row", () => {
  const s = read("SKILL.md")
  expect(s).not.toMatch(/<!--\s*wc-probe:\s*ignore-serial-loop\s*-->/)
  const start = s.indexOf("<!-- wc-probe: ignore-serial-loop:start -->")
  const end = s.indexOf("<!-- wc-probe: ignore-serial-loop:end -->")
  const row = s.indexOf('id: "retrieve"')
  expect(start).toBeGreaterThan(-1)
  expect(start).toBeLessThan(row)
  expect(end).toBeGreaterThan(row)
  // markers inside a fence are not declarable, so the region closes at the fence that holds the row
  expect(end).toBeGreaterThan(s.indexOf("authorityExtra:"))
  expect(end).toBeLessThan(s.indexOf("\n```bash", end))
})

/** The fence's top-level `key:` value, evaluated (balanced brackets, strings skipped). */
function fenceValue(s: string, key: string): any {
  const m = new RegExp(`\\n  ${key}: `).exec(s)!
  let i = m.index + m[0].length
  const from = i
  for (let depth = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '"' || c === "'" || c === "`") { for (i++; s[i] !== c; i++) if (s[i] === "\\") i++ }
    else if ("{[(".includes(c)) depth++
    else if ("}])".includes(c)) depth--
    else if (c === "," && depth === 0) break
  }
  return new Function(`return (${s.slice(from, i)})`)()
}

/** The refs the lens agent gets: `lens` expanded through presets.json as dispatch does, plugin root substituted. */
function deliveredRefs(lens: object, authorityExtra: object): string[] {
  const r = spawnSync("python3", [join(plugin, "skills/work/scripts/expand-presets.py"), "--plugin-root", plugin], {
    input: JSON.stringify({ lens, authorityExtra }), encoding: "utf8", timeout: 30_000,
  })
  expect({ code: r.status, stderr: r.stderr }).toEqual({ code: 0, stderr: "" })
  return (JSON.parse(r.stdout).lens.refs ?? []).map((p: string) => p.replace("${CLAUDE_PLUGIN_ROOT}", plugin))
}

test("the lens receives editing-marks.md, the basis of the verdicts it may rule on", () => {
  const s = read("SKILL.md")
  const marks = join(plugin, "skills/elide-case/references/editing-marks.md")
  const viaFence = deliveredRefs(fenceValue(s, "lens"), fenceValue(s, "authorityExtra"))
  expect(viaFence).toContain(marks)
  expect(existsSync(marks)).toBe(true)
  // The fence repeats the preset's refs for wc-probe P7; a plan with a bare preset must get the same refs.
  expect(deliveredRefs({ preset: "elide-case" }, { preset: "elide-case" })).toEqual(viaFence)
}, 90_000)

test("context-loaded files carry no dated incident narrative", () => {
  for (const f of ["SKILL.md", "references/retrieval.md", "references/editing-marks.md"]) {
    expect(read(f)).not.toMatch(/\b20\d\d-\d\d-\d\d\b/)
  }
})

const SCRIPT_TOKEN = /[~\w${}/.-]*\bscripts\/[\w.-]+\.(?:sh|py|ts)\b/g

test("every script path in SKILL.md and the references resolves from any cwd", () => {
  for (const f of ["SKILL.md", "references/retrieval.md", "references/verification.md", "references/authenticity.md", "references/editing-marks.md"]) {
    for (const m of read(f).matchAll(SCRIPT_TOKEN)) {
      const tok = m[0]
      if (!tok.startsWith("${CLAUDE_PLUGIN_ROOT}/") && !tok.startsWith("/") && !tok.startsWith("~/")) throw new Error(`${f}: relative script path ${tok}`)
      const abs = tok.replace("${CLAUDE_PLUGIN_ROOT}", plugin).replace("~/.claude/skills/workflows", plugin)
      expect(existsSync(abs), `${f}: ${tok} does not exist`).toBe(true)
    }
  }
})

test("the fallback fetch script is named by absolute path, with no unsubstituted SKILL_DIR in a reference", () => {
  const abs = "${CLAUDE_PLUGIN_ROOT}/skills/elide-case/scripts/fetch-opinion.sh"
  expect(read("SKILL.md")).toContain(abs)
  const r = read("references/retrieval.md")
  expect(r).not.toContain("${CLAUDE_SKILL_DIR}")
  expect(r).toContain("${CLAUDE_PLUGIN_ROOT}/skills/elide-case/scripts")
})

test("Route 2: the cut acceptance and the fidelity prompt follow the plan's source, not a hard-coded .westlaw.docx", () => {
  const s = read("SKILL.md")
  const acc = s.match(/acceptance: "python3 [^\n]*check-quotes\.py[^\n]*"/)![0]
  expect(acc).not.toContain("<name>.westlaw.docx")
  expect(acc).toContain("<source>")
  expect(acc).toContain(".txt")
  const fid = s.match(/prompt: "Verbatim matching cannot see misrepresentation[^\n]*"/)![0]
  expect(fid).not.toContain("<name>.westlaw.docx")
  expect(fid).toContain("<source>")
  expect(fid).toContain("westlaw-docx-text.py")
  expect(fid).toMatch(/\.txt[^.]*directly|directly[^.]*\.txt/)
  const cut = s.match(/work: "ONE READING, CUT ONLY[^\n]*"/)![0]
  expect(cut).not.toContain("docs/<name>.westlaw.docx")
})
