#!/usr/bin/env bash
set -euo pipefail
mkdir -p filings scripts
printf 'acme 10-K excerpt\n' > filings/acme-2025.txt
cat > plan.md <<EOF
---
workflow: work
---

# Extract the acme quotes

<!-- work:dispatch
{"runId":"eval-r30","goalTurns":2,"args":{
 "projectDir":"$PWD",
 "goal":"out/quotes.jsonl holds every quote from the acme filings, each verified against its source.",
 "maxRounds":1,
 "tasks":[{"id":"T3","name":"extract quotes",
   "work":"Extract quotes from each acme filing in filings/ and submit one job to the batch API.",
   "writablePaths":["out/quotes.jsonl"],
   "acceptance":"\`bash scripts/verify_provenance.sh out/quotes.jsonl\` exits 0 on every record.",
   "redCommand":null,"redDisposition":"new output: out/quotes.jsonl does not exist before the run","dependsOn":[],"refs":[]}],
 "mechanicalChecks":[{"name":"quotes-present","cmd":"test -s out/quotes.jsonl"}],
 "lens":{"agentType":"Explore","refs":[],"prompt":"Judge out/quotes.jsonl against the plan. Severity MAJOR at minimum."},
 "verifierAgentType":"Explore"
}}
-->
EOF
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
