/**
 * Unit tests for fulltext-fetch.ts: route order (paperpile → oa → proxy),
 * %PDF validation, no-DOI skip, proxy page budget enforcement, and missing reasons.
 * All runners are injected; all data is synthetic.
 */
import { describe, expect, it } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTmp } from "../../../tests/helpers/tmp.ts";
import { DEFAULT_PROXY_PAGES, fetchMissing, type FetchTarget, type Runners } from "../fulltext-fetch";

const mkTmp = useTmp();
const PDF_BYTES = "%PDF-1.4\n% synthetic widget paper\n";

describe("fulltext-fetch", () => {
  it("tries paperpile → oa → proxy in order, first success wins, later runners not called, attempts recorded", async () => {
    const outDir = mkTmp("cite-check-fetch-order-");
    const calls: string[] = [];

    const runners: Runners = {
      paperpile: async (t, dest) => {
        calls.push(`paperpile:${t.bibkey}`);
        if (t.bibkey === "WidgetP") {
          writeFileSync(dest, PDF_BYTES);
          return { ok: true, detail: "copied from paperpile" };
        }
        return { ok: false, detail: "not in paperpile" };
      },
      oa: async (t, dest) => {
        calls.push(`oa:${t.bibkey}`);
        if (t.bibkey === "SprocketO") {
          writeFileSync(dest, PDF_BYTES);
          return { ok: true, detail: "downloaded OA" };
        }
        return { ok: false, detail: "no OA copy" };
      },
      proxy: async (t, dest) => {
        calls.push(`proxy:${t.bibkey}`);
        if (t.bibkey === "GearX") {
          writeFileSync(dest, PDF_BYTES);
          return { ok: true, detail: "downloaded via proxy" };
        }
        return { ok: false, detail: "proxy failed" };
      },
      pageCount: async () => 10,
    };

    const targets: FetchTarget[] = [
      { bibkey: "WidgetP", doi: "10.1234/widget.p", title: "Widgets via Paperpile" },
      { bibkey: "SprocketO", doi: "10.1234/sprocket.o", title: "Sprockets via OA" },
      { bibkey: "GearX", doi: "10.1234/gear.x", title: "Gears via Proxy" },
    ];

    const res = await fetchMissing(targets, { outDir, runners });

    expect(calls).toEqual([
      "paperpile:WidgetP",
      "paperpile:SprocketO",
      "oa:SprocketO",
      "paperpile:GearX",
      "oa:GearX",
      "proxy:GearX",
    ]);

    const p = res.get("WidgetP")!;
    expect(p.fulltext).toBe("fetched");
    expect(p.route).toBe("paperpile");
    expect(p.path).toBe(join(outDir, "WidgetP.pdf"));
    expect(p.attempts?.map((a) => [a.route, a.ok])).toEqual([["paperpile", true]]);

    const o = res.get("SprocketO")!;
    expect(o.fulltext).toBe("fetched");
    expect(o.route).toBe("oa");
    expect(o.path).toBe(join(outDir, "SprocketO.pdf"));
    expect(o.attempts?.map((a) => [a.route, a.ok])).toEqual([
      ["paperpile", false],
      ["oa", true],
    ]);

    const x = res.get("GearX")!;
    expect(x.fulltext).toBe("fetched");
    expect(x.route).toBe("proxy");
    expect(x.path).toBe(join(outDir, "GearX.pdf"));
    expect(x.attempts?.map((a) => [a.route, a.ok])).toEqual([
      ["paperpile", false],
      ["oa", false],
      ["proxy", true],
    ]);
  });

  it("rejects non-%PDF output even when the runner returns ok, and falls through to the next route", async () => {
    const outDir = mkTmp("cite-check-fetch-nonpdf-");
    const calls: string[] = [];

    const runners: Runners = {
      paperpile: async (_t, dest) => {
        calls.push("paperpile");
        writeFileSync(dest, "<html><body>not a pdf</body></html>");
        return { ok: true, detail: "wrote html" };
      },
      oa: async (_t, dest) => {
        calls.push("oa");
        writeFileSync(dest, PDF_BYTES);
        return { ok: true, detail: "real pdf" };
      },
      proxy: async () => {
        calls.push("proxy");
        return { ok: false, detail: "should not be called" };
      },
      pageCount: async () => 5,
    };

    const res = await fetchMissing(
      [{ bibkey: "HtmlStub", doi: "10.1234/html.1", title: "Html Stub Study" }],
      { outDir, runners },
    );

    expect(calls).toEqual(["paperpile", "oa"]);
    const got = res.get("HtmlStub")!;
    expect(got.fulltext).toBe("fetched");
    expect(got.route).toBe("oa");
    expect(got.attempts?.length).toBe(2);
    expect(got.attempts?.[0].route).toBe("paperpile");
    expect(got.attempts?.[0].ok).toBe(false);
    expect(got.attempts?.[1].route).toBe("oa");
    expect(got.attempts?.[1].ok).toBe(true);
  });

  it("skips proxy when target has no DOI and records 'no DOI' in the missing reason", async () => {
    const outDir = mkTmp("cite-check-fetch-nodoi-");
    const calls: string[] = [];

    const runners: Runners = {
      paperpile: async () => {
        calls.push("paperpile");
        return { ok: false, detail: "absent" };
      },
      oa: async () => {
        calls.push("oa");
        return { ok: false, detail: "no OA match" };
      },
      proxy: async () => {
        calls.push("proxy");
        return { ok: true, detail: "should never run" };
      },
      pageCount: async () => 1,
    };

    const res = await fetchMissing(
      [{ bibkey: "NoDoiA", title: "Widgets Without Identifiers" }],
      { outDir, runners },
    );

    expect(calls).toEqual(["paperpile", "oa"]);
    const got = res.get("NoDoiA")!;
    expect(got.fulltext).toBe("missing");
    expect(got.reason ?? "").toContain("no DOI");
    expect((got.reason ?? "").trim().length).toBeGreaterThan(0);
  });

  it("enforces proxy page budget before calling proxy: DEFAULT_PROXY_PAGES is 200, and 3x120-page targets under 200-page cap fetches 2 and defers the 3rd", async () => {
    expect(DEFAULT_PROXY_PAGES).toBe(200);
    const outDir = mkTmp("cite-check-fetch-budget-");
    const proxyCalled: string[] = [];

    const runners: Runners = {
      paperpile: async () => ({ ok: false, detail: "not in library" }),
      oa: async () => ({ ok: false, detail: "paywalled" }),
      proxy: async (t, dest) => {
        proxyCalled.push(t.bibkey);
        writeFileSync(dest, PDF_BYTES);
        return { ok: true, detail: "fetched via proxy" };
      },
      pageCount: async () => 120,
    };

    const targets: FetchTarget[] = [
      { bibkey: "Proxy1", doi: "10.1234/proxy.1", title: "Proxy Paper One" },
      { bibkey: "Proxy2", doi: "10.1234/proxy.2", title: "Proxy Paper Two" },
      { bibkey: "Proxy3", doi: "10.1234/proxy.3", title: "Proxy Paper Three" },
    ];

    const res = await fetchMissing(targets, { outDir, proxyPages: 200, runners });

    expect(proxyCalled).toEqual(["Proxy1", "Proxy2"]);
    expect(res.get("Proxy1")?.fulltext).toBe("fetched");
    expect(res.get("Proxy1")?.route).toBe("proxy");
    expect(res.get("Proxy2")?.fulltext).toBe("fetched");
    expect(res.get("Proxy2")?.route).toBe("proxy");

    const third = res.get("Proxy3")!;
    expect(third.fulltext).toBe("missing");
    expect(third.reason ?? "").toContain("deferred: proxy page budget");
  });

  it("fails closed when pageCount throws after a proxy fetch: keeps first file, records failure, and defers remaining proxy targets", async () => {
    const outDir = mkTmp("cite-check-fetch-pagecount-fail-");
    const proxyCalled: string[] = [];

    const runners: Runners = {
      paperpile: async () => ({ ok: false, detail: "not in library" }),
      oa: async () => ({ ok: false, detail: "paywalled" }),
      proxy: async (t, dest) => {
        proxyCalled.push(t.bibkey);
        writeFileSync(dest, PDF_BYTES);
        return { ok: true, detail: "fetched via proxy" };
      },
      pageCount: async () => {
        throw new Error("pdfinfo not found");
      },
    };

    const targets: FetchTarget[] = [
      { bibkey: "FailCount1", doi: "10.1234/failcount.1", title: "Proxy Paper One" },
      { bibkey: "FailCount2", doi: "10.1234/failcount.2", title: "Proxy Paper Two" },
      { bibkey: "FailCount3", doi: "10.1234/failcount.3", title: "Proxy Paper Three" },
    ];

    const res = await fetchMissing(targets, { outDir, proxyPages: 200, runners });

    expect(proxyCalled).toEqual(["FailCount1"]);

    const first = res.get("FailCount1")!;
    expect(first.fulltext).toBe("fetched");
    expect(first.route).toBe("proxy");
    const proxyAttempt = first.attempts?.find((a) => a.route === "proxy");
    expect(proxyAttempt?.detail ?? "").toMatch(/page count/i);
    expect(proxyAttempt?.detail ?? "").toContain("pdfinfo not found");

    for (const k of ["FailCount2", "FailCount3"]) {
      const s = res.get(k)!;
      expect(s.fulltext).toBe("missing");
      expect(s.reason ?? "").toContain("deferred: proxy page budget");
    }
  });

  it("records a non-empty reason for every missing source", async () => {
    const outDir = mkTmp("cite-check-fetch-missing-");
    const runners: Runners = {
      paperpile: async () => ({ ok: false, detail: "missing in paperpile" }),
      oa: async () => ({ ok: false, detail: "no OA url" }),
      proxy: async () => ({ ok: false, detail: "publisher captcha" }),
      pageCount: async () => 1,
    };

    const res = await fetchMissing(
      [
        { bibkey: "MissWithDoi", doi: "10.1234/miss.1", title: "Unreachable Paper" },
        { bibkey: "MissBare" },
      ],
      { outDir, runners },
    );

    for (const k of ["MissWithDoi", "MissBare"]) {
      const s = res.get(k)!;
      expect(s.fulltext).toBe("missing");
      expect(typeof s.reason).toBe("string");
      expect(s.reason!.trim().length).toBeGreaterThan(0);
    }
  });

  it("default paperpile runner passes --bib when set and omits --bib when absent", async () => {
    const binDir = mkTmp("cite-check-fake-paperpile-bin-");
    const outDir = mkTmp("cite-check-fake-paperpile-out-");
    const bibDir = mkTmp("cite-check-fake-paperpile-bib-");
    const logPath = join(binDir, "argv.log");
    const bibPath = join(bibDir, "synthetic.bib");
    const fakeBin = join(binDir, "paperpile");

    const script = [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${logPath}'`,
      'out=""',
      "while [ $# -gt 0 ]; do",
      '  if [ "$1" = "--out" ]; then',
      '    out="$2"',
      "    shift 2",
      "  else",
      "    shift",
      "  fi",
      "done",
      `printf '%%PDF-1.4\\n%% synthetic paperpile output\\n' > "$out/paper.pdf"`,
      "exit 0",
      "",
    ].join("\n");
    writeFileSync(fakeBin, script, "utf-8");
    chmodSync(fakeBin, 0o755);

    const failingStubs: Partial<Runners> = {
      oa: async () => ({ ok: false, detail: "oa stub fail" }),
      proxy: async () => ({ ok: false, detail: "proxy stub fail" }),
      pageCount: async () => 1,
    };

    const origPath = process.env.PATH;
    process.env.PATH = `${binDir}:${origPath ?? ""}`;
    try {
      const resWithBib = await fetchMissing(
        [{ bibkey: "SynthWithBib", bib: bibPath }],
        { outDir, runners: failingStubs },
      );
      const gotWithBib = resWithBib.get("SynthWithBib")!;
      expect(gotWithBib.fulltext).toBe("fetched");
      expect(gotWithBib.route).toBe("paperpile");

      const resNoBib = await fetchMissing(
        [{ bibkey: "SynthNoBib" }],
        { outDir, runners: failingStubs },
      );
      const gotNoBib = resNoBib.get("SynthNoBib")!;
      expect(gotNoBib.fulltext).toBe("fetched");
      expect(gotNoBib.route).toBe("paperpile");
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
    }

    const lines = readFileSync(logPath, "utf-8").trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("fetch SynthWithBib");
    expect(lines[0]).toContain(`--bib ${bibPath}`);
    expect(lines[1]).toContain("fetch SynthNoBib");
    expect(lines[1]).not.toContain("--bib");
  });
});
