---
name: batch-router
version: 1.0
description: "Use when the user says 'bulk LLM job', 'batch job', 'submit a batch job', 'run this prompt over all the documents', 'process thousands of PDFs', 'extract fields from every filing', 'code each filing', 'label / annotate these documents', 'hand-code these', 'have agents read each document', 'which batch provider', 'cheapest way to run this over N rows', 'spend my API credits', 'Claude or OpenAI or Gemini for this batch', or needs any per-row LLM extraction, classification or enrichment over many inputs."
user-invocable: false
---

# Batch router

Picks the provider for one batch job and hands off. It never submits: the handoff is to
`claude-batch`, `openai-batch` or `gemini-vertex`, which own the request format, the pilot and the
submission.

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

<EXTREMELY-IMPORTANT>
## IRON LAW: BATCH BY DEFAULT, NEVER SYNC — AND NO FULL PAID RUN WITHOUT EDDY'S YES

Every bulk LLM job goes through a provider's Batch API (half price), never a loop of synchronous calls
and never an interactive-agent fan-out; one synchronous `verify` per job is the only sync call. The full
run waits for the pilot's `results --input` exit 0, its parsed records passing `verify_provenance.py verify`
exit 0, and a message from Eddy approving the cost this router printed. A sync loop that "already works"
still costs double, and a fan-out of agents bills the shared Claude accounts per document.
</EXTREMELY-IMPORTANT>

## Route

```bash
uv run ${CLAUDE_SKILL_DIR}/scripts/route_batch.py --requests 5000 --in-tokens 3000 --out-tokens 300 \
  [--tier cheap|mid|top|frontier | --model <id>] [--needs pdf|vision|audio|video|embeddings|long-context|web-search] \
  [--purpose research|consulting|other] [--balance uva=200 --balance nyu=200] [--json]
uv run ${CLAUDE_SKILL_DIR}/scripts/route_batch.py --jsonl requests.jsonl --out-tokens 300   # measured
```

Model table maintenance: `route_batch.py --propose [--json]` (advisory: new models the providers serve, newer same-family candidates per tier) and `--refresh [--table PATH]` (only writer of `available`, prices, `asOf` in `scripts/batch_models.json`; review the diff).

It prints a ranked table with a reason per row and the next command. **Document type decides first:**

0. **Document job → Gemini.** PDFs, images, audio, video, embeddings, or long context (mean input
   > 100k tokens/request, flagged automatically) rank Gemini first even when a Claude credit expires
   tomorrow; Claude and OpenAI rows become fallbacks. Pass `--needs` for every document type the job has.

**Text web-search job → Claude.** `--needs web-search` with no document type ranks the usable Claude
rows first (soonest-expiring credit first, then groups 1–3 below); OpenAI and Gemini grounding are
fallbacks. Pass `--max-uses` (default 3) for the per-row search cap.

Only a **text** job reaches the credit ranking:

1. **Prepaid credit that expires soonest**, covers the estimated cost +20%, and has a usable key.
2. Other prepaid credit (short balance, or expiry within 24h).
3. **Pay-per-token, cheapest model that fits**; Gemini Vertex wins a tie and is the default fallback.
4. Blocked: no key, or the batch path lacks a needed capability (Claude has no embeddings, audio or
   video). Listed, with why.

Over a provider's per-batch limit (Claude 100k / 256 MB, OpenAI 50k / 200 MB, Gemini 200k) the row says
how many shards. Details, prices and limits: [routing rules](references/routing.md).
`--in-tokens` is the per-request count AFTER slicing; `route_batch.py` prices all input uncached, so with a cached shared prefix the estimate is an upper bound.

Then invoke the skill the top row names (`workflows:claude-batch`, `workflows:openai-batch` or
`workflows:gemini-vertex`) and follow it: `validate` exit 0 → one `verify` → 5–10 row pilot whose
`results --input` exits 0 and whose parsed records pass `${CLAUDE_SKILL_DIR}/scripts/verify_provenance.py verify`
exit 0 → Eddy's yes to the printed cost → full run → `results --input` exit 0 →
`${CLAUDE_SKILL_DIR}/scripts/verify_provenance.py verify` exit 0.

## Provenance

Run `uv run ${CLAUDE_SKILL_DIR}/scripts/verify_provenance.py tier --source-root DIR` at planning;
thresholds live only in `LARGE_RUN`. Above `LARGE_RUN`, the extraction schema carries `file_path` and
`page_number` (or `table_locator`) only and verification runs `light` unless Eddy opts in (`--opt-in` /
`--tier full`). At or below `LARGE_RUN`, every extracted field carries verbatim `target_text` and
verification runs `full`. Read `testable` beside `verified` in the summary so empty extractions cannot
pass on silence (`${CLAUDE_PLUGIN_ROOT}/skills/gemini-vertex/references/scale-up-testing.md`, Gate Design).

Every output record keeps its `provenance` object whatever the task, schema or example says: "only these fields", "EXACT key names" and "no extra fields" govern the schema's own fields, never provenance; pass the schema as `verify --schema` so the key check allows it. On an API or tool failure emit the empty container (schema fields null, provenance kept) with a logged warning, never synthesized values.

## Preprocess papers

Before extracting from a paper, run `uv run ${CLAUDE_SKILL_DIR}/scripts/paper_manifest.py <paper.pdf|paper-dir> [--out DIR]`
(default `DIR` is `<INPUT dir>/processed`). Read `DIR/manifest.json` for each table's and figure's
`page_number` and `box` (`{x, y, width, height}` in [0,1], top-left origin) and for the PDF's
page-marked `text_file`, where `<TABLE>` and `<FIGURE>` tags sit in reading order. A record's
provenance takes `file_path` from the entry's `source`, plus its `page_number` and `box`. Exit 1 means
nothing was processable or a PDF entry carries `error` (often a paywall page saved as `.pdf`): fix that
input, never extract from it.

## Facts

- **Who pays for Gemini.** Research batches run on Vertex in the research project
  (`vertex_research_project` in accounts.toml; `--purpose research` prints it), never on the AI Studio
  `GOOGLE_API_KEY`. Every Cloud project bills Eddy's personal account (credits first), so pilot and cap
  every job. Consulting work needs its own project, never the research
  project; until one exists the router says ask Eddy.
- **No paid commitment without Eddy.** Ask before creating a billing account, a Cloud project, a
  prepayment or any other paid commitment.
- **Claude subscriptions are not a batch budget.** Daily agent work runs on the Claude Code subscription;
  the API credit ($200/month per org, three orgs, API and Message Batches only) is what batches spend.
- **Balances are never stored.** There is no balance API for Claude credits; the Console is the only
  source. Pass `--balance <account>=<usd>` from what Eddy or the Console reported today; without it the
  router assumes at most the monthly credit and prints `balance UNVERIFIED`. Writing a balance into
  `accounts.toml` creates a number that is silently wrong a day later.
- **Accounts are config**, at `$BATCH_ACCOUNTS` (default `~/.config/batch-router/accounts.toml`; shape in
  `references/accounts.example.toml`). This repo is public: org ids, emails and key paths never go in it.
- **OpenAI is pay-per-token** until its account says `credit_linked = true`: the ChatGPT Pro credit page
  never names Batch. Its batches can queue for hours; not for same-day results.
- **Credits expire at cycle end with no rollover.** An org whose credit lapses in four days with $200
  unspent is worth more than any per-token discount, which is why expiry outranks price — among text
  jobs. It never outranks document type: a PDF batch on Claude to "use up" credit buys worse
  extraction and a higher per-document bill than Gemini.
- **Web search is priced per search, not per row:** Claude and OpenAI $10/1k, Gemini $14/1k after 5k free a
  month. The router assumes 2 searches per row (`--searches-per-row`); a grounded Gemini run once cost
  $390 in searches against $30 in tokens, and October 2026 billed 26,344 searches against 5,490 visible.
  Pilot every grounded batch and cap it.
- **Claude web search in batches** ([web search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool),
  [web fetch](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool), 2026-11-20):
  `web_search_20260318` (dynamic filtering, Claude 4.6+; else `web_search_20250305`), `max_uses` per row;
  results bill as input tokens and usually cost more than the fee, failed searches are free, Batches
  throttle search per org, an admin can disable it (400). Web fetch is tokens only. Verified 2026-11-20: the
  monthly API credit pays web search fees (~10k input tokens per search, so tokens usually cost more than the $10/1,000 fee).
- **OpenRouter** is pay-as-you-go and never a default.

## Red flags — STOP

| About to | Do instead |
|---|---|
| Send a text job straight to gemini-vertex out of habit | Run the router; a prepaid Claude credit may be expiring unused |
| Route a PDF, image, audio, embeddings or >100k-token job to Claude to spend expiring credit | Gemini; spend the credit on a text job |
| Send a text web-search job to Gemini grounding | Claude web search; Gemini is the fallback |
| Run a research Gemini batch on the AI Studio `GOOGLE_API_KEY` | Vertex in the research project, `--purpose research` |
| Bill consulting work to the research project, or create a project for it | Ask Eddy |
| Loop synchronous API calls over the rows | Batch; the only sync call is the one `verify` |
| Fan out agents or farm rows, one per document | One batch job over pre-cut inputs |
| Submit on the router's word alone | The router never submits; follow the provider skill's pilot and get the go-ahead |
| Quote an UNVERIFIED balance as the real one | Say it is assumed, or ask Eddy for the Console figure |
| Create an API key for an org that shows `no key` | Ask Eddy; he adds the key source to accounts.toml |
