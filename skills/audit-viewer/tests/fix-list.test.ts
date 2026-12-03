import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SKILL_DIR = resolve(import.meta.dir, "..");
const FIX_LIST_CLI = join(SKILL_DIR, "fix-list.ts");

setDefaultTimeout(60_000);

const tmpDir = mkdtempSync(join(tmpdir(), "audit-viewer-fixlist-"));
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

const SAMPLE_FINDINGS = {
  schema: "audit-findings/1",
  producer: { name: "google-citation-checker", run: "synth-fixlist" },
  title: "Synthetic Paper on Tidal Clocks",
  documents: [
    { id: "manuscript", role: "manuscript", label: "Manuscript", file: "manuscript.pdf" },
    { id: "ref-1", role: "source", label: "Okafor 2021 [1]", file: "ref-1.pdf", refId: "ref-1" },
  ],
  references: [
    {
      id: "ref-1",
      title: "Phase-Locked Tidal Oscillators",
      authors: ["Amara Okafor"],
      year: "2021",
      venue: "J. Synth. Chronobiol.",
      doi: null,
      url: null,
      status: "correct",
      discrepancies: [],
    },
  ],
  findings: [
    {
      id: "f-aaaaaaaaaaaa",
      kind: "claim",
      verdict: "inconclusive",
      finding: "Claim one needs tighter wording.",
      rationale: "Source only tested northern sites.",
      refIds: ["ref-1"],
      anchor: { doc: "manuscript", quote: "First citing sentence in manuscript.", page: 1 },
      sourcePassages: [
        {
          text: "First source passage.",
          anchor: { doc: "ref-1", quote: "First source passage." },
        },
      ],
    },
    {
      id: "f-bbbbbbbbbbbb",
      kind: "claim",
      verdict: "supported",
      finding: "Claim two is already fine.",
      rationale: "Matches source directly.",
      refIds: ["ref-1"],
      anchor: { doc: "manuscript", quote: "Second citing sentence in manuscript.", page: 2 },
      sourcePassages: [],
    },
    {
      id: "f-cccccccccccc",
      kind: "claim",
      verdict: "contradicted",
      finding: "Claim three is disputed by reviewers.",
      rationale: "Source reports opposite sign.",
      refIds: ["ref-1"],
      anchor: { doc: "manuscript", quote: "Third citing sentence in manuscript.", page: 3 },
      sourcePassages: [
        {
          text: "Third source passage.",
          anchor: { doc: "ref-1", quote: "Third source passage." },
        },
      ],
    },
  ],
};

const SAMPLE_MARKS = [
  {
    id: "u1",
    data: {
      marks: {
        "f-aaaaaaaaaaaa": { mark: "fix", note: "Narrow to northern sites", at: "2026-12-01T10:00:00Z" },
        "f-bbbbbbbbbbbb": { mark: "fine", note: "Looks accurate", at: "2026-12-01T10:01:00Z" },
        "f-cccccccccccc": { mark: "fix", note: "Flip the sign here", at: "2026-12-01T10:02:00Z" },
      },
    },
  },
  {
    id: "u2",
    data: {
      marks: {
        "f-bbbbbbbbbbbb": { mark: "dismiss", note: "Not needed", at: "2026-12-01T10:05:00Z" },
        "f-cccccccccccc": { mark: "fine", note: "Matches appendix table", at: "2026-12-01T10:06:00Z" },
        "f-unknown00000": { mark: "fix", note: "Stale finding id", at: "2026-12-01T10:07:00Z" },
      },
    },
  },
];

const SAMPLE_PROFILES = {
  u1: { name: "Dr. Okafor" },
  u2: { name: "Prof. Tanaka" },
};

const findingsPath = join(tmpDir, "findings.json");
const marksPath = join(tmpDir, "marks.json");
const profilesPath = join(tmpDir, "profiles.json");
writeFileSync(findingsPath, JSON.stringify(SAMPLE_FINDINGS, null, 2));
writeFileSync(marksPath, JSON.stringify(SAMPLE_MARKS, null, 2));
writeFileSync(profilesPath, JSON.stringify(SAMPLE_PROFILES, null, 2));

describe("fix-list.ts", () => {
  it("outputs only fix-marked findings in findings order with notes, names, disputed flag, and reports unknown ids on stderr", () => {
    const res = Bun.spawnSync([
      "bun",
      FIX_LIST_CLI,
      "--findings",
      findingsPath,
      "--marks",
      marksPath,
      "--profiles",
      profilesPath,
    ], { timeout: 60_000 });

    expect(res.exitCode).toBe(0);
    const stdout = res.stdout.toString("utf-8");
    const stderr = res.stderr.toString("utf-8");

    // Only f-aaaa and f-cccc appear, in findings order
    const posA = stdout.indexOf("f-aaaaaaaaaaaa");
    const posC = stdout.indexOf("f-cccccccccccc");
    expect(posA).toBeGreaterThanOrEqual(0);
    expect(posC).toBeGreaterThan(posA);
    expect(stdout).not.toContain("f-bbbbbbbbbbbb");

    // Notes and reviewer names shown
    expect(stdout).toContain("Dr. Okafor");
    expect(stdout).toContain("Prof. Tanaka");
    expect(stdout).toContain("Narrow to northern sites");
    expect(stdout).toContain("Flip the sign here");
    expect(stdout).toContain("Matches appendix table");

    // Disputed marker when fix sits beside fine/dismiss
    expect(stdout.toLowerCase()).toContain("disputed");

    // Unknown finding id reported on stderr without failing
    expect(stderr).toContain("f-unknown00000");
  });

  it("shows reviewer ids when no profiles file is provided", () => {
    const res = Bun.spawnSync([
      "bun",
      FIX_LIST_CLI,
      "--findings",
      findingsPath,
      "--marks",
      marksPath,
    ], { timeout: 60_000 });

    expect(res.exitCode).toBe(0);
    const stdout = res.stdout.toString("utf-8");
    expect(stdout).toContain("u1");
    expect(stdout).toContain("u2");
  });

  it("supports --json with {items, unknownIds}", () => {
    const res = Bun.spawnSync([
      "bun",
      FIX_LIST_CLI,
      "--findings",
      findingsPath,
      "--marks",
      marksPath,
      "--profiles",
      profilesPath,
      "--json",
    ], { timeout: 60_000 });

    expect(res.exitCode).toBe(0);
    const payload = JSON.parse(res.stdout.toString("utf-8"));
    expect(Array.isArray(payload.items)).toBe(true);
    expect(payload.items.map((i: any) => i.id)).toEqual([
      "f-aaaaaaaaaaaa",
      "f-cccccccccccc",
    ]);
    expect(payload.items[0].disputed).toBe(false);
    expect(payload.items[1].disputed).toBe(true);
    expect(payload.unknownIds).toEqual(["f-unknown00000"]);
  });

  it("exits 0 with an empty-list message when nothing is marked fix", () => {
    const noFixPath = join(tmpDir, "marks-no-fix.json");
    writeFileSync(
      noFixPath,
      JSON.stringify([
        {
          id: "u1",
          data: {
            marks: {
              "f-bbbbbbbbbbbb": { mark: "fine", note: "All good", at: "2026-12-01T10:00:00Z" },
            },
          },
        },
      ]),
    );

    const res = Bun.spawnSync([
      "bun",
      FIX_LIST_CLI,
      "--findings",
      findingsPath,
      "--marks",
      noFixPath,
    ], { timeout: 60_000 });

    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString("utf-8").trim().length).toBeGreaterThan(0);
    expect(res.stdout.toString("utf-8")).not.toContain("f-bbbbbbbbbbbb");
  });

  it("exits 1 on invalid findings", () => {
    const badFindingsPath = join(tmpDir, "bad-findings.json");
    writeFileSync(badFindingsPath, JSON.stringify({ schema: "wrong/0" }));

    const res = Bun.spawnSync([
      "bun",
      FIX_LIST_CLI,
      "--findings",
      badFindingsPath,
      "--marks",
      marksPath,
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(1);
  });

  it("exits 2 on a missing marks file", () => {
    const res = Bun.spawnSync([
      "bun",
      FIX_LIST_CLI,
      "--findings",
      findingsPath,
      "--marks",
      join(tmpDir, "missing-marks.json"),
    ], { timeout: 60_000 });
    expect(res.exitCode).toBe(2);
  });
});
