# Standalone Reference Existence Check (`existence.ts`)

Mechanical field-level verification of bibliography entries against CrossRef and OpenAlex, plus WRDS lookup for federal case citations. No LLM calls.

## Standalone CLI

`existence.ts` compares each bib entry's title, year, authors, journal, volume, pages, and DOI against the best CrossRef or OpenAlex record (CrossRef by DOI → CrossRef bibliographic search by title + first author → OpenAlex search).

```bash
# Check every entry in a .bib file
bun ${CLAUDE_SKILL_DIR}/existence.ts --bib refs.bib

# Check specific keys; --json for machine-readable output
bun ${CLAUDE_SKILL_DIR}/existence.ts --bib /tmp/paperpile.bib --keys Smith2020-ab,Jones2019-cd --json
```

`CROSSREF_MAILTO` is optional: when set, it is sent as the contact address on CrossRef and OpenAlex requests.

It prints a `| Bibkey | Status | Failing fields |` table (each failing field with the value found), then `Needs web search: <keys>`, and exits `0` regardless of statuses (`2` on usage error or unreadable bib).

### Matching rules & statuses

Fields compare on normalized values: title within 15% edit distance, authors by surname in order (90% agreement; `et al.` covers the tail), journal as a substring either way, pages by first page, and year / volume / DOI exact. A field empty on either side is `missing`, never a mismatch.

| Status | Meaning | Next step |
|---|---|---|
| `CORRECT` | Record matched and no compared field disagrees | Verified |
| `MINOR_INCONSISTENCY` | Title and authors match; year, journal, volume, pages, or DOI disagree | `FIELD_ERROR` — check failing field against the found value |
| `MAJOR_INCONSISTENCY` | No record within title tolerance, DOI resolves to a different title, or authors disagree | Web search |
| `SKIPPED` | No title and no DOI, or lookup failed | Web search |

**Web-search only the residue** (`Needs web search:` line — `MAJOR_INCONSISTENCY` and `SKIPPED`). A `CORRECT` or `MINOR_INCONSISTENCY` entry is already resolved.

## Federal Case Existence via WRDS

Cases have no CrossRef or OpenAlex record. Verify federal civil cases against the FJC Integrated Database (`fjc_litigation.civil`) or Audit Analytics (`audit_corp_legal.f14_lit_legal_case`) on WRDS:

```bash
ssh wrds "echo \"SELECT plaintiff, defendant, docket, district, filedate
FROM fjc_litigation.civil
WHERE plaintiff ILIKE '%smith%' AND defendant ILIKE '%jones%'
AND filedate BETWEEN '2018-01-01' AND '2020-12-31'
LIMIT 10;\" | psql -h wrds-pgdata.wharton.upenn.edu -p 9737 -d wrds"
```

- Match on `plaintiff` and `defendant` (`casename` is sparsely populated); filter `nos = 850` for securities/commodities cases.
- Federal civil cases only (no state court cases); appellate names may differ from trial court names.
- Statutes have no structured existence database wired up (`SKIPPED_NO_GROUND_TRUTH`).
