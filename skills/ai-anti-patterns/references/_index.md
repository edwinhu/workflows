# AI Anti-Patterns Reference Index

Every named system in the **Enforced by** column is a `${CLAUDE_PLUGIN_ROOT}/scripts/prose-audit.py` system that emits span IDs. Files marked **reference only** produce no mechanical span and are judgment-based.

| File | Contents | Enforced by |
|---|---|---|
| `mannered-prose.md` | Full mannered-prose swap-table pass, constraints, rhetorical-figure density | judgment |
| `01-puffery-and-exaggeration.md` | "Stands as a testament to", superficial `-ing` analyses | `wikipedia-puffery` |
| `02-promotional-language.md` | "Rich tapestry", "nestled", promotional adjectives | `wikipedia-promotional` |
| `03-structural-patterns.md` | Section summaries echoing headings, negative parallelisms, rule of three | `wikipedia-structural` |
| `04-stylistic-quirks.md` | Elegant variation, false ranges, title-case headings | **reference only** — must clear the `/ai-tic` corpus gate before adding rules |
| `05-formatting-and-typography.md` | Excessive boldface, inline-header lists, em dashes, emojis | `emphasis`, `formatting`, `em-dash` |
| `06-communication-patterns.md` | "I hope this helps", chatbot sign-offs, knowledge-cutoff disclaimers | `wikipedia-communication` |
| `07-template-artifacts.md` | Mad-Libs phrasal templates, bracketed placeholders | `wikipedia-template-artifacts` |
| `11-meta-indicators.md` | Abrupt cutoffs, style discrepancies, false indicators to avoid | **reference only** — judgment (`user-agents/writing-reviewer.md`) |
| `12-economist-2026-corpus-study.md` | *Economist* 55,940-sentence AI-vs-human study: decayed tells, model-dependent em-dashes, corpus conflicts | **reference only** |
| `third-party-brief.md` | Brief template for third-party AI-prose review | — |
