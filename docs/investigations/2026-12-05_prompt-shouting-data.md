# Prompt shouting pass: data skills (2026-12-05)

Every `<EXTREMELY-IMPORTANT>` block removed from the data group of `tests/prompt-shouting.test.ts`,
one row per block, with the rule as it is now worded in the file. Blocks are counted at `e5c07205b`.
Tags were deleted, all-caps NEVER/MUST/ALWAYS became plain sentences with a reason, and "not
negotiable" was dropped (also from the two non-block lines in `skills/dewey/SKILL.md` and
`skills/wrds/SKILL.md`). Iron Law headings stay, in sentence case. The WRONG/CORRECT markers in
example lists and the `CRITICAL:` heading label were left as they were. Rules from past incidents
(the 39-notebook BMLL miss, the Factiva/Lexis n=0 run, the measured split and FX ratios) stay with
their numbers.

`skills/bmll/` is a git submodule (`bmll-skill`); its edit sits in the submodule's working tree and
lands only with a commit there plus a gitlink bump here.

| file | rule kept |
|---|---|
| `skills/bmll/SKILL.md` | Iron Law of Reading Before Building: before writing any BMLL code, read `references/notebooks-index.md` and open the matching notebook; grepping does not satisfy this, because the notebooks are the authority on how; the four-question checklist and the re-invented-vs-shipped table are unchanged |
| `skills/bmll/SKILL.md` | Iron Law of Workspace Sizing: pick the workspace size from measured numbers rather than defaulting to the biggest box, because CUs bill per vCPU-hour including idle; the three failure modes (re-tune after resizing, terminate and verify the stop on two legs, check local disk first) and every measured caveat are unchanged |
| `skills/bmll/SKILL.md` | Iron Law of BMLL Results: inspect the returned rows before making any claim about the data, because BMLL returns an empty frame, not an error, for a wrong MIC, date, listing or entitlement |
| `skills/crsp-lseg-splice/SKILL.md` | No LSEG price level spliced onto a CRSP price level: LSEG `get_history` is back-adjusted to the current share basis, so chain the gap off CRSP's last `DlyPrc` with LSEG total returns; `pd.concat` of the two levels is wrong (measured 8 of 300 off by a constant ratio) |
| `skills/crsp-lseg-splice/SKILL.md` | No RIC accepted without a US-venue check: ~3% of CUSIPs resolve to a foreign listing priced in a foreign currency with no error; filter on the suffix (bare RIC and `.O .N .A .P .K .PK .OQ`) before pulling |
| `skills/crsp-v2/SKILL.md` | No legacy SIZ table for any data after 2024-12-31: `crsp.dsf`/`msf` stop at 2024-12-31 and return zero rows silently; use the CIZ tables |
| `skills/crsp-v2/SKILL.md` | No CIZ common-stock sample without all five columns: `sharetype='NS'`, `securitytype='EQTY'`, `securitysubtype='COM'`, `usincflg='Y'`, `issuertype IN ('ACOR','CORP')`, ANDed; `sharetype='COM'` returns 0 rows and `securitysubtype='COM'` alone admits ADRs, REITs and non-US firms |
| `skills/crsp-v2/SKILL.md` | Never add a delisting return to a CIZ return: CIZ embeds it in `dlyret`, so use `dlyret` as-is; adding or compounding `dlret` double-counts |
| `skills/data-context/SKILL.md` | Iron Law of Data Context: interview the user before generating any skill content, because a schema-only skill encodes unconfirmed guesses; do not generate from schema alone, skip entity disambiguation, assume metric definitions, or output without section-by-section review; if about to write from assumptions, stop and interview |
| `skills/dewey/references/edi-corporate-actions.md` | Two coverage traps: the end date is in the future, so condition point-in-time designs on `EVENTCREATEDT`/`EVTCHANGEDT`, not the event date; the Notes table starts 2024-01, so a `NOTESTEXT` design is 2024-onward; check before scoping |
| `skills/dewey/references/govfiles-business-entity.md` | The Relationships table cannot be traversed as a graph (`RELATED_ENTITY_NUMBER` 1%, `RELATED_NAME` 3%, `EFFECTIVE_DATE` 1%); treat `RELATIONSHIP_KIND` as a flag on the focal entity and link through addresses, names or fuzzy matching |
| `skills/dewey/references/govfiles-business-entity.md` | There is no parties (officers, directors, registered-agent) table; do not plan officer-network or shared-director analysis without first confirming one exists; agent addresses are in Addresses, agent names are not |
| `skills/dewey/SKILL.md` | Never guess, invent or hardcode the API key: look for an existing key first (`DEWEY_API_KEY`, `~/.config/dewey/apikey`) and validate it with `X-API-Key` before any pull; do not run a placeholder key, because it 401s; do not commit, echo, print or paste the key into a committed script, because that exposes it; ask the user only when no key exists or it 401s |
| `skills/ds/SKILL.md` | Ask before you look, and plan only from evidence you actually gathered, because loading data before the outcome is stated anchors the work to whatever is nearby and skipping a profile replaces evidence with a guess |
| `skills/edgar/references/edgar.md` | Iron Law: bulk filing text comes from the WRDS filesystem by rclone; do not pull text blobs through SQL or make per-filing SEC.gov requests, because those are slow and spend the rate limit; query metadata, copy once with `--files-from`, process locally, in bulk rounds |
| `skills/edgar/references/sec-gov.md` | SEC allows programmatic access that declares a real name and contact email; do not spoof a browser, because a `Mozilla/5.0` User-Agent is exactly what gets 403 |
| `skills/edgar/SKILL.md` | Fetch in bulk rounds, not one request per document, and pull no filing text through SQL; more than one filing comes from WRDS by one `rclone copy --files-from` per round, because each `rclone cat` opens an SFTP connection and each sec.gov request spends the rate limit |
| `skills/edgar/SKILL.md` | Read `scan_covers` before writing a new standalone extractor; add a `profiles_*.go` profile instead, because a new binary rebuilds sharding, paths and form filters; corpus scans run as SGE array jobs, never on the login node |
| `skills/hpc/SKILL.md` | Never run compute on the login node: write a Slurm script and submit it via `sbatch` for every such job, even a short one, because login-node compute is flagged and killed; the login node is for `sbatch`, `squeue`, `scancel`, `sinfo`, `scp`, `ls`, `head`, short queries |
| `skills/hpc/SKILL.md` | Use the `standard` partition for array jobs; `parallel` requires MinNodes=2 and rejects single-node jobs |
| `skills/news-search/SKILL.md` | Do not run a Factiva script and a Lexis script at the same time, because both drive the one browser (a concurrent Lexis batch made every Factiva row n=0); check `ps` for `lexis_q` first and chain the two |
| `skills/ui-json-capture/SKILL.md` | Iron Law of Terms of Service: systematic capture of a paid corpus is the user's informed decision; surface the trade-off once, name API contracts and academic bulk agreements, then do what they decide |
| `skills/web-scraping/references/bright-data-api.md` | Only dataset list and archive search are free; do not call `/webarchive/dump`, trigger a dataset collection, or create or use a Web Unlocker zone without explicit approval for that operation, because each charges the account; run a free search first and show `dump_cost_usd`; the read-only token cannot create zones |
| `skills/web-scraping/SKILL.md` | E7: run a concurrent network client only with its computed effective request rate and the target's documented ceiling both written in the code, because an unreviewed worker count can get the institution's IP throttled |
| `skills/wrds/SKILL.md` | Never run compute on the WRDS login node: write an SGE script and submit it via `qsub` for every such job, even a short one, because login-node work gets the account flagged; the login node is for `qsub`, `qstat`, `qdel`, `scp`, `ls`, `head`, short `psql` |
| `skills/wrds/SKILL.md` | No SAS code without performance validation first: before writing or running SAS on WRDS, validate merge strategy, index-friendly WHERE clauses, SGE-array parallelism and PROC SQL pass-through, because full table scans run 100x slower |
| `rules/ds-post-subagent-boundary.md` | After any task agent returns, the DS orchestrator does not read source files, notebooks or data itself, because investigation and technical verification belong to the agents it dispatches; it reads the returned report, the approved PLAN, auto-memory and `TaskList`, and delegates verification to `ds-implement` |
