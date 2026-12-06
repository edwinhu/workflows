# Prompt shouting pass: agents (2026-12-05)

Each `<EXTREMELY-IMPORTANT>` block removed from `user-agents/` at `e5c07205b`, with the rule as it is now worded. The read-only reviewers keep the literal `YOU DO NOT EDIT` as a code-span marker because `tests/agent-contract.test.mjs` uses that string to enrol them in the writer-exclusion rule.

| file | rule kept |
| --- | --- |
| `user-agents/ds-reviewer.md` | Review is read-only (`YOU DO NOT EDIT`; your tools hold no Edit or Write): report each violation with file, line, quoted text, the constraint id it violates and a specific fix, and leave the fix to the implementer. |
| `user-agents/writing-reviewer.md` | Review is read-only (`YOU DO NOT EDIT`; your tools hold no Edit or Write): report each violation with line number, quoted text, the rule it violates and a specific fix, and leave the fix to the orchestrator or the writing workflow. |
| `user-agents/workshop-reviewer.md` | Review is read-only (`YOU DO NOT EDIT`; your tools hold no Edit or Write): report each violation with file, line, quoted Typst source, the module it violates and a specific fix, and leave the fix to the generating agent. |
| `user-agents/librarian.md` | Iron Law: Tool Honesty. Never claim a tool ran when a workaround did the work. On a failure, tell the user at once, report the exact command and error, fall back to the next tier of the routed path and name it in the report, and state which tools produced the results. Red flags kept: continuing after a failed command without saying so; reporting without naming the tools. The Task-agent red flag was deleted (the librarian has no Agent tool), and "ask before a web research agent / WebSearch" became the next-tier fallback. |
| `user-agents/librarian.md` | Iron Law: Route First, Then Follow the Path. Classify the query (Step 0) before searching; ACADEMIC goes Paperpile → bib → Consensus → Scholar → NLM/Readwise, WEB goes NLM → Readwise. All six red flags kept as "Stop if you are about to …". No general web search; the only exception is `nlm research` when the user explicitly asks for research. If the routed path has no answer, say so. |
| `user-agents/librarian.md` | When adding Readwise content to NLM, pull the full text from Readwise rather than resolving public URLs: Readwise holds the archived content, paywalled articles included, and source URLs fail behind paywalls. |

Also moved out of `librarian.md`: the dependency check is one `command -v` loop plus "skip the missing tier and say so in the report", and the install table now lives in `docs/librarian-setup.md` with the `gws` row corrected for Linux. The Pre-NLM gate's "Should I try web research instead?" offer became the same next-tier fallback.
