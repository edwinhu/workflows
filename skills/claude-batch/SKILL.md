---
name: claude-batch
version: 1.0
description: "Use when the user says 'Claude batch', 'Anthropic batch', 'Message Batches API', 'submit a Claude batch', 'run this through the Claude API in bulk', 'use my Ultra API credits', 'spend the Claude credit before it expires', 'which Claude org has credit', or when batch-router picked an Anthropic account."
user-invocable: false
---

# Claude Message Batches

Paid from the prepaid API credit an Ultra plan grants one linked Console org. Every action goes through
one script; the accounts it can bill are in the batch-router accounts config
(`$BATCH_ACCOUNTS`, default `~/.config/batch-router/accounts.toml`, shape in
`../batch-router/references/accounts.example.toml`).

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

<EXTREMELY-IMPORTANT>
## IRON LAW: NO FULL `submit --run` UNTIL FOUR EXITS ARE 0 AND EDDY SAID YES

The full run waits for: `validate` exit 0 on the full file, `verify` exit 0, the 5–10 row pilot's
`results --input` exit 0, and a message from Eddy approving the cost `route_batch.py` printed. A batch
that is wrong is wrong 100,000 times, and the credit it burns expires at cycle end with no rollover:
skipping the pilot spends the month's credit on a bad dataset.
</EXTREMELY-IMPORTANT>

## The sequence

```bash
S=${CLAUDE_SKILL_DIR}/scripts/claude_batch.py
uv run $S accounts                                    # which orgs have a key; free
uv run $S validate requests.jsonl                     # schema, custom_id, limits; free
uv run $S verify requests.jsonl --account gmail       # ONE sync request at full price; prints its cost
uv run $S submit pilot.jsonl --account gmail --run    # 5-10 rows first; refuses without --run
uv run $S status <batch_id> --account gmail --wait    # run in the background, not a narrated poll
uv run $S results <batch_id> --account gmail --input pilot.jsonl --out pilot.out.jsonl
```

Input is one `{"custom_id": "...", "params": {<Messages API body>}}` per line. `results` writes the
succeeded rows and prints every errored, canceled, expired, missing or unexpected `custom_id`; it exits 1
unless all of them reconciled. Pick the model from the current
[models overview](https://platform.claude.com/docs/en/about-claude/models/overview.md) at use time,
never from memory; the price table the script uses is in [limits and prices](references/message-batches.md).

**Read `usage` at `verify` and on the pilot.** Pilot rows after the first show
`cache_read_input_tokens > 0`, and each row's uncached `input_tokens` matches the expected slice size.
Zero cache reads across the pilot means a silent invalidator before the breakpoint (a timestamp, a
per-row ID, unsorted JSON) or a prefix under the minimum: fix it before asking Eddy for the full run.

## Facts

- **Credit:** $200/month per Ultra plan to ONE linked org; covers the Claude API including Message
  Batches, not Claude Code. Expires at the end of each billing cycle, no rollover; included credit spends
  before purchased credit. Spending the soonest-expiring org first is free money; spending a purchased
  card balance while an idle credit expires is the waste this skill exists to stop.
- **No balance API:** balance and expiry show only in Console Billing > Promotional credits. Never write a
  balance into config; report it as UNVERIFIED unless Eddy or the Console gave a number today.
- **Exhausted credit** fails the request with `Your credit balance is too low to access the Anthropic API`.
  Record that text verbatim and stop; switching to another org's key without saying so bills an account
  Eddy did not pick.
- **Keys are per org, and batches are per workspace:** `status`, `results` and `cancel` must use the
  account that submitted. A UVA or NYU account with `key = "none"` exits with "no key"; never create a key.
- **Limits:** 100,000 requests or 256 MB per batch; most finish within 1h; unfinished requests expire at
  24h; results kept 29 days; only `succeeded` rows are billed. `stream`, `speed`, `fallbacks` and
  `max_tokens: 0` are rejected in batch. PDFs past the cap: `upload` under the SAME `--account` as
  `submit` and reference the `file_id` (proven in a batch 2026-11-05; another org's key gets 404) —
  [Files API](references/message-batches.md#files-api-documents-by-file_id).
- **Spend counts toward the org's monthly spend cap** (resets on the 1st), and a batch can overshoot the
  workspace spend limit slightly.
- **API version `2026-10-21`** (`claude_batch.py` sends it): `temperature`, `top_p`, `top_k` are
  removed (400 per row even at default), and so are a `document` in an assistant turn and `citations`
  on user text; `validate` refuses all three. Project code that calls the API itself with
  `anthropic-version: 2023-06-01` or an `anthropic` SDK below 2.0.0 (TS below 1.0.0) is on the old
  version: run `/claude-api api-version` on it. A batch keeps the version it was created with.

## Cost facts

Detail and sources: [cost levers](references/message-batches.md#cost-levers-checked-2026-12-03).

**Run `/claude-api cost-optimize <builder script>` before a project's second full batch, or when a
pilot's projected cost exceeds $5 or the last full run's per-row cost exceeded its pilot.** Point it at
the request builder, and hand it the last `results --out` JSONL as the usage log (its Step 1). It
proposes one diff per lever and spends nothing without approval. The levers below are the batch subset
already applied here; do not re-derive them.

- **Every token sent bills; there is no server-side page or section selection** (nothing like Gemini 4's
  `page_options`). A PDF page bills its text (~1,500–3,000 tokens) plus a page image (up to 1,568). Slice
  each document in code to the sections the question needs and send extracted text, not PDF pages, unless
  layout or scans matter. A new slicer passes only when every provision the full-document pilot rows
  found falls inside the slice. The Nevada board-power batch (2026-12-03) sent whole charters and bylaws:
  377 requests, 14.6M uncached input tokens (~39K each), $14.65 of an $18.03 `claude-sonnet-5-5` batch;
  only the 2.5K-token system prompt cached.
- **Cache the shared prefix.** Render order is tools → system → messages: put shared instructions,
  schema, tools and shared reference text first, and set `cache_control: {"type": "ephemeral", "ttl": "1h"}`
  on the last shared block (a 5-minute entry expires before most batch rows run). 1h writes cost 2x base
  input, reads 0.1x (0.05x on `claude-sonnet-5-5` and `claude-opus-5-5`), stacked on the batch 50%; break-even
  is 3 requests sharing the prefix. Below 512 tokens on the 5.5/5 models (1024 on Sonnet 5 and Opus 4.8,
  4096 on Haiku 4.5) nothing caches and nothing errors. In a batch, hits are best-effort. Per-document text
  never caches, so caching is no substitute for slicing.
- **Images** cost by pixel area (~1 token per 28×28 patch, up to ~4,784 per image at a 2576 px long edge):
  downscale to what the task needs and send only the relevant scanned pages.
- **Model and effort:** batch `claude-haiku-5-5` is $0.05/$0.25 per MTok against `claude-sonnet-5-5`
  $1/$5; use the cheapest model the pilot shows holds quality. Set `output_config.effort` explicitly
  (default `medium` on Opus 5.5 and Haiku 5.5, `high` on Sonnet 5.5); thinking bills as output.
- **Count before you pay:** `POST /v1/messages/count_tokens` is free; run it on the pilot rows to
  check each slice's size before `verify`. It ignores `cache_control`, so it reads the uncached total.
- **Re-run failures, not the batch:** submit at `low` effort, then re-submit only the custom_ids
  `results --input` lists (or a validator rejects) at a higher effort.
- **The Files API saves upload bytes** against the 256 MB cap, not tokens.
- **`claude_batch.py`'s printed cost prices cache reads and writes at the full input rate**, so with a
  cached prefix it is an upper bound once reads outnumber writes (reads really cost 0.1x or less).

## Red flags — STOP

| About to | Do instead |
|---|---|
| `submit --run` without a verify and a 5–10 row pilot on the same model and params | Run them; a paid full batch needs Eddy's go-ahead |
| Create an API key for the UVA or NYU org | Ask Eddy; record the key source in accounts.toml once he has made one |
| Build requests that carry whole documents | Slice to the needed sections first and check recall on the pilot |
| Loop `messages.create` over many rows | Build JSONL and submit a batch: 50% off and no rate-limit fight |
| Accept `processing_status: ended` as success | `results --input`; done only on exit 0, else resubmit the custom_ids it lists |
| Poll status from the model turn by turn | `status --wait` in a background Bash, notified on exit |
