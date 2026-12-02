/**
 * T5 — source-verify/scripts/existence.ts: field-level reference existence check
 * against CrossRef and OpenAlex.
 *
 * Guarded dynamic import: before the module exists every test fails on its first
 * assertion. The network is replaced by an injected fake fetch returning canned
 * CrossRef / OpenAlex JSON; no real request is ever made.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

const mod: any = await import("../scripts/existence").catch((e) => ({ __loadError: String(e) }));

function loaded(name: string): void {
  expect(mod[name] === undefined ? `missing export ${name}: ${mod.__loadError ?? ""}` : "ok").toBe("ok");
}

// ---------------------------------------------------------------------------
// Canned API payloads (synthetic).
// ---------------------------------------------------------------------------

const DOI = "10.1234/widgets.2020.001";

const CROSSREF_WORK = {
  DOI,
  type: "journal-article",
  title: ["A Study of Widgets"],
  author: [
    { given: "Alice", family: "Smith", sequence: "first" },
    { given: "Bob", family: "Jones", sequence: "additional" },
  ],
  "container-title": ["Journal of Widget Research"],
  volume: "12",
  issue: "3",
  page: "101-120",
  issued: { "date-parts": [[2020, 3, 1]] },
  "published-print": { "date-parts": [[2020, 3]] },
  URL: `https://doi.org/${DOI}`,
};

const CROSSREF_UNRELATED = {
  ...CROSSREF_WORK,
  DOI: "10.9999/gadgets.1999.7",
  title: ["Gadget Economics Revisited"],
  author: [{ given: "Carol", family: "Brown", sequence: "first" }],
  "container-title": ["Gadget Quarterly"],
  volume: "4",
  page: "1-9",
  issued: { "date-parts": [[1999]] },
};

const OPENALEX_WORK = {
  id: "https://openalex.org/W0000000001",
  doi: `https://doi.org/${DOI}`,
  title: "A Study of Widgets",
  display_name: "A Study of Widgets",
  publication_year: 2020,
  authorships: [
    { author_position: "first", author: { display_name: "Alice Smith" } },
    { author_position: "last", author: { display_name: "Bob Jones" } },
  ],
  primary_location: { source: { display_name: "Journal of Widget Research" } },
  biblio: { volume: "12", issue: "3", first_page: "101", last_page: "120" },
};

const OPENALEX_UNRELATED = {
  ...OPENALEX_WORK,
  id: "https://openalex.org/W0000000002",
  doi: "https://doi.org/10.9999/gadgets.1999.7",
  title: "Gadget Economics Revisited",
  display_name: "Gadget Economics Revisited",
  publication_year: 1999,
  authorships: [{ author_position: "first", author: { display_name: "Carol Brown" } }],
};

const CITED_EXACT = {
  title: "A Study of Widgets",
  year: "2020",
  authors: ["Smith, Alice", "Jones, Bob"],
  journal: "Journal of Widget Research",
  volume: "12",
  pages: "101--120",
  doi: DOI,
};

// ---------------------------------------------------------------------------
// Fake fetch.
// ---------------------------------------------------------------------------

interface Routes {
  doi?: { status: number; body?: unknown };
  crossrefQuery?: unknown[];
  openalex?: unknown[];
  throwAll?: boolean;
}

function fakeFetch(routes: Routes) {
  const urls: string[] = [];
  let inflight = 0;
  let maxInflight = 0;
  const fn = async (input: any, _init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      await new Promise((r) => setTimeout(r, 2));
      if (routes.throwAll) throw new TypeError("fetch failed: network unreachable");
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      const u = new URL(url);
      if (u.hostname === "api.crossref.org" && /^\/works\/.+/.test(u.pathname)) {
        const r = routes.doi ?? { status: 404, body: { status: "error", message: "Resource not found." } };
        return json(r.status, r.body ?? { status: "error" });
      }
      if (u.hostname === "api.crossref.org" && u.pathname === "/works") {
        const items = routes.crossrefQuery ?? [];
        return json(200, { status: "ok", "message-type": "work-list", message: { "total-results": items.length, items } });
      }
      if (u.hostname === "api.openalex.org") {
        const results = routes.openalex ?? [];
        return json(200, { meta: { count: results.length }, results });
      }
      return json(404, { error: "unexpected host" });
    } finally {
      inflight--;
    }
  };
  return { fn, urls, maxInflight: () => maxInflight };
}

let savedMailto: string | undefined;
beforeEach(() => {
  savedMailto = process.env.CROSSREF_MAILTO;
  delete process.env.CROSSREF_MAILTO;
});
afterEach(() => {
  if (savedMailto === undefined) delete process.env.CROSSREF_MAILTO;
  else process.env.CROSSREF_MAILTO = savedMailto;
});

// ---------------------------------------------------------------------------
// parseBibFields
// ---------------------------------------------------------------------------

describe("parseBibFields", () => {
  const BIB = `
@article{Smith2020-ab,
  title = {A Study of Widgets},
  author = {Smith, Alice and Jones, Bob},
  journal = {Journal of Widget Research},
  year = {2020},
  volume = {12},
  pages = {101--120},
  doi = {${DOI}}
}

@book{Jones2019,
  title = {{Gadgets and Gizmos}},
  author = {Jones, Bob},
  year = {2019}
}
`;

  it("parses each entry's fields keyed by bibkey", () => {
    loaded("parseBibFields");
    const m: Map<string, any> = mod.parseBibFields(BIB);
    expect([...m.keys()].sort()).toEqual(["Jones2019", "Smith2020-ab"]);
    const s = m.get("Smith2020-ab");
    expect(s.title).toBe("A Study of Widgets");
    expect(String(s.year)).toBe("2020");
    expect(s.authors.length).toBe(2);
    expect(s.authors[0]).toContain("Smith");
    expect(s.authors[1]).toContain("Jones");
    expect(s.journal).toBe("Journal of Widget Research");
    expect(String(s.volume)).toBe("12");
    expect(s.pages).toContain("101");
    expect(s.doi).toBe(DOI);
  });

  it("strips double braces from titles and leaves absent fields undefined", () => {
    loaded("parseBibFields");
    const j = mod.parseBibFields(BIB).get("Jones2019");
    expect(j.title).toBe("Gadgets and Gizmos");
    expect(j.authors.length).toBe(1);
    expect(j.doi).toBeUndefined();
    expect(j.volume).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// compareFields
// ---------------------------------------------------------------------------

describe("compareFields", () => {
  const cmp = (field: string, a: unknown, b: unknown) =>
    mod.compareFields({ [field]: a }, { [field]: b })[field];

  it("title: normalised, Levenshtein within 15% of the longer string", () => {
    loaded("compareFields");
    expect(cmp("title", "A Study of Widgets", "A study of widgets.")).toBe("match");
    expect(cmp("title", "A Study of Widgets", "A Stüdy of Widgets")).toBe("match");
    expect(cmp("title", "A Study of Widgets", "A Study of Widgest")).toBe("match");
    expect(cmp("title", "A Study of Widgets", "A Study of Widgets and Their Evidence")).toBe("mismatch");
    expect(cmp("title", "A Study of Widgets", "Gadgets and Gizmos")).toBe("mismatch");
  });

  it("year: first four digits, exact", () => {
    loaded("compareFields");
    expect(cmp("year", "2020", "2020-05-01")).toBe("match");
    expect(cmp("year", "2020", "2021")).toBe("mismatch");
  });

  it("authors: surnames by position, 90% agreement, et al. as a tail wildcard", () => {
    loaded("compareFields");
    expect(cmp("authors", ["Smith, Alice", "Jones, Bob"], ["Smith, A.", "Jones, B."])).toBe("match");
    expect(cmp("authors", ["Smith, Alice", "Jones, Bob"], ["Brown, Carol", "White, Dan"])).toBe("mismatch");
    expect(cmp("authors", ["Smith, Alice", "Jones, Bob"], ["Jones, Bob", "Smith, Alice"])).toBe("mismatch");
    expect(cmp("authors", ["Smith, Alice", "et al."], ["Smith, Alice", "Jones, Bob", "Lee, Cy"])).toBe("match");
  });

  it("journal: normalised substring either way", () => {
    loaded("compareFields");
    expect(cmp("journal", "Journal of Widget Research", "The Journal of Widget Research")).toBe("match");
    expect(cmp("journal", "The Journal of Widget Research", "journal of widget research")).toBe("match");
    expect(cmp("journal", "Journal of Widget Research", "Gadget Quarterly")).toBe("mismatch");
  });

  it("volume exact; pages by first page", () => {
    loaded("compareFields");
    expect(cmp("volume", "12", "12")).toBe("match");
    expect(cmp("volume", "12", "13")).toBe("mismatch");
    expect(cmp("pages", "101--120", "101-120")).toBe("match");
    expect(cmp("pages", "101--120", "101")).toBe("match");
    expect(cmp("pages", "101--120", "205-220")).toBe("mismatch");
  });

  it("doi: lowercased, with doi: and https://doi.org/ stripped", () => {
    loaded("compareFields");
    expect(cmp("doi", "10.1234/ABC.1", "https://doi.org/10.1234/abc.1")).toBe("match");
    expect(cmp("doi", "doi:10.1234/abc.1", "10.1234/ABC.1")).toBe("match");
    expect(cmp("doi", "10.1234/abc.1", "10.1234/abc.2")).toBe("mismatch");
  });

  it("reports 'missing' when either side lacks the field, for every field", () => {
    loaded("compareFields");
    const r = mod.compareFields({ title: "A Study of Widgets" }, { volume: "12", title: "" });
    for (const f of ["title", "year", "authors", "journal", "volume", "pages", "doi"]) {
      expect({ f, v: r[f] }).toEqual({ f, v: "missing" });
    }
  });
});

// ---------------------------------------------------------------------------
// classifyFields
// ---------------------------------------------------------------------------

describe("classifyFields", () => {
  const ALL_MATCH = {
    title: "match",
    year: "match",
    authors: "match",
    journal: "match",
    volume: "match",
    pages: "match",
    doi: "match",
  };

  it("CORRECT when everything present matches", () => {
    loaded("classifyFields");
    expect(mod.classifyFields(ALL_MATCH)).toBe("CORRECT");
    expect(mod.classifyFields({ ...ALL_MATCH, volume: "missing", doi: "missing" })).toBe("CORRECT");
  });

  it("MAJOR on a title or authors mismatch", () => {
    loaded("classifyFields");
    expect(mod.classifyFields({ ...ALL_MATCH, title: "mismatch" })).toBe("MAJOR_INCONSISTENCY");
    expect(mod.classifyFields({ ...ALL_MATCH, authors: "mismatch" })).toBe("MAJOR_INCONSISTENCY");
    expect(mod.classifyFields({ ...ALL_MATCH, title: "mismatch", volume: "mismatch" })).toBe("MAJOR_INCONSISTENCY");
  });

  it("MINOR when title and authors are fine but a lesser field mismatches", () => {
    loaded("classifyFields");
    for (const f of ["year", "journal", "volume", "pages", "doi"]) {
      expect({ f, s: mod.classifyFields({ ...ALL_MATCH, [f]: "mismatch" }) }).toEqual({ f, s: "MINOR_INCONSISTENCY" });
    }
  });
});

// ---------------------------------------------------------------------------
// lookupReference
// ---------------------------------------------------------------------------

describe("lookupReference", () => {
  it("returns CORRECT from CrossRef for an exact match, hitting /works/<doi> first", async () => {
    loaded("lookupReference");
    const f = fakeFetch({ doi: { status: 200, body: { status: "ok", message: CROSSREF_WORK } } });
    const r = await mod.lookupReference(CITED_EXACT, { fetch: f.fn });
    expect(r.status).toBe("CORRECT");
    expect(r.source).toBe("crossref");
    expect(f.urls.length).toBeGreaterThan(0);
    expect(decodeURIComponent(f.urls[0])).toContain(`api.crossref.org/works/${DOI}`);
    expect(r.fields.title).toBe("match");
    expect(r.fields.volume).toBe("match");
    expect(r.candidate?.title).toBe("A Study of Widgets");
  });

  it("returns MINOR_INCONSISTENCY when only the volume is wrong", async () => {
    loaded("lookupReference");
    const f = fakeFetch({ doi: { status: 200, body: { status: "ok", message: CROSSREF_WORK } } });
    const r = await mod.lookupReference({ ...CITED_EXACT, volume: "13" }, { fetch: f.fn });
    expect(r.status).toBe("MINOR_INCONSISTENCY");
    expect(r.fields.volume).toBe("mismatch");
    expect(r.fields.title).toBe("match");
  });

  it("returns MAJOR_INCONSISTENCY when the authors are wrong", async () => {
    loaded("lookupReference");
    const f = fakeFetch({ doi: { status: 200, body: { status: "ok", message: CROSSREF_WORK } } });
    const r = await mod.lookupReference(
      { ...CITED_EXACT, authors: ["Brown, Carol", "White, Dan"] },
      { fetch: f.fn },
    );
    expect(r.status).toBe("MAJOR_INCONSISTENCY");
    expect(r.fields.authors).toBe("mismatch");
  });

  it("falls back to the CrossRef bibliographic query (title + first author, rows=5) without a DOI", async () => {
    loaded("lookupReference");
    const { doi: _drop, ...noDoi } = CITED_EXACT;
    const f = fakeFetch({ crossrefQuery: [CROSSREF_UNRELATED, CROSSREF_WORK] });
    const r = await mod.lookupReference(noDoi, { fetch: f.fn });
    expect(r.status).toBe("CORRECT");
    expect(r.source).toBe("crossref");
    expect(r.candidate?.title).toBe("A Study of Widgets");
    const q = new URL(f.urls[0]);
    expect(q.hostname).toBe("api.crossref.org");
    expect(q.pathname).toBe("/works");
    expect(q.searchParams.get("query.bibliographic") ?? "").toContain("A Study of Widgets");
    expect(q.searchParams.get("query.bibliographic") ?? "").toContain("Smith");
    expect(q.searchParams.get("rows")).toBe("5");
  });

  it("uses OpenAlex when CrossRef has no title-passing candidate", async () => {
    loaded("lookupReference");
    const { doi: _drop, ...noDoi } = CITED_EXACT;
    const f = fakeFetch({ crossrefQuery: [], openalex: [OPENALEX_WORK] });
    const r = await mod.lookupReference(noDoi, { fetch: f.fn });
    expect(r.status).toBe("CORRECT");
    expect(r.source).toBe("openalex");
    expect(f.urls.some((u) => new URL(u).hostname === "api.openalex.org")).toBe(true);
    const crossIdx = f.urls.findIndex((u) => new URL(u).hostname === "api.crossref.org");
    const oaIdx = f.urls.findIndex((u) => new URL(u).hostname === "api.openalex.org");
    expect(crossIdx).toBeGreaterThan(-1);
    expect(oaIdx).toBeGreaterThan(crossIdx);
  });

  it("returns MAJOR_INCONSISTENCY when no candidate passes the title threshold", async () => {
    loaded("lookupReference");
    const { doi: _drop, ...noDoi } = CITED_EXACT;
    const f = fakeFetch({ crossrefQuery: [CROSSREF_UNRELATED], openalex: [OPENALEX_UNRELATED] });
    const r = await mod.lookupReference(noDoi, { fetch: f.fn });
    expect(r.status).toBe("MAJOR_INCONSISTENCY");
    expect(f.urls.some((u) => new URL(u).hostname === "api.openalex.org")).toBe(true);
  });

  it("returns SKIPPED with no request when the reference has neither title nor DOI", async () => {
    loaded("lookupReference");
    const f = fakeFetch({ doi: { status: 200, body: { status: "ok", message: CROSSREF_WORK } } });
    const r = await mod.lookupReference({ authors: ["Smith, Alice"], year: "2020", volume: "12" }, { fetch: f.fn });
    expect(r.status).toBe("SKIPPED");
    expect(f.urls.length).toBe(0);
  });

  it("returns SKIPPED when fetch throws", async () => {
    loaded("lookupReference");
    const f = fakeFetch({ throwAll: true });
    const r = await mod.lookupReference(CITED_EXACT, { fetch: f.fn });
    expect(r.status).toBe("SKIPPED");
    expect(f.urls.length).toBeGreaterThan(0);
  });

  it("runs its requests sequentially", async () => {
    loaded("lookupReference");
    const { doi: _drop, ...noDoi } = CITED_EXACT;
    const f = fakeFetch({ crossrefQuery: [CROSSREF_UNRELATED], openalex: [OPENALEX_UNRELATED] });
    await mod.lookupReference(noDoi, { fetch: f.fn });
    expect(f.urls.length).toBeGreaterThan(1);
    expect(f.maxInflight()).toBe(1);
  });

  it("puts no mailto in any URL unless one is supplied", async () => {
    loaded("lookupReference");
    const { doi: _drop, ...noDoi } = CITED_EXACT;
    const f = fakeFetch({ crossrefQuery: [CROSSREF_UNRELATED], openalex: [OPENALEX_UNRELATED] });
    await mod.lookupReference(noDoi, { fetch: f.fn });
    expect(f.urls.length).toBeGreaterThan(1);
    for (const u of f.urls) expect(u.toLowerCase()).not.toContain("mailto");
  });

  it("passes opts.mailto, or CROSSREF_MAILTO from the environment, through to the requests", async () => {
    loaded("lookupReference");
    const f1 = fakeFetch({ doi: { status: 200, body: { status: "ok", message: CROSSREF_WORK } } });
    await mod.lookupReference(CITED_EXACT, { fetch: f1.fn, mailto: "widget-tester" });
    expect(f1.urls.some((u) => new URL(u).searchParams.get("mailto") === "widget-tester")).toBe(true);

    process.env.CROSSREF_MAILTO = "env-widget-tester";
    const f2 = fakeFetch({ doi: { status: 200, body: { status: "ok", message: CROSSREF_WORK } } });
    await mod.lookupReference(CITED_EXACT, { fetch: f2.fn });
    expect(f2.urls.some((u) => new URL(u).searchParams.get("mailto") === "env-widget-tester")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// webSearchResidue
// ---------------------------------------------------------------------------

describe("webSearchResidue", () => {
  it("returns the bibkeys whose status is MAJOR_INCONSISTENCY or SKIPPED", () => {
    loaded("webSearchResidue");
    const results = new Map<string, any>([
      ["Smith2020-ab", { status: "CORRECT", fields: {}, source: "crossref" }],
      ["Jones2019", { status: "MAJOR_INCONSISTENCY", fields: {}, source: "crossref" }],
      ["Brown2018", { status: "MINOR_INCONSISTENCY", fields: {}, source: "openalex" }],
      ["White2017", { status: "SKIPPED", fields: {}, source: null }],
    ]);
    expect([...mod.webSearchResidue(results)].sort()).toEqual(["Jones2019", "White2017"]);
  });
});
