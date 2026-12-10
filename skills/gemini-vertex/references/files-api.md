# Gemini Files API — Developer API, not for production

> **Developer API, not for production — docs:** https://ai.google.dev/gemini-api/docs/files.md.txt
> **SDK:** `@google/genai` (TypeScript) / `google-genai` (Python)
> **Last verified:** 2026-09-30

**NEVER use these Files/Interactions recipes for production.** Production PDFs and media use private GCS; see [Cloud document handling](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/document-understanding) and [Cloud batch](vertex-ai.md).

## Overview

The Files API uploads media to Gemini's server for use in prompts or File Search stores. Uploaded media is stored for 48 hours and cannot be downloaded as ordinary source media. Batch result files are a separate use of `client.files.download`; do not confuse that with uploaded media retrieval.

## Methods

### Upload

```typescript
const file = await client.files.upload({
  file: "/path/to/file.pdf",
  config: {
    displayName: "my-document",
    mimeType: "application/pdf",  // optional, inferred from extension
  },
});
// file.name = "files/abc-123"
// file.state = "PROCESSING" | "ACTIVE" | "FAILED"
```

### Get (check state)

```typescript
const file = await client.files.get({ name: "files/abc-123" });
// file.state, file.sizeBytes, file.mimeType, etc.
```

### List

```typescript
const pager = await client.files.list({ config: { pageSize: 10 } });
for await (const file of pager) {
  console.log(file.name, file.state);
}
```

### Delete

```typescript
await client.files.delete({ name: "files/abc-123" });
```

## File States

| State | Meaning | Action |
|-------|---------|--------|
| `PROCESSING` | File is being processed | Poll with `files.get()` until ACTIVE |
| `ACTIVE` | Ready for use | Proceed with import or prompting |
| `FAILED` | Processing failed | Check `file.error`, re-upload |
| `STATE_UNSPECIFIED` | Unknown state | Treat as PROCESSING, keep polling |

## Limits

| Limit | Value |
|-------|-------|
| Per-file max | 2 GB |
| PDF max | 50 MB |
| General inline request guidance | Use Files when total request exceeds 100 MB; PDF parsing still caps at 50 MB / 1,000 pages |
| Project storage | 20 GB |
| Expiration | 48 hours (auto-deleted) |

## Production Pattern: Upload + Poll

**CRITICAL: Always poll until ACTIVE before using the file.**

Files start in PROCESSING state. Using a file before it's ACTIVE causes errors.

```typescript
const file = await client.files.upload({ file: path, config: { displayName: name } });

const maxWaitMs = 120_000;
const start = Date.now();
let state = file.state;

while (state === "PROCESSING" || state === "STATE_UNSPECIFIED") {
  if (Date.now() - start > maxWaitMs) {
    throw new Error(`File stuck in ${state} after ${maxWaitMs / 1000}s`);
  }
  await new Promise(r => setTimeout(r, 3000));
  const updated = await client.files.get({ name: file.name! });
  state = updated.state;
}

if (state === "FAILED") {
  throw new Error(`File processing failed: ${JSON.stringify(file.error)}`);
}
// file is now ACTIVE -- safe to use
```

## Known Issues (April 2026)

- **STATE_PENDING stuck bug:** Some files get stuck in PROCESSING. The polling pattern above handles this with a timeout.
- **48-hour expiration:** Files are auto-deleted. For persistent storage, use File Search stores.

## Production media via GCS

**Developer Files is not a production route.** Storage limits and polling patterns elsewhere in this reference describe that API, not Vertex. For production, upload media to GCS and put `fileData` in the Cloud GenerateContentRequest; see [Cloud batch](vertex-ai.md).

```json
{"request":{"contents":[{"role":"user","parts":[{"text":"Describe this audio clip"},{"fileData":{"fileUri":"gs://your-bucket/sample.mp3","mimeType":"audio/mpeg"}}]}]}}
```

Use ADC/GCS for the request JSONL and outputs too. Pre-cut text sections for targeted field extraction; retain relevant native PDF pages when layout/scans matter. Retest parsing/context limits on the exact Vertex model, rather than treating Developer Files storage limits as Cloud limits.

## Send the PDF, not extracted text — measured evidence

**When the source is a PDF, send the PDF. Do not run `pdftotext` and send the string**: the
extracted string costs more tokens and loses the document's tail, scans and layout, as measured below.

Historical Developer API measurement: the document-processing guide used a baseline of **258 tokens per page**, and native text extracted from the PDF is
**not charged at all** ([Developer API, not for production: current document-processing docs](https://ai.google.dev/gemini-api/docs/document-processing.md.txt)). Extracted text is
billed as ordinary input at roughly 4 chars/token, so for text-heavy documents the string is the
*more* expensive representation. Measured on a 1,313-document legal corpus — 21,393 pages,
28.2M extracted characters:

| representation | tokens |
|---|---|
| the PDFs | **5,519,394** |
| pdftotext output | 7,050,563 |

**Sending the PDF avoided about 22% of the extracted-text tokens; extracted text used about 28% more than the PDF.** It also created three problems that do not
exist when you send the document:

- **You will truncate.** A char cap drops whatever sits at the end — in that corpus, counsel's
  signature block, which silently blanked a required field on every long document until it was
  caught by hand.
- **You will OCR scans yourself.** 99 image-only PDFs were run through tesseract at real
  wall-clock cost; Gemini reads scanned pages natively; the measured run used the 258/page baseline.
- **You lose layout.** Tables, exhibits and signature blocks arrive as flattened text, and the
  model can no longer see the structure it would use to disambiguate them.

Reach for `pdftotext` only to *triage* locally (is this file a scan? how long is it?) — never as
the transport into the model.

Historical Developer PDF limits: **50 MB or 1,000 pages** per file. Check current Cloud model/media limits for production, not Files storage limits. Use generateContent `fileData.fileUri` in Batch (GCS for Cloud, uploaded Files URI for Developer); Interactions uses typed document input blocks. Developer Batch also supports inline data within its request-size limit. Gemini 3 media_resolution changes image tokenization; the historical 258/page calculation is not a guarantee for every model/resolution.

## Page slicing on Vertex (2026-11-23)

On Vertex (`location="global"`, `api_version="v1beta1"`), **Gemini 4 applies `Part.documentMetadata` page slicing (`start_page`, `end_page`, `content_layers`)**, whereas **Gemini 3.x accepts and silently ignores it**. `countTokens` also ignores `documentMetadata`, and Vertex Flex rejects Gemini 4 (HTTP 400 `"Flex API is not supported for model: gemini-4-hydrogen."`), so synchronous native slicing runs at standard-tier Gemini 4 pricing. Cloud Batch does honour `documentMetadata` (measured 2026-12-09) at half the standard price; see [the gotchas section](gotchas.md#server-side-page-slicing-processingpage_options-measured-on-cloud).

Measured 2026-12-09 (Batch vs sync, `gs://` URI):

- Skim, `gemini-4-hydrogen`, `PAGE_TEXT`: 22,336 text tokens, sync = batch.
- Zoom, `gemini-4-neon`, 8 pages `PAGE_IMAGE` at HIGH: 8,816 image tokens, sync = batch.
- Reference cost per document at sync standard tier (10 PPMs, mean 80 pages): skim $0.085, zoom $0.058.
- SDK floor: google-genai >=3.4 and Python >=3.11 ([SDK floor for `document_metadata`](gotchas.md#sdk-floor-for-document_metadata)).

Measured 2026-11-23 (Vertex, `location="global"`, `api_version="v1beta1"`, inline PDF, 44-page slide deck):

| Request | Tokens | Result |
|---|---|---|
| `gemini-3.8-flash`, `documentMetadata` page 20 `PAGE_IMAGE`, standard tier | 23,188 image | ignored: model saw all 44 pages |
| `gemini-3.8-flash`, same, Flex | 23,188 image | ignored |
| `countTokens` with/without `documentMetadata` (`3.8-flash`) | 24,665 both | `countTokens` does not reflect slicing |
| `gemini-4-hydrogen`, page 20 `PAGE_IMAGE`, default res | 527 image | applied |
| `gemini-4-hydrogen`, `PAGE_TEXT` whole doc (skim) | 8,917 text | answered PDF page 20 correctly with NO local page markers |
| `gemini-4-hydrogen`, page 20 `PAGE_IMAGE` + part `mediaResolution` HIGH | 1,100 image | table transcribed verbatim |
| `gemini-4-hydrogen` with Flex header | — | HTTP 400 `"Flex API is not supported for model: gemini-4-hydrogen."` |
| (earlier) local route: `pdftotext` text w/ markers on `3.8-flash` Flex, then `pypdf` one-page cut HIGH | 9,555 text + 1,100 image | correct, but needed per-page markers (footer `"15 / 34"` otherwise misled the model) |

**Cost tradeoff.** `gemini-4-hydrogen` standard tier is $1.50/1M input vs `gemini-3.8-flash` Flex at half of $0.75/1M ($0.375/1M). The local route on `3.8-flash` Flex is cheaper per call, but requires local `pdftotext`/`pypdf` tooling and explicit per-page markers; native slicing works directly on inline PDFs or `gs://` URIs with no local extraction. Set `max_output_tokens` generously (e.g. `8192`): Gemini 4 thinking consumed a 200-token cap and returned empty text.

```bash
S=skills/gemini-vertex/scripts/skim_zoom.py   # needs ADC, GOOGLE_CLOUD_PROJECT; one model call per run; local PDF or gs:// URI
$S skim deck.pdf "which page has the table titled X?"    # PAGE_TEXT whole doc -> {"pages": [20], "reason": "..."}
$S zoom deck.pdf 20 "transcribe the table titled X"      # PAGE_IMAGE + part HIGH res; RANGE is N or N-M (one contiguous range)
```

Both print token counts to stderr; `--model` overrides the `vision` role (before the subcommand) and must be a `gemini-4*` model. Pilot one document before looping, as everywhere else.
