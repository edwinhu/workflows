# Message Batches: limits, prices, result types

Checked 2026-11-04. Sources:
[batch processing](https://platform.claude.com/docs/en/build-with-claude/batch-processing.md),
[API credits for subscribers](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers.md),
[pricing](https://platform.claude.com/docs/en/about-claude/pricing.md),
[models overview](https://platform.claude.com/docs/en/about-claude/models/overview.md).
Re-fetch before a large run; the script's price table (`../../batch-router/scripts/batchlib.py`) is a
snapshot.

## Batch prices (50% of standard), USD per MTok

| Model id | Input | Output |
|---|---|---|
| `claude-haiku-5-5` (prompt ≤100k tokens) | $0.05 | $0.25 |
| `claude-haiku-5-5` (prompt >100k tokens) | $0.25 | $1.25 |
| `claude-sonnet-5-5` | $1 | $5 |
| `claude-opus-5-5` | $2 | $10 |
| `claude-fable-5-1` | $5 | $25 |

Web search: $10 per 1,000 searches plus the search-result tokens as input. All server tools work in
batch; the batch worker throttles `web_search` per org, so a large search batch runs slower, not failed.

## Limits

| Limit | Value |
|---|---|
| Requests per batch | 100,000 |
| Bytes per batch | 256 MB |
| `custom_id` | `^[a-zA-Z0-9_-]{1,64}$`, unique within the batch |
| Typical completion | under 1 hour |
| Expiry | requests not processed within 24 hours become `expired` |
| Result retention | 29 days from creation |
| Rejected params | `stream: true`, `speed`, `fallbacks`, `max_tokens: 0` |

Params are validated asynchronously: a malformed `params` object comes back as an `errored` row when the
batch ends, not as an error at create time. That is why `verify` sends the first row synchronously.

## Result types

| `result.type` | Billed | Action |
|---|---|---|
| `succeeded` | yes | `result.message` is a normal Messages response |
| `errored` | no | `invalid_request` needs a fixed row; a server error can be resubmitted as is |
| `canceled` | no | the batch was cancelled before this row ran |
| `expired` | no | the 24h window closed; resubmit the row |

Results come back in any order: match on `custom_id`, never position.

## Status

`processing_status`: `in_progress` → `ended`; after `cancel`, `canceling` → `ended` with partial results.
`request_counts` holds `processing`, `succeeded`, `errored`, `canceled`, `expired`.

## Credits

- Ultra plan: $200 per month to one linked Console org; linked orgs get at least the Start usage tier.
- Expires at the end of each billing cycle, no rollover. Included credit spends before purchased credit.
- Exhausted with no other credit: `Your credit balance is too low to access the Anthropic API`.
- Balance and expiry appear only at Console Billing > Promotional credits
  (`platform.claude.com/settings/billing`); there is no balance endpoint for a normal API key.
- Spend counts toward the org's monthly spend cap, which resets on the 1st.

## Files API: documents by `file_id`

Inline base64 counts against the 256 MB batch cap; a `file_id` reference does not carry the bytes.
Source: [Files API](https://platform.claude.com/docs/en/build-with-claude/files) (checked 2026-11-05).

```bash
uv run $S upload a.pdf b.pdf --account uva [--expires 86400]   # one JSON line per path with file_id
uv run $S delete-file file_... --account uva
```

Row content block: `{"type": "document", "source": {"type": "file", "file_id": "file_..."}}` (PDF,
text/plain), or an `image` block with the same `source`.

**Proven 2026-11-05** (`msgbatch_01UhRBRVc6iAv55AcbeLXVa4`, org `uva`, `claude-haiku-5-5`): a
10.5 KB PDF uploaded with `upload --expires 86400`, referenced by `file_id` in 2 batch rows; both
`succeeded`, `results --input` exit 0, row 1 answered the PDF's code word (`HERON-42`), each row billed
~1,650 input tokens, total $0.000172, ended 2 min 42 s after submit. No beta header was needed.

**Account scoping, proven the same day:** `GET /v1/files/<id>` under the uploading `uva` key returned
the file; under the `gmail` key it returned `404 not_found_error`. Files are workspace-scoped, so an id
uploaded under one `--account` does not resolve in a batch submitted under another: upload with the
account that submits, and do not move a pilot to a different org without re-uploading.

**Gotcha seen in that pilot:** `claude-haiku-5-5` spent all 20 `max_tokens` of row 2 on thinking
(`thinking_tokens: 20`) and returned no text. Budget headroom above the expected answer length.

From the docs, not tested here: 500 MB per file and 1 TB per org; upload, list and delete are free,
the content bills as input tokens each time a row references it; files persist until deleted, or until
`expires_in_seconds` (3600–7,776,000) set at upload. Delete files after the batch's results are in.

## Cost levers (checked 2026-12-03)

Sources: [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching.md),
[PDF support](https://platform.claude.com/docs/en/build-with-claude/pdf-support.md),
[vision](https://platform.claude.com/docs/en/build-with-claude/vision.md),
[batch processing](https://platform.claude.com/docs/en/build-with-claude/batch-processing.md).

### Slice before you build requests

Anthropic has no server-side page or section selection (nothing like Gemini 4's `page_options`), so
every token in a request bills. A PDF page bills its extracted text (about 1,500–3,000 tokens) plus a
page image (up to 1,568 tokens). Cut each document in code to the sections the question needs —
heading windows or keyword windows — and send the extracted text rather than PDF pages unless layout or
scans matter.

Validate a new slicer by recall against a full-document pilot: run the pilot rows on whole documents,
then check that every provision those rows found falls inside the slice for the same document. A miss
means the windows are too narrow; widen them before the full run.

Incident: the Nevada board-power batch of 2026-12-03 sent whole charters and bylaws — 377 requests,
14.6M uncached input tokens (about 39K per request), $14.65 of an $18.03 batch on `claude-sonnet-5-5`.
Only the 2.5K-token system prompt was cached. (Source: that project's
`data/interim/board_power/results_rest.jsonl` usage fields and `spend_ledger.json`.)

### Cache the shared prefix

- Render order is `tools` → `system` → `messages`. Put shared instructions, the output schema, tools and
  any shared reference text first; set `cache_control: {"type": "ephemeral", "ttl": "1h"}` on the LAST
  shared block. Everything before the breakpoint is the cached prefix.
- Prices, as multiples of the model's base input rate: 1h write 2x, 5m write 1.25x; read 0.1x, and 0.05x
  on `claude-sonnet-5-5` and `claude-opus-5-5`. The multipliers stack with the batch 50% discount.
- Break-even for the 1h TTL is 3 requests sharing the prefix (2 + 0.1 + 0.1 < 3 base units).
- Minimum cacheable prefix: 512 tokens on the current 5.5 and 5 models; 1024 on Sonnet 5 and Opus 4.8;
  4096 on Haiku 4.5. A shorter prefix caches nothing, silently: `cache_creation_input_tokens` is 0 and
  there is no error.
- In a batch, cache hits are best-effort: rows running concurrently cannot read an entry still being
  written, so expect some rows to write rather than read.
- Per-document text is unique and never caches. Caching does not substitute for slicing.

### Check usage at verify and on the pilot

- `verify`'s response and every pilot row carry `usage`. Rows after the first should show
  `cache_read_input_tokens > 0`; each row's uncached `input_tokens` should match the expected slice size.
- Zero cache reads across the whole pilot means one of: a silent invalidator before the breakpoint (a
  timestamp, a per-row ID, JSON serialised without sorted keys), or a prefix under the minimum.
- An `input_tokens` far above the slice size means the slicer did not run on that row, or the
  document was attached whole.

### Images

Cost scales with pixel area: about one token per 28×28 pixel patch, up to about 4,784 tokens per image
at a 2576 px long edge on current models. Downscale to the resolution the task needs and send only the
relevant scanned pages.

### Model and effort

- Batch `claude-haiku-5-5` is $0.05 / $0.25 per MTok against `claude-sonnet-5-5` at $1 / $5. Use the
  cheapest model the pilot shows holds quality.
- Set `output_config.effort` explicitly: the default is `medium` on Opus 5.5 and Haiku 5.5 and `high` on
  Sonnet 5.5. Thinking tokens bill as output.
- Check for a newer model in the same tier at lower effort before stepping down a tier; compare cost per
  completed row including re-runs, not the per-token price
  ([optimizing for cost and intelligence](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence.md)).

### Count tokens on the pilot (free)

`count_tokens` is free and rate-limited separately from message creation
([token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting.md)). It
returns an estimate and does not apply caching, so it measures the slice, not the bill. Use it to
confirm each pilot row's slice size before `verify` spends anything.

### Output tokens

Specify the answer shape (tool `strict: true` or `output_config.format`) instead of lowering
`max_tokens`; a hit cap is a truncated, billed, useless row. Leave headroom for thinking (see the
Haiku `max_tokens: 20` gotcha above).

### What does not save tokens

The Files API (`file_id` references) saves upload bytes against the 256 MB batch cap; the referenced
content still bills as input tokens on every row.

### The script's cost figure

`claude_batch.py`'s `price()` adds `cache_creation_input_tokens` and `cache_read_input_tokens` to
`input_tokens` and prices the sum at the full input rate. With caching on, its cost figures are an upper
bound whenever reads dominate: reads really cost 0.1x (or 0.05x) base. The one exception is a row that
only writes a 1h entry, which really costs 2x base and is undercounted.
