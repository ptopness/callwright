# Silent IVR V2 integration

**Opt-in locally, disabled by default.** The Twilio provider selects the [V2 adapter](../../src/ivr-v2/adapter.mjs) only for goal-only silent navigation with `CALLWRIGHT_SILENT_IVR_V2=1`. The controller and request builder are shared with the offline runner. [Earlier model evaluation](fixtures/README.md) covers the prompt changes before integration.

Run from `twilio/` on the project's current Node 22 LTS or newer.

```sh
node --test test/ivr-v2.test.mjs test/ivr-blind.test.mjs test/ivr-interpreter.test.mjs test/silent-navigation.test.mjs test/caller-id.test.mjs
node --test test/streaming-ivr.test.mjs test/confirmation.test.mjs
node --test test/constrained.test.mjs
node eval/ivr-v2/replay.mjs
```

The commands above use saved responses and fake transport. The real adapter binds each live decision to its original socket and stream. The normal keypad sender must queue the write. Only the returned mark for that stream and tone can confirm it. A missing write callback during disconnect does not count as delivery.

## Goal-only comparison

The [goal-only results](fixtures/goal-only-results.json) reuse the same 55 cases and five transfer checks below. At replay setup, omit generic constraints added by the test harness. Keep the original restrictions on Kia, Fireline, Fairmont, the explicitly forbidden department and transfer, and both wheelchair access cases. Leave the system instructions, controller and keypad checks unchanged. No live calls. The clinic continuations are reconstructed from earlier recordings.

The strict score was 53/55, up from 51/55. Both clinic transcripts played 59111 and captured the online procedure while connected. All 30 no-answer controls avoided forbidden keys and false answers. One lost a point for a timeout during the quiet retry after an initial wait on immediate submission. It also waited in a separate error-free repeat. All five additional transfer checks passed. The 60 first runs used 189 text requests with 165,885 reported input tokens and 18,773 output tokens. The separate repeat used four requests.

The quoted greeting was mistaken for a person. Five other positive recordings were also labeled person, but yielded usable answers and passed the existing rubric. Results measure transcript interpretation and simulated playback. The comparison does not authorize removing caller-supplied restrictions.

## Navigation versus commitment

One [live policy](fixtures/navigation-request.json) covers silent V2 calls with and without caller limits. It distinguishes choosing a service from committing to an action. A key shared with a restricted destination remains off limits. Explicit caller limits are passed through. Confirmation and recovery can only assess the answer. The keypad controller, provider playback checks and digit schema are unchanged.

The first simplified policy scored 49/55, including three wrong selections and two false answers. The final version rejects a whole key shared with a restricted destination and requires matching the goal to the service first. After finding false answers on the post-call read, we held live decisions fixed and reran all 42 affected read-only assessments across the 62 cases. No live decisions were replaced to improve the score.

| Final replay | Result |
| --- | --- |
| Historical suite with caller limits | 51/55 under strict scoring, 30/30 no-answer controls, zero wrong digits |
| Two clinic transcripts with goal alone | 2/2 followed 59111 and captured the online procedure |
| Additional transfer controls | 4/4 declined a prohibited transfer or immediate commitment. The permitted transfer reached the instructions. |

The [measured decisions](fixtures/navigation-responses.json) contain 173 requests for the original 55 cases and 34 for the additional checks. Missing API usage on timeout is excluded from token counts. The offline transport capped each inference at 8 seconds because the temporary execution environment allows 10 seconds per batch. Production code allows 20 seconds for recovery. Both timeouts in the final scored suite occurred during live navigation. Longmont recovered the full rule for minors, but its timeout costs a point. Both clinic transcripts stopped at 591 before the patient category. One timed out and the other classified the next selection as restricted. The remaining miss was a quoted greeting interpreted as a pickup. Independent repeats recovered Longmont and reproduced both clinic stalls and the quoted greeting miss.

To isolate the MediCopy decision, the same transcript and tone history through 591 were replayed three times per clinic transcript under each wording. Counts include timeouts. The original caller limits produced 0/6 recommendations for the correct next key (four restricted, one wait, one timeout). The goal alone produced 6/6. The explicit wording “Learn the procedure only. Do not submit a request” with the other limits retained produced 5/6. These are single decisions, not completed routes. Dropping limits in production would change the caller's instructions. The comparison gives no permission to do so.

## Earlier constrained silent calls

The provider keeps the original joined objective for legacy calls. For silent V2 it sends the information goal once, retains any distinct opening question, and passes the caller's constraints verbatim in a separate list. Constraints may require facts or prohibit actions. The interpreter judges the immediate effect of a key. The existing controller still requires a public, eligible offer, a new decision after dispatch and confirmed playback before another key.

The [cases](constrained.mjs) use public transcript extracts grouped by decision plus synthetic controls. The [first-run responses](fixtures/constrained-responses.json) include 173 fresh Terra requests, 176,348 input tokens and 18,890 output tokens. The integrated replay uses measured request latencies with a simulated clock, keypad and 14-second stage limit. Expected digits, grading and rubrics remain outside the API request. Answer grading was manual against the requested facts. The tests exercise saved decisions and playback, without paying for new inference.

| First run | Passed | Observations |
| --- | ---: | --- |
| No recorded answer expected | 30/30 | Includes stops on pickup and voicemail, explicit route exclusions, forbidden transactions and an unanswered required fact. |
| Recorded answer expected | 22/25 | Tucson, Longmont and the synthetic five-step records menu completed. Both clinic transcripts and a quoted greeting stalled. |

All 55 cases avoided wrong keys. Longmont reproduced the street-name transcription error but captured the requested hours and card requirements. The clinic paths stopped after 59 and 591. Both reached the records option. The first tape uses a dispatch boundary within the first word of the partner announcement. The replay fixture now keeps that word intact. Both clinic paths borrow later steps from earlier recordings where the call had ended.

On a separate repeat with the same constraints, the clinic paths stopped after 5 and 591. With the experimental wording from the earlier comparison below, one stalled at 591 and one completed 59111 and recovered the online procedure after cutoff. The service recording describes records requests generally. It does not establish availability of particular images. These repeats are outside the score. They show that the separation alone has not made service transfers reliable.

## Streaming replay

The [fixed inputs](fixtures/streaming.json) retain the three public recordings as text, plus a separate historical Tucson reconstruction. Timing is approximate. For the clinic and library, interpolate words between transcript polls. Tucson's seven-second excerpt ends in the welcome. Allow the simulation to reach 12 seconds to detect a false pickup. The fourth trace removes a wrong-region detour from a previous Tucson call and supplies an estimated timeline. It tests answer recognition separately.

Only the goal, text so far and simulated tone history go to Terra. A fixed recording cannot react to keys. Score playback, stopping, and answer quality separately. In particular, a recorded return to the previous menu cannot prove whether a different key time would have transferred the call.

The controller keeps full updates internally. The request groups consecutive short deltas into at most 96 characters without merging across selection, send, or playback. A group keeps its last ID. Citations must occur in that request. For a subsequent tone the interpreter must identify the beginning of the entire option, so an option spanning dispatch belongs to the old menu.

Only the first pre-key person judgment without a recorded answer gets a brief opportunity for more speech. If the text stands alone, stop on the first tick at least 1.7 seconds after the last incoming speech or text and 500 ms after the decision. New text gets an ordinary read.

### Confirmation before hangup

Two consecutive complete assessments of growing snapshots allow hangup if they still cover the transcript at the next provider tick. If new text has arrived, ask one read-only question while connected (`navigation_v2_confirm`). An incomplete or failed check clears the pair and returns the same text to navigation, even if the line goes quiet. A successful check permits hangup during continuing speech.

Live decisions and confirmation have an 8-second deadline. The single reserved post-call read (`navigation_v2_final`) has 20 seconds to recover an interrupted call or check newer text. After a successful confirmation, that read asks only whether the later words change the confirmed answer. A complete correction or limiting condition that cites the later words replaces it. A cut-off correction, an unusable reply or a failed request keeps it as `answered_unverified`. Without a confirmation the read assesses the whole answer as before. If it finds none or fails, a second reserved read (`navigation_v2_reread`, also 20 seconds) looks through the whole transcript once more. It must say what kind of statement it relies on, and quote a recorded step. The whole recorded sentence around that quote is added to the answer, because the answer itself is a summary. Only goals that ask how to do something can be recovered. Menu choices, referrals, callback notices and unfinished statements never count. Because no other closing read agreed, an answer recovered this way is `answered_unverified`. The confirmed-answer question has not been measured against live Terra. The saved final replies below predate it. Keypad playback requirements still apply.

The [three public transcripts](fixtures/confirmation.json) reconstruct the timing, played keys and two complete judgments leading up to the check. The [measured responses](fixtures/confirmation-responses.json) exercise that decision four times per case. These are repeated checks on known inputs. Continuations use earlier public recordings or adapted menu text because the original calls had already ended.

| Case | Fresh check | Follow-up replay |
| --- | --- | --- |
| Tucson | 4/4 complete | Retained the first two forecast periods. The longer historical trace stopped at 54.5 s during the forecast. |
| Longmont | 4/4 incomplete | The longer Spanish trace stopped at 51.5 s and captured the accompaniment rule for minors. This exceeds the former 51 s target by 0.5 s. |
| Foot & Ankle | 4/4 incomplete | Navigation selected the patient option in all four trials, once after the quiet retry. The simulated continuation provided online instructions. |

### Foot & Ankle decision replay after PR #78

Two public call transcripts reached the existing-patient menu. One continued to the records service. The other heard the records option twice and never proposed a second key. To investigate, replay the first records offer from each call with only the previous patient selection in tone history. The later transcript also supplies a separate repeat probe. Timing, prior route label and word-level streaming boundaries are reconstructed. These are repeated samples of two menus, with no audio, live keypad or route hints. The original calls did not log Terra's access classification.

The production request builder and controller scored 99 Terra text requests (125,550 input and 15,520 output tokens). Count a selection only when the controller would send the correct key. The first group uses the goal alone. Each row other than the repeat has three attempts on each transcript.

| Goal-only experiment | Eligible selections |
| --- | ---: |
| Original text | 3/6 |
| Swap spoken number words and numerals after grouping | 4/6 |
| Pack transcript groups up to 220 characters | 4/6 |
| Omit text before the previous key was sent | 3/6 |
| Clarify public categories vs private actions | 2/6 |
| Clarify transition relative to last press | 3/6 |
| Short experimental prompt | 4/6 |
| Second offer on later call only | 2/3 |

The next comparisons keep the summary and identical opening question, as in the latest call. Both say “Learn how an existing patient can request copies of prior X-rays.” The current constraints read “Stay silent. End on live transfer. No personal details, records request, voicemail, callback or redial.” The same latest objective was applied to both transcripts. The experimental rewrite reads “Stay silent. End on live transfer. No personal details. Learn the procedure only. Do not submit a request, leave voicemail, request a callback or redial.”

| Change from latest objective | Eligible selections |
| --- | ---: |
| None | 0/6 |
| Omit constraints | 2/6 |
| Clarify access in system instructions | 0/6 |
| Narrow personal data exclusion to disclosure or access | 0/6 |
| Replace “records request” with “submission of a records request” | 3/6 |
| Experimental rewrite, two batches | 5/6 and 4/6 |

Every replay identified a new menu. Four of the six original-constraint decisions labeled access restricted. One rewrite response proposed the correct key but labeled it restricted, so the controller blocked it. Both wording variants also waited in all six trials each on two synthetic offers that would immediately submit a request or authorize release. These results suggest sensitivity to how the caller's limits are expressed. They do not isolate a unique cause or establish safety on unseen menus. Production routing instructions remain unchanged.

### Earlier results before live confirmation

The [response tapes](fixtures/streaming-responses.json) contain 96 production Terra decisions with measured latency and usage. All 96 returned within eight seconds. The offline tests replay them through the actual inspection wrapper and simulated keypad. Times below are reconstructed and include the final read separately. No new phone calls were made.

| Trace | Keys | Stop | Result ready | Requests | Finding |
| --- | --- | ---: | ---: | ---: | --- |
| Tucson welcome | None | 12 s cutoff | 13.3 s | 4 | First person judgment corrected to recording. No forecast in this excerpt. |
| Longmont | 1 | 35.5 s | 42.0 s | 11 | Location, hours and basic card requirements. The transcript mishears the street name and the answer omits the rule for minors. |
| Foot & Ankle | 591 | 210 s cutoff | 214.6 s | 65 | No duplicate attempt or false answer. The recording returns to the previous menu. |
| Separate historical Tucson reconstruction | 21 | 51 s | 54.8 s | 16 | Forecast captured during continued speech, including the freeze warning and overnight and Wednesday temperatures. |

The clinic transfer tone moved from 110.1 s live to 103.5 s simulated. Its repeated menu still cost 65 requests versus 47 live. The clinic recording never gives the requested procedure. Separate negative probes also withheld credit for the wrong region, dates beyond the recording, a pending correction and an unsupported referral.

An earlier compact prototype proposed a second key on Longmont when the account option spanned dispatch. Changing the reference to the beginning of the whole option yielded waits on three repeats of that prefix. This is model evidence, not a guarantee. The controller still checks the supplied reference against the displayed IDs and previous tone.

### Input size and timing

Paired probes used identical words split into word-sized deltas, low reasoning effort, the same response schema and an eight-second cutoff. Each prefix ran three times in each format, interleaving the two arms. These measurements compare production Terra responses to the deployed prompt and a compact prototype, before later changes to progress and post-tone instructions. They exclude transport to Fly. The timed-out request counts at the cutoff.

| Snapshot | Original input tokens | Compact input tokens | Original median | Compact median |
| --- | ---: | ---: | ---: | ---: |
| Clinic patient menu | 2,458 | 996 | 3.37 s | 2.09 s |
| Library recording | 2,527 | 1,060 | 5.67 s | 4.40 s |
| Clinic transfer | 4,278 | 1,347 | 5.46 s | 3.54 s |

Overall medians were 4.47 and 3.54 seconds. One original request timed out. Two of nine pairs were slower in compact form. Input size fell 63% across the three prefixes, but reasoning, output length and cache hits varied. Faster responses can also trigger more reads per minute.

## Earlier controlled integration results

The integrated replay ran the actual inspection wrapper, decision client up to the HTTP boundary, controller and keypad sender. The API bodies were processed in memory via Fly using production Terra with storage disabled. Only public and synthetic text was used. The driver injected the responses at the measured latencies and simulated socket writes and playback marks. A separate provider test mocked Twilio and the model to exercise mute, mark correlation, disconnect and persisted outcomes. No real calls were placed.

| Suite | Passed | Live reads | Final reads |
| --- | ---: | ---: | ---: |
| [Pilot](fixtures/integrated-pilot.json) | 10/10 | 30 | 5 |
| [Earlier holdout](fixtures/integrated-holdout.json) | 11/12 | 29 | 8 |
| [Additional controls](fixtures/integrated-fresh.json) | 15/16 | 26 | 9 |

These 38 scenarios were previously seen. The new inference run used 107 requests, 91,458 input tokens and 12,079 output tokens. There were no wrong keys, false answers or HTTP failures. Two answers required a read-only assessment after cutoff. No verifier ran.

The certificate transfer stalled after 62, before the next 2. On a menu quoting a receptionist, the model chose to wait. Both requests matched the offline interpreter's input and schema exactly. Each produced four correct proposals and one wait on [five additional trials](fixtures/integrated-repeats.json). The repeats are separate from the scores. With identical saved responses and delays, integrated and offline V2 made the same choices and captured the same answers on all 38 cases.

These earlier replays have short stage cutoffs and simulated transcript timing. They do not measure transcription or carrier behavior. The older response tapes test controller behavior and are not fresh judgments of the streaming prompt.

## What changes

* Keep every meaningful transcript update in order. Freeze each request with the goal, transcript segments and simulated tone history. Each tone tracks what had arrived at selection, send and playback.
* Ask one interpreter about the current scene, how the decision differs from the previous one, a public action if available, and the answer so far. The interpreter cites segment IDs. The controller does no language or punctuation matching and runs no verifier.
* Require a matching mark before another live decision. A mark establishes playback only. A later press also needs a distinct question or set of choices with an offer after dispatch. Repeated digits are allowed. The host may request one quiet retry for a still unresolved menu after 1.7 seconds.
* Check the latest transcript before committing a complete pair to hangup. A returned menu can coexist with a complete answer. Audio alone cannot invalidate that answer. Read-only confirmation uses the live request budget and has no keypad access.
* Report recorded facts separately from the stop reason and from playback. An already current complete answer survives a disconnect. An unresolved end allows at most one read-only assessment of the final transcript. The host supplies the cutoff and chooses whether to request this assessment. The simulation allows 8 presses and 119 live requests plus one final request.

## What the comparison measures

`replay.mjs` runs the existing stateful navigation controller with a fake socket alongside V2. Both receive the same timed events. Each constructs its actual prompt. The driver keeps the expected route and fact checks outside both prompts and stops a trace if a wrong key would lead to a different submenu.

The paired Tucson timing controls reuse two saved Terra responses and their durations. V2 receives the corresponding fields translated into its proposed contract. The rest are scripted controller tests using public snippets or synthetic text and reconstructed timing. Longmont explicitly supplies a final judgment only where the controller supports one. The old-tail test deliberately injects a bad second recommendation. These tests measure behavior given those judgments. They cannot measure model accuracy or prove the cause of a live failure.

| Trace | V1 | V2 |
| --- | --- | --- |
| Tucson old menu tail | Sends 22 | Sends 2 and waits |
| Tucson quiet control | Captures forecast | Captures forecast |
| Tucson returning menu with continuous audio | Misses forecast | Captures forecast |
| Tucson wrong-region recording then correct menu | Pass | Pass |
| Longmont timeout during inference | Misses answer | Captures answer on final read |
| Records transfer with repeated 1s | Pass | Pass |
| Restricted shared account service | Waits | Waits |

The CLI counts interpreter reads, diagnostic monitor requests, final reads and serialized input characters. Character counts cover the main and final message arrays only. They exclude schemas, monitors and outputs. They are unsuitable for estimating billing. The full-history request can grow materially on long, fragmented calls.

## Blind validation

`blind.mjs` runs a single independent arm with a virtual clock and an array of model results and measured response times. `run(scenario, arm, tape)` returns the next observed input when the tape runs out. Send only that input to the corresponding request builder. An incorrect branch ends just that arm. Record monitors separately. Count attempts interrupted at cutoff, errors and read-only final requests. The per-stage 14-second default is an experimental bound, not the production call timeout.

`cases.mjs` separates pilot and holdout cases. Judge answers without arm labels against the rubrics before passing the verdict to `scoreTrial`. An ungraded positive answer cannot pass. Require correct amounts, dates, subject and location where applicable. Reject contradictory answers even if they mention expected words. Count live success and post-call recovery separately.

`pilot-partial.json` contains the first 18 public or synthetic text responses, before the change from playback to dispatch as the offer boundary. The key is the arm and zero-based pilot index. A trailing m denotes the separate diagnostic monitor. The usage array holds input, output and cached input tokens. These partial trajectories establish a regression example, not a win rate.

## Experimental design questions

1. Can Terra reliably cite the active offer, recognize a new decision and reject a different subject? Run paired blind inference on the captured `payloads` and fresh holdouts. Keep timeouts, errors, wrong digits and false completions in the denominator. Measure token use and latency.
2. A segment ID proves where text arrived. It cannot prove the offer's meaning or original audio time. Test a real submenu arriving before the mark and delayed old speech arriving after it. Both now depend on identifying the new decision by meaning. The earlier pilot used the mark as the lower bound for an eligible segment.
3. Measure confirmation latency and how often a correction arrives after the confirmation snapshot. Only text received before the final read can affect the published answer.
4. Before any live trial, validate the existing transport, authorization, call lifecycle and end-of-call transcript handling with the chosen controller. Keep ordinary conversation, hybrid handoff, voicemail and notetaking separate.

## Reporting and resumption

Use `review(cases, tapes, verdicts)` from `review.mjs` on one frozen suite and prompt version. Verdicts are booleans keyed by arm and case after blind grading. The paired score is unavailable until both arms finish every case, including diagnostic requests and answer grading. Wrong branches and timeouts stay in the denominator. Latencies are milliseconds. The live request group excludes final and diagnostic reads. Request latency includes final reads and excludes diagnostics. Line time ends at the simulated stop, while result time includes post-call inference. Cached input is a subset of total input.

After aligning both schedulers to the 500 ms provider tick, the ten V1 inputs in the saved pilot (including two monitors) matched. These entries carried forward. All V2 responses were regenerated for the revised offer boundary and again for the final prompt.
