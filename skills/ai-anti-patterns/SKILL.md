---
name: ai-anti-patterns
description: Reference guide for AI writing anti-patterns and corpus-gated tic tables — load when asking what counts as an AI tell, reviewing mannered prose rules, or checking the Wikipedia/scored-tics constraints. Preloaded into writing agents via prose-rules*. NEGATIVE ROUTING: to actually scan or revise a draft so it sounds less AI-written ('de-AI this', 'make it sound human', 'remove the AI-isms', 'this reads like ChatGPT'), use de-ai-revise instead; judging whether text WAS AI-written is nobody's job here.
user-invocable: false
---

# AI Writing Anti-Patterns

**What this skill carries** — grep `references/` for any subject the names below miss:
!`d=${CLAUDE_SKILL_DIR}; command -v skill-toc >/dev/null 2>&1 && exec skill-toc "$d"; s=$HOME/.claude/skills/plugin-utils/bin/skill-toc; [ -x "$s" ] && exec "$s" "$d"; echo "(skill-toc unavailable: references and scripts are NOT listed here — install the plugin-utils plugin, or start a new session so its bin/ reaches PATH)"`

Non-mechanical generation rules that `prose-audit.py` cannot catch. Mechanical phrase, diction, and formatting checks run automatically via `${CLAUDE_PLUGIN_ROOT}/scripts/prose-audit.py` and `~/.claude/skills/ai-tic/linter/tics.yaml` (test candidate phrases with `/ai-tic <phrase>` — do not add unvetted phrase lists here).

## 1. No Mannered Prose

**Definition (Anthropic guidance — quoted, do not paraphrase):**

> Mannered prose substitutes metaphor and flourish for direct statement. Instead of "a parameter
> worth varying," the mannered writer produces "a dial worth turning." Instead of "this point still
> matters," they write "this point earns its keep." The phrases exist to display the writer, not to
> convey the idea, and readers can tell. That is why mannered prose irritates: it makes the reader
> work harder so the writer can perform. It is also imprecise. Metaphors drag in connotations the
> writer did not choose and cannot control. The fix is to say what you mean. When a literal phrase
> is available, use it.

- **Test:** Was a literal phrase available and passed over? Metaphors smuggle in unsupported claims (*"the bar routed around the holding"* implies coordinated evasion; *"lawyers filed the same claims as mootness-fee requests"* does not).
- **Rhetorical-figure density:** Avoid robotic repetition of antithesis (*"not X, but Y"*), tricolons, isocolons, and balanced two-part section closers.
- For a dedicated mannered-prose revision pass (3-column swap table + constraints), read `references/mannered-prose.md`.

## 2. No False Precision in Summaries

A figure in an abstract or introduction is **summarising**; a figure beside its table or exhibit is **reporting**. Only reporting earns full decimal places.

- `"a rate of 1.3771 percent"` → `"about one and a half percent"`
- `"covering 85.63 percent of the testable universe"` → `"covering roughly six in seven of the testable universe"`
- **Exceptions (keep exact):** values inside tables, figure captions, footnotes, or beside their exhibit; years, statutory/rule/docket/page/version numbers; money where cents matter.

## 3. Non-Mechanical Structural & Stylistic Tells

- **No throat-clearing summaries:** Don't open or close sections by restating the heading or using the `"Despite [challenge], [positive outcome]"` formula.
- **Vary counts:** Don't reflexively supply exactly three examples; use 1, 2, 4, or whatever fits.
- **No elegant variation:** Keep technical terms consistent instead of cycling synonyms to avoid repetition.
- **No puffery or unearned adjectives:** Replace *"groundbreaking"*, *"transformative"*, *"cutting-edge"*, *"stands as a testament to"*, *"rich tapestry"* with concrete evidence or comparison.
- **Sentence-by-sentence review:** A user asking for "punchy" or "professional" prose wants clarity, not AI-smell. Skimming misses puffery and mannered diction.

## 4. Do Not Strip Attested Human Prose

Corpus-checked against 14.29M sentences of pre-2017 finance and law-review scholarship — these are normal human prose, **not** AI tells:

- `To be sure,` (3× commoner in law reviews than its substitutes), `Of course,`, `Admittedly,`, `has bite` / `have more bite` (noun), `the cut`, `cuts against`.
- By contrast, the *verb* `"the reform should bite hardest"` (`ai-tic·sev3·rule-bites`) and `"the sharpest version of"` (`ai-tic·sev2·sharpest-version`, vs ordinary `"the strongest version of"`) **are** unattested tells caught by the linter.

## Tools & References

- **Deterministic audit / rewrite:** run `${CLAUDE_PLUGIN_ROOT}/scripts/prose-audit.py` (or invoke `de-ai-revise` for targeted span rewrites).
- **Coverage map & detailed guides:** `references/_index.md` lists which reference chapters have executable checks vs judgment-only guidance.
