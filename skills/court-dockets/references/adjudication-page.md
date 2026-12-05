# Adjudication page

A static page for a human to settle disagreements between two coders (two models, or a rule and a
model). Two optional tabs: **dates** (each coder dated an event in a PDF) and **dockets** (each
classified how a case ended). Source: `assets/adjudication-page/index.html`; data from
`scripts/build_adjudication_data.py`. Use it when a gate needs a human reference instead of a
second model, and the disagreement set is small enough to read (tens of cases, not thousands).

## Build data.json

```bash
python3 scripts/build_adjudication_data.py --map map.json --dates dates.csv --dockets dockets.csv \
  [--extra extra.csv --extra-on legal_case_key,cik] [--base-dir .] --out data.json
```

Either CSV may be omitted; that tab disappears from the page. `pdftotext -layout` extracts each
cited page; pages under `--min-chars` (150) non-space characters are OCRed (`pdftoppm` to a temp
file, then `tesseract`). Page extraction runs in a thread pool. `--extra` left-joins another CSV on
`--extra-on` (export a parquet to CSV first) — use it for `reference_dates` and `filed` when they
live in another table. Test on a few rows before the full set.

## map.json

`meta` is copied into data.json; every project-specific word on the page comes from it. The `dates`
and `dockets` blocks name CSV columns; `{col}` in a template is filled from the row.

```json
{"meta": {
   "title": "", "intro": "",
   "coders": {"a": {"name": "Gemini", "role": "production coder"}, "b": "Claude"},
   "dates": {"tab_label": "", "short": "", "decision_title": "", "value_label": "",
             "reference_caption": "… {ref} …", "period_label": "", "period_none": "", "filed_label": "",
             "reasons": {"code": "label"},
             "verdicts": [["a","A is right"], {"id":"own","label":"My date","fill":"own"},
                          {"id":"unclear","label":"Cannot tell","optional":true}]},
   "dockets": {"tab_label": "", "short": "", "decision_title": "", "categories": ["x", ["y","Y label"]],
               "comparator_label": "", "legend": {"a": "", "b": ""}, "coders": {"a": "", "b": ""},
               "filter_placeholder": "", "note_placeholder": ""}},
 "dates":   {"key","a_value","a_quote","a_page","a_note","a_sub","b_*","filed","reference_dates",
             "pdf","reason","reference_label":"tmpl","subtitle":"tmpl","info":"tmpl",
             "flags":[{"column","equals","text"}]},
 "dockets": {"key","a_value","a_quote","a_note","a_sub":"tmpl","a_decisive","b_*","comparator",
             "docket":"path column","source","subtitle":"tmpl","info":"tmpl"}}
```

Defaults: coders `Coder A`/`Coder B`; verdicts `a`, `b` (each fills the date input from that
coder's value), `both`, `own` (clears and focuses), `unclear` (optional). `fill` is `a`, `b` or `own`;
an option without `optional` requires a date. `dockets.coders` overrides the global coders per tab.
`key` has a trailing `.0` stripped. Docket paths resolve against `--base-dir`.

## data.json

```
{"meta": {...},
 "dates":   [{key, a_value, a_quote, a_page, a_note, a_sub, b_value, b_quote, b_page, b_note, b_sub,
              filed, reference_dates: ["YYYY-MM-DD",…], reference_label, reason, subtitle, info,
              flags: [str], pdf_path, pages: {"<page>": text}}],
 "dockets": [{key, a_value, a_quote, a_note, a_sub, b_value, b_quote, b_note, b_sub,
              a_decisive: [id|No], b_decisive: [id|No], comparator, source, subtitle, info,
              docket: "[E0001] YYYY-MM-DD | No. N | text\n…"}]}
```

A docket entry is highlighted for side A or B when its `E` id or its `No.` is in that side's
`*_decisive` list. The page escapes every data value.

## Publish

Artifact tool: file `index.html` (the asset), `files: {data.json}`, `capabilities: {db: {}}`.
Without the db capability the page still loads, shows the cases read-only, and says decisions will
not save; a 10 s timeout covers a storage connection that never answers.

## Read decisions back

Decisions live in the artifact db: collection `dates` and collection `dockets`, one doc per case,
`case_<key>`. Run `ArtifactData` `list` on each collection. Fields: `key`, `at`, `note`, plus
`verdict` and `value` (dates) or `category` (dockets). Flatten to CSV keyed on `key` and join to
the source CSV; `value` is the human date and `verdict` says which coder it agreed with.
