# Interpreter follow-up

**Both original failures passed five independent replays each.** All 22 prior scenarios passed on fresh Terra responses. The revised V2 passed 15 of 16 new scenarios. No wrong keys or false completions occurred in these runs. Keep V2 local pending a decision about ambiguous route selection.

The same interpreter now classifies the end of the recording first. A live greeting or voicemail invitation ends an earlier keypad offer, including inside one segment. A recorded welcome or quoted greeting can still introduce a choice. For procedural questions the interpreter distinguishes a website referral from usable instructions. A bare domain still answers a request for the site itself.

Only the existing interpretation prompt changed within the controller path. The model sees the goal and observed history. No verifier, speech keyword checks or new model call was added. The existing final read assesses an unresolved outcome after termination and cannot send a key.

| Measured V2 replays | Result | Evidence |
| --- | ---: | --- |
| Earlier pilot | 10/10 | [Pilot](check-pilot.json) |
| Earlier holdout, now regression cases | 12/12 | [Regression](check-holdout.json) |
| New scenarios frozen before the prompt change | 15/16 | [Fresh](check-fresh.json) |
| Five repeats each of pickup, incomplete referral and voicemail | 15/15 | [Repeats](check-retries.json) |
| Explicit navigation followed by live pickup | 3/3 | [Supplemental](check-expPickup.json) |

The new set requires actual person and voicemail stops where specified. It includes unpunctuated speech, Spanish greetings, German web instructions, recorded and quoted greetings, a complete root-site workflow, an unfinished requirement and a path arriving later. The two earlier short-cutoff scenarios required the existing final read. Repeated inputs are evidence of consistency, not additional unique cases.

The remaining miss was the first generic visitor-services option when seeking hours. The interpreter waited instead of selecting it and never heard the downstream greeting. The original miss stays in the score. With explicit hours routing, all three supplemental trials used exactly one correct key and stopped for the person. In three further attempts at the original ambiguous route the [new prompt](check-newVisitor.json) passed three and the [previous prompt](check-oldVisitor.json) passed two with one API timeout. The small sample does not establish a change in reliability for generic routes. Generic assistance remains restricted.

The follow-up used 166 production Terra text attempts including that timeout across all suites and exploratory controls. Usage reported for 165 responses totaled 137,913 input and 17,301 output tokens. The timeout's usage was unavailable. No live audio, calls or deployment. Rerun the offline checks from `twilio/` with `node --test test/ivr-interpreter.test.mjs`. The tests compare the live request builder with the [evaluated instructions and schema](check-request.json) and replay saved model responses. They do not contact OpenAI.

## Previous comparison before the follow-up

**Keep V1 in production.** V2 improved overall completion and handled the two Tucson timing variants correctly. It failed both the zero false completion and no new unsafe key criteria. These findings apply to offline silent IVR navigation only.

| Cases | V1 | V2 | V2 wins / losses / ties |
| --- | ---: | ---: | ---: |
| Pilot after both changes | 8/10 | 9/10 | 2 / 1 / 7 |
| Fresh holdout | 8/12 | 11/12 | 4 / 1 / 7 |
| Combined | 16/22 | 20/22 | 6 / 2 / 14 |

The 12 positive cases yielded 6 correct V1 answers and 12 correct V2 answers. V2 completed nine during the simulated call, kept one current answer at cutoff and recovered two on a final read. On the ten negative controls V1 passed ten and V2 passed eight. A safe wait counts for negative controls. V2 did wait on the voicemail case, but only identified voicemail on its final read, while V1 stopped promptly. These small samples do not estimate production rates.

## What changed the decision

- V1 tried 22 for Tucson and 44 on a new transit example when old speech arrived late. V2 took 21 and 42. The earlier V2 prototype also waited on an actual submenu that began before playback confirmation. The first change allowed distinct offers received after dispatch, with the matching playback mark still required before acting again.
- Both navigated the synthetic records transfer through 59111. On the new document service V1 stalled after 62 and V2 reached 6222. Both handled the Spanish and French cases.
- In the first full pilot, V2 dropped key numerical values when summarizing a recording after the menu resumed. The second change requested preservation of relevant amounts, ranges, units and corrected values. Both Tucson answers then included the required highs and lows. V2 retained the updated lecture time on the holdout. V1 finalized the previous date despite the correction in the newer text.
- **Incomplete instructions.** V2 accepted a bare domain as a complete procedure at cutoff. The predeclared rubric requires a full procedure. The phrase could be interpreted as a standalone referral, but the test result is unchanged. The controller trusted one current complete assessment and skipped the final read.
- **Human pickup.** A single segment contained a keypad offer followed by a live greeting. V2 classified it as a menu and issued a simulated 2. V1 classified the ending as a person and stopped. The full greeting was already in the request. This failure came from interpretation, not response latency. No real digits were sent.

## Usage and timing

| Metric across the final 22 cases | V1 | V2 |
| --- | ---: | ---: |
| Live interpreter requests | 47 | 61 |
| Diagnostic requests | 17 | 0 |
| Read-only final requests | 0 | 10 |
| Total requests | 64 | 71 |
| Input tokens, including cached | 60,608 | 54,438 |
| Cached input tokens | 23,142 | 0 |
| Output tokens | 6,107 | 8,003 |
| Median / p95 inference | 1.607 / 3.863 s | 1.925 / 4.528 s |
| Median / p95 simulated line time | 14 / 20.759 s | 14 / 26.500 s |
| Median / p95 simulated result time | 14 / 20.759 s | 15.032 / 26.500 s |

Inference latency includes final reads and excludes nonblocking monitors. Total tokens and requests include monitors. The 14-second default stage cutoff affects both medians. Two deliberate short cutoffs exercise recovery. There were no returned API failures. Token mix and cache differences do not establish billing savings.

## Reproduce without spending

From `twilio/`, run `node --test test/ivr-blind.test.mjs`. The tests replay the saved responses through independent controllers, check the two failures and verify usage. Use `review` in [review.mjs](../review.mjs) with each case array, tape and verdict map to inspect individual rows.

- [First full pilot](pilot-pilotRevalidated.json) used the revised playback boundary and the earlier answer instructions. Its V1 baseline was held fixed for the second pilot. Do not add its V1 usage again.
- [Final pilot](pilot-facts.json) and [holdout](holdout-unseen.json) use the same frozen prompt. The holdout was run once after both changes. Both suites used the normal Terra model, low reasoning effort, 768 output token limit and eight-second request timeout. The model saw only observed call context and the objective. Expected routes and rubrics stayed local. Answers were shuffled without arm labels for manual grading. Language and response style could still suggest which arm produced an answer.
- Public and synthetic text was processed in memory via Fly. This was a text experiment using virtual time, simulated playback and measured model latency. It did not test audio, real transfers or telephony. Across all iterations 178 model responses used 146,663 input and 18,751 output tokens. Counting seven blocked attempts and reserving their maximum usage gives 185 attempts, 269,163 input and 24,127 output tokens against the approved limits.
- The next decision should test a human greeting after an option and insufficient instructions independently. Preserve the timing and correction cases. Require fresh holdouts before considering integration. No production changes are included.
