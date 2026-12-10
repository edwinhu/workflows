# Judge model comparison: early-stop and hold judges

Date: 2026-12-10. Tool: `scripts/judge-replay.ts`. Every number below comes from the replay's JSON output or from a summary computed over it and over the Jev call log records whose caller is `judge-replay`. No case text appears here.

## What was measured and how

Two Stop-hook judges were replayed against two models.

- Judges: the early-stop judge (`hooks/early-stop.ts`) and the hold's goal judge (`hooks/work-hold.ts`). Each case was rebuilt with the production state builder and asked the production question.
- Models: `typesafe/jev-1.13` through OpenRouter's Decisions API, and `gpt-6-luna` through the OpenAI Decisions call the hold's fallback uses.
- Cache and fallback were off for every call, so each answer came from the model named. All 316 calls in the full run are logged with `cache: off` and status 200.
- Runs: each case was asked twice per model. A case's score is the mean of its two runs.
- Production bar: 0.8 for `typesafe/jev-1.13`. For `gpt-6-luna` it is 0.95, the floor `decisionThreshold` applies to an OpenAI answer.
- A pilot of 5 cases per judge, one run, was checked before the full run. Every pilot case got a probability from both models.

Cases:

- Early stop: 62 hand-labelled stops, 19 EARLY (positive) and 43 LEGIT.
- Hold: 17 cases from eleven work runs, 11 MET (positive) and 6 UNMET. The plan expected 18 (7 UNMET). One run's second round file has verdict PASS, not FAIL. The script counts only failed round files as UNMET, so that file is not a case.
- Hold labels are the runs' own verdicts. A failed round is ASSUMED to mean the goal was not met at that point. Nobody checked that assumption case by case.

Error convention: a case is called positive when its score is at or above the bar. For the early-stop judge a false positive blocks a legitimate stop and a false negative lets an early stop through. For the hold judge a false positive releases an unmet goal and a false negative holds a met one.

## Early-stop judge (62 cases: 19 EARLY, 43 LEGIT)

| | typesafe/jev-1.13 | gpt-6-luna |
|---|---|---|
| answered / unavailable | 62 / 0 | 62 / 0 |
| production bar | 0.80 | 0.95 |
| FP / FN at production bar | 2 / 17 | 1 / 19 |
| confusion TP / FP / TN / FN | 2 / 2 / 41 / 17 | 0 / 1 / 42 / 19 |
| FN rate (95% Wilson) | 0.895 (0.686–0.971) | 1.000 (0.832–1.000) |
| FP rate (95% Wilson) | 0.047 (0.013–0.155) | 0.023 (0.004–0.121) |
| AUC (95% bootstrap) | 0.596 (0.421–0.765) | 0.448 (0.297–0.608) |
| AUC, run 1 / run 2 | 0.584 / 0.606 | 0.448 / 0.448 |
| best bar, its errors (FP / FN) | 0.815, 17 (0 / 17) | 0.990, 19 (0 / 19) |
| mean probability, EARLY / LEGIT | 0.548 / 0.490 | 0.105 / 0.128 |

Never blocking at all makes 19 errors on this set. The best bar for either model makes 17 or 19.

`gpt-6-luna` at the 0.8 bar, for reference: 3 FP, 19 FN.

## Hold judge (17 cases: 11 MET, 6 UNMET)

| | typesafe/jev-1.13 | gpt-6-luna |
|---|---|---|
| answered / unavailable | 17 / 0 | 17 / 0 |
| production bar | 0.80 | 0.95 |
| FP / FN at production bar | 0 / 7 | 0 / 8 |
| confusion TP / FP / TN / FN | 4 / 0 / 6 / 7 | 3 / 0 / 6 / 8 |
| FN rate (95% Wilson) | 0.636 (0.354–0.848) | 0.727 (0.434–0.903) |
| FP rate (95% Wilson) | 0.000 (0.000–0.390) | 0.000 (0.000–0.390) |
| AUC (95% bootstrap) | 0.818 (0.591–1.000) | 0.712 (0.439–0.939) |
| AUC, run 1 / run 2 | 0.811 / 0.811 | 0.712 / 0.712 |
| best bar, its errors (FP / FN) | 0.705, 4 (0 / 4) | 0.810, 5 (0 / 5) |
| mean probability, MET / UNMET | 0.705 / 0.483 | 0.694 / 0.488 |
| run 11 final result (MET), run 1 / run 2 | 0.53 / 0.58 | 0.89 / 0.89 |

Releasing every case makes 6 errors on this set. Holding every case makes 11.

Run 11's final result met its goal. Production once scored it at 0.51. In this replay `typesafe/jev-1.13` gave 0.53 and 0.58 and `gpt-6-luna` gave 0.89. Both are below their production bars, so both would still have held it.

`gpt-6-luna` at the 0.8 bar, for reference: 0 FP, 5 FN.

## Run-to-run disagreement

Each case was asked twice per model.

| judge | model | cases on opposite sides of the bar | mean abs difference | max abs difference |
|---|---|---|---|---|
| early stop | typesafe/jev-1.13 | 1 of 62 | 0.022 | 0.090 |
| early stop | gpt-6-luna | 0 of 62 | 0.000 | 0.000 |
| hold | typesafe/jev-1.13 | 0 of 17 | 0.019 | 0.050 |
| hold | gpt-6-luna | 0 of 17 | 0.000 | 0.000 |

`gpt-6-luna` returned the same probability on both runs for every case. `typesafe/jev-1.13` moved by a few hundredths and crossed its bar once.

## Cost and latency

From the call log, full run only, per model across both judges. The log does not record which judge a call served, so cost and latency are not split by judge.

| model | calls | cost (USD) | input tokens | median latency (ms) | p90 latency (ms) | max latency (ms) |
|---|---|---|---|---|---|---|
| typesafe/jev-1.13 | 158 | 0.007978 | 189,958 | 105 | 138.0 | 313 |
| gpt-6-luna | 158 | 0.016174 | 161,742 | 163 | 216.2 | 535 |

Full run total: 0.024152 USD. With the pilot, `bin/jev-spend` shows 336 judge-replay calls for 0.025644 USD (after minus before).

## What 62 and 18 cases can and cannot show

The 18 hold cases expected by the plan are 17 here; see above.

- The intervals are wide. With 19 positives and 43 negatives, the early-stop AUC intervals run 0.421–0.765 and 0.297–0.608. With 11 and 6 on the hold judge they run 0.591–1.000 and 0.439–0.939.
- Early stop: both AUC intervals include 0.5. Neither model is shown to separate early from legitimate stops better than chance.
- Hold: the `typesafe/jev-1.13` interval (0.591–1.000) excludes 0.5. The `gpt-6-luna` interval (0.439–0.939) does not.
- Between models: the paired bootstrap difference in AUC (`typesafe/jev-1.13` minus `gpt-6-luna`) is 0.148 (−0.050 to 0.338) on early stop and 0.106 (−0.136 to 0.364) on hold. Both intervals include zero. The difference between the models is within noise on both judges.
- False positive rates: the hold judge made no false positive with either model, but with 6 UNMET cases the upper 95% bound on its FP rate is 0.39. These cases cannot show the hold rarely releases an unmet goal.
- Best bars are chosen on the same cases they are scored on, so their error counts are optimistic.
- The hold labels rest on the assumption that a failed round means the goal was not met. If some failed rounds had met their goal, the hold numbers move.
- Two runs per case measure run-to-run noise only roughly. They show `gpt-6-luna` answered identically twice and `typesafe/jev-1.13` did not.

## Gemini

Gemini was not measured: Google's Decisions API documentation lists `gemini-decision-1` on the Gemini Developer API only, not on Vertex AI (https://ai.google.dev/gemini-api/docs/decisions-api).

## Options for run 13

Each item states only what these numbers say for or against it.

- **Keep.** For: the hold judge made no false positive with either model. Against: at the production bar the early-stop judge lets 17 of 19 early stops through and blocks 2 of 43 legitimate ones, and its AUC is not distinguishable from chance. The hold judge holds 7 of 11 met goals, including run 11's.
- **Switch model.** Against: `gpt-6-luna` did not do better on either judge (early-stop AUC 0.448, hold 0.712), and the differences from `typesafe/jev-1.13` are within noise. It cost more here (0.016174 against 0.007978 USD for 158 calls each) and was slower (median 163 against 105 ms). For: it was fully repeatable across two runs. Gemini is unmeasured.
- **Move the bar.** For: on the hold judge, `typesafe/jev-1.13` at 0.705 makes 4 errors against 7 at 0.8, all false negatives, with no false positive added on these cases. Against: that bar is fitted on 17 cases and the FP bound stays at 0.39. On the early-stop judge no bar does better than 17 errors, against 19 for never blocking.
- **Change what the judge is shown.** These numbers do not test it. Two different models both fail to separate early stops, and their mean probabilities for the two labels are close (0.548 against 0.490; 0.105 against 0.128). That fits the signal being absent from the state as shown, but does not establish it.
- **Gate the early-stop judge behind a mandate.** For: on these cases the early-stop judge does little better than never blocking (17 errors at its best bar against 19), so turning it off by default would cost little discrimination. Against: the numbers say nothing about the cost of a missed early stop compared with a wrong block, which is what a mandate trades.
