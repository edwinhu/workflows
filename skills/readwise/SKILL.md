---
name: readwise
description: 'ALWAYS use for ANY query or operation against the user''s own Readwise / Reader library — "search Readwise", "find highlights", "what did I highlight about X", "get quotes from my reading", "search my annotations", "find that thing I saved about Y", "pull the full text of that article", "what do my notes say on this", "ask readwise", "summarize my reading on X", "add to reader", "save this article", "what''s in my reading inbox", "archive/tag/delete from Reader", "prune reader", "clean up readwise", "add tagged documents to notebook". Use even when the user never says "Readwise" but is asking about something they read or saved. NOT for web or academic search — this covers only their curated library.'
version: 1.0.0
context: fork
agent: librarian
background: false
user-invocable: false
---

# Readwise

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

## Iron Law: Main chat never calls the Readwise CLI

Every Readwise operation goes through the librarian sub-agent, because the librarian keeps raw library
output out of the main conversation.

Main chat does not:
- Run `readwise` CLI commands directly
- Run `readwise-custom` CLI commands directly
- "Just quickly check" highlights

If you're about to do anything Readwise in main chat, stop and spawn a librarian sub-agent instead.

### Permission Model

| Context | Readwise CLI | readwise-custom CLI |
|---------|-------------|-------------------|
| Main chat | **FORBIDDEN** | **FORBIDDEN** |
| Librarian sub-agent | ALLOWED | ALLOWED |

### Red Flag Detection

```
STOP if you catch yourself thinking:
- "Let me quickly search Readwise..."
- "I'll just run readwise reader-search-documents..."
- "I'll just run readwise-custom search..."

These thoughts in MAIN CHAT = VIOLATION. Delegate instead.
```

### Correct Pattern

```
User: "Search my Readwise for proxy advisor articles"

MAIN CHAT RESPONSE:
Task(subagent_type="librarian", prompt="Search Readwise for proxy advisor articles and summarize findings", run_in_background=false)
# Blocking: the answer to the user IS the agent's result, so dispatch synchronously.

NEVER IN MAIN CHAT:
readwise readwise-search-highlights --vector-search-term "proxy advisors"
readwise-custom search "proxy advisors"
```

---

## Two CLIs

| CLI | Binary | Use for |
|-----|--------|---------|
| **Official** (`@readwise/cli`) | `readwise` | Search, list, get, save, move, tags, highlights CRUD, export, daily review |
| **Custom** (`~/projects/readwise-cli/`) | `readwise-custom` | Chat/RAG, ghostreader, file upload (PDF/EPUB), prune, keyword highlight search |

---

## Tag-Based Workflow

**When the user mentions items added by tag, do not use semantic search, because it returns similar
documents rather than the tagged set.**

### Trigger Phrases
- "we added items tagged X"
- "I thought we added X to NLM"
- "items tagged [tag]"
- "documents with tag [tag]"

### Required Workflow

```
User mentions tagged items or NLM content
              │
              ▼
    ┌──────────────────────────────────┐
    │ 1. Check NLM first              │ ← required
    │    nlm list                     │
    │    nlm chat <id>                │
    └──────────────────────────────────┘
              │
       Not in NLM?
              ▼
    ┌──────────────────────────────────┐
    │ 2. USE readwise for tagged items │
    │    readwise reader-list-documents│
    │    --tag "X"                     │
    │    not search                    │
    └──────────────────────────────────┘
```

---

## Quick Reference

### Official CLI (`readwise`)

| Need | Command |
|------|---------|
| Semantic search highlights | `readwise readwise-search-highlights --vector-search-term "query"` |
| Search documents (hybrid) | `readwise reader-search-documents --query "query"` |
| Documents by tag | `readwise reader-list-documents --tag "X"` |
| Full document (markdown) | `readwise reader-get-document-details --document-id <id>` |
| List all tags | `readwise reader-list-tags` |
| Save URL | `readwise reader-create-document --url <url>` |
| Move documents | `readwise reader-move-documents --document-ids <id> --location archive` |
| Bulk edit metadata | `readwise reader-bulk-edit-document-metadata --documents '[...]'` |
| Export library | `readwise reader-export-documents` |
| Daily review | `readwise readwise-get-daily-review` |

Add `--json` to any command for machine-readable output.

### Custom CLI (`readwise-custom`)

| Need | Command |
|------|---------|
| RAG chat over highlights | `readwise-custom chat "question"` |
| Keyword search highlights | `readwise-custom highlights --search "term"` |
| Prune stale docs | `readwise-custom prune` |
| Upload PDF/EPUB | `readwise-custom upload <file>` |
| Ghostreader | `readwise-custom ghostread summarize <id>` |
| Full document (HTML) | `readwise-custom get <id> --html` |

**Detailed references (in `references/`):**

| File | Purpose |
|------|---------|
| `references/search.md` | Vector + fulltext highlight search and document filtering |
| `references/docs.md` | Document CRUD (list, get, save, move, bulk edit, tags, export, upload) |
| `references/chat.md` | GPT-5.1 RAG chat over highlights (fallback — prefer search + Claude synthesis) |
| `references/prune.md` | Two-pass stale document cleanup (Iron Law: dry run first) |

---

## Batch Add to NLM (by tag)

```bash
uv run python3 "${CLAUDE_SKILL_DIR}"/scripts/readwise_to_nlm.py \
  --tag "proxy advisors" --tag "disclosure" \
  --notebook <notebook-id>
```

Add `--dry-run` to preview. Add `--verbose` for detailed output.

## Anti-Pattern: Never Fetch from Source URL

**WRONG:** Search Readwise, find document, fetch from original URL (fails for paywalled content).

**RIGHT:** Search Readwise, get full text FROM READWISE using `readwise reader-get-document-details --document-id <id>`.

If a document is in Readwise, the full text is already there. Never go back to the source URL.

## Additional Resources

### Reference Files

- **`references/reader-api.md`** - Reader API reference (endpoints, pagination, `updatedAfter` semantics, document fields) for cases the CLI doesn't cover

### Scripts

- **`scripts/readwise_to_nlm.py`** - Export Readwise documents into a NotebookLM notebook
- **`scripts/readwise_prune.py`** - Direct-API pruning implementation. The sanctioned path is `readwise-custom prune` (see `references/prune.md`), which exposes the same flags; keep this only for API-level work the CLI doesn't expose.
