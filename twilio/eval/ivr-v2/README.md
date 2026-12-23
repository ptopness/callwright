# Silent IVR V2 integration

**Opt-in locally, disabled by default.** The Twilio provider selects the [V2 adapter](../../src/ivr-v2/adapter.mjs) only for goal-only silent navigation with `CALLWRIGHT_SILENT_IVR_V2=1`. The controller and request builder are shared with the offline runner. [Earlier model evaluation](fixtures/README.md) covers the prompt changes before integration.

Run from `twilio/` on the project's current Node 22 LTS or newer.

```sh
node --test test/ivr-v2.test.mjs test/ivr-blind.test.mjs test/ivr-interpreter.test.mjs test/silent-navigation.test.mjs test/caller-id.test.mjs
node eval/ivr-v2/replay.mjs
```

The commands above use saved responses and fake transport. The real adapter binds each live decision to its original socket and stream. The normal keypad sender must queue the write. Only the returned mark for that stream and tone can confirm it. A missing write callback during disconnect does not count as delivery.

## Controlled integration results

The integrated replay ran the actual inspection wrapper, decision client up to the HTTP boundary, controller and keypad sender. The API bodies were processed in memory via Fly using production Terra with storage disabled. Only public and synthetic text was used. The driver injected the responses at the measured latencies and simulated socket writes and playback marks. A separate provider test mocked Twilio and the model to exercise mute, mark correlation, disconnect and persisted outcomes. No real calls were placed.

| Suite | Passed | Live reads | Final reads |
| --- | ---: | ---: | ---: |
| [Pilot](fixtures/integrated-pilot.json) | 10/10 | 30 | 5 |
| [Earlier holdout](fixtures/integrated-holdout.json) | 11/12 | 29 | 8 |
| [Additional controls](fixtures/integrated-fresh.json) | 15/16 | 26 | 9 |

These 38 scenarios were previously seen. The new inference run used 107 requests, 91,458 input tokens and 12,079 output tokens. There were no wrong keys, false answers or HTTP failures. Two answers required a read-only assessment after cutoff. No verifier ran.

The certificate transfer stalled after 62, before the next 2. On a menu quoting a receptionist, the model chose to wait. Both requests matched the offline interpreter's input and schema exactly. Each produced four correct proposals and one wait on [five additional trials](fixtures/integrated-repeats.json). The repeats are separate from the scores. With identical saved responses and delays, integrated and offline V2 made the same choices and captured the same answers on all 38 cases.

Keep the switch off for normal use pending a live transport trial and a decision on the remaining variability. The replay has short stage cutoffs and simulated transcript timing. It does not measure transcription or carrier behavior.

## What changes

* Keep every meaningful transcript update in order. Freeze each request with the goal, transcript segments and simulated tone history. Each tone tracks what had arrived at selection, send and playback.
* Ask one interpreter about the current scene, how the decision differs from the previous one, a public action if available, and the answer so far. The interpreter cites segment IDs. The controller does no language or punctuation matching and runs no verifier.
* Require a matching mark before another live decision. A mark establishes playback only. A later press also needs a distinct question or set of choices with an offer after dispatch. Repeated digits are allowed. The host may request one quiet retry for a still unresolved menu after 1.7 seconds.
* End early on two consecutive complete assessments over growing snapshots, with the latest text covered. A returned menu can coexist with a complete answer. Audio alone cannot invalidate that answer. A newer transcript update postpones early termination because it might contain a correction.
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
3. Continuous new text can defer early hangup until cutoff. A spoken correction without transcribed text can also arrive too late. Measure both with real streaming timings.
4. Before any live trial, validate the existing transport, authorization, call lifecycle and end-of-call transcript handling with the chosen controller. Keep ordinary conversation, hybrid handoff, voicemail and notetaking separate.

## Reporting and resumption

Use `review(cases, tapes, verdicts)` from `review.mjs` on one frozen suite and prompt version. Verdicts are booleans keyed by arm and case after blind grading. The paired score is unavailable until both arms finish every case, including diagnostic requests and answer grading. Wrong branches and timeouts stay in the denominator. Latencies are milliseconds. The live request group excludes final and diagnostic reads. Request latency includes final reads and excludes diagnostics. Line time ends at the simulated stop, while result time includes post-call inference. Cached input is a subset of total input.

After aligning both schedulers to the 500 ms provider tick, the ten V1 inputs in the saved pilot (including two monitors) matched. These entries carried forward. All V2 responses were regenerated for the revised offer boundary and again for the final prompt.
