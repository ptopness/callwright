# GPT-Live + Twilio spike — findings

Spike for [issue #2](https://github.com/topness-msft/callwright/issues/2). Prototype: `spikes/gpt-live/`.

> **Update (2026-12-01):** the spike became Callwright's default server in v2.0.0. The code now
> lives in `twilio/`, and every `SPIKE_*` setting below is now `CALLWRIGHT_*` (same suffix). This
> log keeps the names used at the time.

> **Status (2026-11-30):** released as an **experimental, optional provider alongside Retell**
> (Retell stays the default). It's deployed as its own always-on Fly app. Superseded by the update
> above.
>
> Live-tested on real calls:
> - test #1 (simple inquiry), #2 (talk-over), #4 (voicemail) and #5 (callback)
> - inbound calls, inbound texts and `wait_for_code`
> - MCP use from a client, including on Fly
>
> Not done, by decision: test #3 (phone menus; no DTMF), #6 (Japanese) and a Retell A/B.
>
> The early-findings section below was written from code before any calls; the call logs that
> follow it supersede it where they differ.

## Setup facts

- Twilio Agent Connect `twilio-agent-connect@2.6.0`, Node 22.13+.
- The OpenAI key sees `gpt-live-1`, `gpt-live-1.1` and `gpt-live-transcribe`. The spike defaults to
  `gpt-live-1` (as the issue says); OpenAI's current guide uses `gpt-live-1.1`. Set
  `SPIKE_LIVE_MODEL` to compare.
- Delegated reasoning model: `gpt-5.6-terra` by default (`SPIKE_DELEGATE_MODEL`). The docs disagree
  on which one to use.

## Early findings (from code, before any call)

| # | Finding | Impact |
|---|---|---|
| 1 | **DTMF can't be sent mid-call.** Agent Connect's GPT-Live provider and Twilio Media Streams have no "send digits" path; `sendDigits` on `calls.create` fires only once at dial time. Agent Connect's `onDtmf` *receives* keypresses (ConversationRelay only). OpenAI's own SIP transport does have `transport.dtmf.send`. | **Likely blocker for IVR (test #3).** `press_digit` is a stub that tells the model no tone was sent. Options: OpenAI SIP transport (needs a Twilio Elastic SIP trunk), or redirect the call to `<Play digits>` and reconnect the stream (loses model context). |
| 2 | **Agent Connect requires the Twilio Auth Token**, not just an API key. It verifies Twilio's webhook signatures with it (and uses it for some Basic-auth calls). | One more powerful secret in `.env`. A raw Media Streams build could run on the API key alone if it skips signature checks. |
| 3 | **Tools get no call context.** Agent Connect calls `implementation(params)` only, so a tool can't tell which call it's on. | `end_call` needs the call SID; the spike tracks one active call at a time. Concurrency would need a fork or a provider subclass. |
| 4 | **`welcomeInstruction` is channel-wide**, not per call. | Outbound wants "wait for greeting" (no welcome) and inbound may want "greet first". The spike sets none; an inbound caller must speak first. |
| 5 | **Per-call instructions work**: `initiateOutboundConversation({ sessionConfig })` overrides the session for that call. | Callwright's `composeCall()` brief drops in cleanly. |
| 6 | **Answering-machine detection is built in** (`machineDetection` + `asyncAmd`, `onAmd`). | Voicemail detection (test #4) is likely fine; still needs a live test. |
| 7 | **Barge-in is handled by the SDK** (cancel, truncate, clear Twilio's buffer). | Full-duplex behavior is the main thing test #2 will judge. |
| 8 | **Transcript is in `session.metadata.transcript`**, but there's no built-in post-call analysis. | Rebuilt as one LLM pass over the transcript (`src/analyze.mjs`), same fields as Retell's, through `resolveOutcome()`. |

## Provider interface mapping (draft)

| Method | GPT-Live + Twilio | Status |
|---|---|---|
| `verifyKey` | OpenAI `/v1/models` includes `gpt-live-*`; Twilio key lists numbers | maps cleanly |
| `resolveFromNumber` | Twilio `IncomingPhoneNumbers` | maps cleanly (BYO Twilio) |
| `ensureGenericAgent` | no server-side agent; config is sent per session | simpler: nothing to provision |
| `placeCall` | `initiateOutboundConversation({ to, sessionConfig })` | maps; long-lived server process required |
| `getOutcome` | our own transcript + analysis store | **must be built** (Retell stores it) |

## What Retell gives us for free that we'd rebuild

- Call records, transcripts and recordings, stored and fetchable by call id.
- Post-call analysis (`call_analysis.custom_analysis_data`).
- In-call DTMF (`press_digit`).
- Concurrency without our own per-call routing.
- A hosted runtime: GPT-Live + Twilio needs a public, always-on process holding the WebSockets.

## Call log (GPT-Live side)

| Date | Test | Result | Notes |
|---|---|---|---|
| 2026-11-29 | #1 simple inquiry, attempt 1 | no conversation | Callee's call screening answered; Twilio AMD said `machine_start`. Screeners look like machines. |
| 2026-11-29 | #1 simple inquiry, attempt 2 | dropped on answer | OpenAI account had no credits (`credit_balance_exhausted`). Agent Connect hangs up the Twilio leg when the model leg dies: the callee hears silence, then a hang-up. No fallback. |
| 2026-11-29 | #1 simple inquiry, attempt 3 | partial | 9 turns, ~36 s. See below. |

### Test #1, attempt 3 (`gpt-live-1`, delegate `gpt-5.6-terra`, voice `marin`)

- **Opening:** one short ask, then the AI disclosure, as the prompt requires. ✅
- **Waiting for the greeting:** it waited, but slowly. The tester said "hello" twice before the agent spoke; the first hello wasn't transcribed.
- **Clarification:** handled "what date?" correctly. ✅
- **Objective:** incomplete. It took "open, close at 6 PM" and closed without asking for opening hours. Post-call analysis marked it `failed` (fair against the job's objective).
- **`end_call`:** not observed. After the agent's goodbye there was a long pause, and the tester hung up because it was unclear what would happen next. Tools run via the delegated model, so the pause may have been the tool call in flight. Unconfirmed: no tool event was logged before the hang-up.
- **Latency (tester):** "the pauses when the AI answered were too long, it was awkward." The agent's own turns also arrive in fragments ("Oh, Sunday," … "December 6th.").
- **Naturalness: 3/5.** "Great when it was speaking, but the turns were awkward."
### Test #1, attempt 4 (same config, with a latency probe)

- **Waiting for the greeting:** ✅ waited for a single "Hello", then gave the ask and the disclosure.
- **Clarification:** ✅ answered "which Sunday?" with "December 6th".
- **Objective:** ✅ `completed` (open 10 to 6), ~46 s.
- **Tester verdict:** "much better — still not perfect, but more passable for use."
- **Delegation never happened:** zero `response.event`s in the whole call. **Key finding:** with Agent Connect's Responses delegation, tools exist only on the delegated model, and GPT-Live hands work over only when *it* decides to. On these calls it never did, so **`end_call` (and later `press_digit`) is unreachable as configured.** It also means the awkward pauses on attempt 3 were *not* delegation round trips; they're GPT-Live's own turn-taking.
- **`end_call`:** not called; the call ended after the callee's "Bye-bye".
- **Workaround added:** goodbye + silence hang-up (`src/hangup.mjs`). Once the agent says a goodbye, the spike ends the call after 5 s with no agent audio and no callee speech (`SPIKE_HANGUP_SILENCE_MS`). Callee pleasantries ("yep", "bye-bye") don't cancel it; substantive speech does. It never fires on silence alone, so holds are safe. Retell gives this for free via its `end_call` tool, which its LLM reliably invokes.
- **Probe bug (fixed for the next call):** the first probe treated every audio delta after a callee transcript delta as a reply, which is meaningless in full duplex (23 "turns", 0–99 ms). It now measures the start of each new agent speech segment (after ≥ 700 ms of agent silence) against the callee's last transcript delta. It's still approximate: audio is delivered faster than real time, and transcripts lag speech.

### Test #1, attempt 5 (silence hang-up, first try)

- **Conversation:** best so far. It waited for the greeting, clarified the date, and **asked for the hours unprompted**. Result: `completed` (open 10 to 4), ~47 s.
- **Barge-in:** the callee cut in during the disclosure ("And just so you know,") and the agent yielded. ✅ Tester: "I interrupted and it managed it well and with decent speed." But the disclosure was never finished, and the prompt treats it as mandatory. ⚠️ Candidate fix: a recovery rule that works the disclosure into the next turn after an interruption (spike prompt note only; `generic-prompt.md` is shared with production Retell).
- **Hang-up did not fire, and the probe recorded 0 replies.** Likely cause: GPT-Live streams `output_audio` deltas continuously, silence included, so "an audio delta arrived" never left a 5 s quiet window or a 700 ms gap. Fix: decode the µ-law audio and count only chunks above a speech level (`src/audio.mjs`, `SPIKE_SPEECH_RMS`). Each result file now logs `audioDeltas` against `speechDeltas`, to confirm.

### Test #1, attempt 6 (speech detection fixed)

- **Silent audio confirmed:** 359 `output_audio` deltas, of which only 161 contained speech. GPT-Live streams silence between turns.
- **Reply delay ≈ 0.9 s** (906 and 937 ms; a third reply at 135 ms). Approximate: measured from the callee's last transcript delta, which lags speech.
- **Conversation:** `completed` (open 10 to 4, no reservations). It recovered well from "this Sunday isn't today" by re-stating the intended date. The disclosure was almost complete before the callee spoke ("…calling on someone's").
- **Hang-up:** not tested on this call. The tester heard the agent's natural "bye" and hung up before the 5 s window. The next call logs `hangup.armed` and `hangupAtEnd`.

### Disclosure experiment (spike only)

Maintainer input: leading with the disclosure caused hang-ups, so the ask stays first; the
disclosure is shortened to **"I'm an AI assistant."**, and if the callee talks over the opener, a
recovery rule has the agent slip it in at the next natural moment, not forced into its next reply. `src/brief.mjs` rewrites the text sent to GPT-Live;
`generic-prompt.md` (shared with production Retell) is unchanged. `SPIKE_DISCLOSURE=original`
restores the old wording for comparison. If it works, the same change could go to the shared prompt
as a separate decision.

### Test #1, attempt 7 (short disclosure, hang-up logging)

- **Disclosure:** "Hi there! I'm calling to check whether you're open this Sunday. I'm an AI assistant." Ask first, short disclosure in the same breath. ✅ The opener wasn't interrupted, so the recovery rule is untested.
- **Conversation:** recovered from "Today is Sunday" ("Sorry, I meant next Sunday") and **asked a follow-up** for the opening time. `completed` (open 9 to 8).
- **Reply delay:** median ≈ 0.8 s, p90 ≈ 1.3 s over 5 replies (approximate).
- **Hang-up:** armed on the agent's goodbye at 35.7 s. The callee hung up at 43.0 s, about 3 s after the final "Bye!", and before the 5 s rule would have fired (45.7 s). **Changed to 3 s** (`SPIKE_HANGUP_SILENCE_MS`). Also fixed: the timer could fire after the call had already ended.

### Test #1, attempt 8 (3 s hang-up)

- **Disclosure recovery:** not testable. The short opener finished "I'm an AI assistant." before the tester could interrupt, which is itself a point for the short version.
- **Hang-up:** the last speech was at 26.5 s, the rule would have fired at 29.5 s, and the tester hung up at 29.4 s. Callees hang up about 3 s after the last "bye", so the rule is a **backstop** for callees who stay on the line. Left at 3 s, because shorter risks clipping the callee's goodbye.
- **Reply delay:** median ≈ 0.3 s over 4 replies (fastest so far).
- **Outcome: `failed`, correctly.** On a Sunday, the callee asked "This Sunday?" and the agent said "Yeah" instead of clarifying, then accepted "today, ten to six". The job meant Dec 6. It's an agent error (earlier calls clarified), compounded by an ambiguous test job, which now says "next Sunday, December 6th".

## Texting (issue #2 §3.9)

- **Inbound SMS works** on the same number as voice. `src/sms.mjs` validates `X-Twilio-Signature` with the Auth Token, stores each message under `results/sms/`, and answers with empty TwiML (no reply). The number's "A message comes in" webhook was changed from Twilio's demo URL to `https://<domain>/sms`; voice was left unchanged. Test: a text from the tester's phone arrived and was stored within seconds; an unsigned probe was rejected (403).
- **Outbound SMS is blocked** until A2P 10DLC registration (brand + campaign, fees, carrier review). No brands or messaging services exist on the account. That gates any "text the user a summary" feature, and two-way AI texting via Agent Connect's SMS channel.
- **Coexistence:** voice and SMS webhooks are independent per-number settings, so one number can carry outbound AI calls, inbound callbacks and inbound SMS, as the issue expected.
- **For Phase 4** (`get_recent_sms`, `wait_for_code`): stored messages carry `messageSid`, `from`, `body` and media URLs, enough to build on. The inbound store holds personal data (one-time codes, phone numbers), which supports the issue's call for a separate auth scope.
- **Inbound texting features (built, offline-tested; not yet tried live):** `wait_for_code` (opt-in with `get_recent_sms`) polls `results/sms/` for a text that arrives after the tool call (or `since`), optionally filtered by sender, and returns only the extracted 4-8 digit code, its time and the masked sender; it waits at most 120 s. A text from a number we called within the callback window gets `relatedCallId` and shows up on that call's `get_call_outcome` as `texts`, next to `callbacks`. `list_inbound_messages` now mixes calls (`channel: "call"`) and texts (`channel: "sms"`); without `SPIKE_ENABLE_SMS_READ=1` a text shows only masked sender, time, length and `callback_for_call_id`. Still inbound only: nothing sends an SMS.

## Inbound call (issue #2 §3.6)

The number's "A call comes in" webhook was changed from Twilio's demo to `https://<domain>/twiml`.
First inbound test (38 s):

- **Agent behaviour:** ✅ "Hi, you've reached Phil's AI assistant. I can take a message for him." Asked one thing at a time (name, business, message).
- **Slow greeting:** the agent's "Hi" came a few seconds *after* the caller started talking. The inbound agent waits for the caller because Agent Connect's `welcomeInstruction` is channel-wide (it can't be on for inbound and off for outbound). Fix: the spike sends `session.commentary.append` itself on `session.started`, for inbound calls only.
- **Reply delay:** median ≈ 1.7 s over 4 replies, slower than outbound (0.3–0.9 s). Small sample.
- **Call ended early, by the test harness:** the tester signalled "call ended" in chat while still on the line, and the call was ended via the REST API mid-conversation. Not a carrier or phone issue.
- **Second inbound test (greet-first, 64 s):** ✅ greeted first, 0.7 s after connect ("Hi, you've reached an AI assistant taking messages for Phil. How can I help?"). Reply delay median ≈ 0.36 s, p90 ≈ 0.9 s over 7 replies. It took name, business, reason, callback and best time, one at a time. `completed`. The callee hung up 1.6 s after the agent's goodbye.
- **⚠️ Invented a phone number.** The caller said "the number I'm calling on"; the agent doesn't know the caller ID but read back **206-555-0138** (a fictional 555 number), and post-call analysis recorded it as the callback number. Fix: the inbound prompt now says it doesn't know the number and must never invent one, and the spike stores the real caller ID (`From` from Twilio's webhook) in the result. This is a hallucination risk to test for in any provider.
- **Minor:** re-asked "What's this regarding?" right after being told; the prompt now says not to re-ask.
- **Missed specifics:** the caller said "the appointment next week" and the agent didn't ask which day or time. The prompt now asks for the details Phil would need (day and time, or reference number).
- **Caller ID:** Twilio sends it (`From`) on every inbound webhook, or "anonymous" if hidden. The spike now passes it to the agent at session start (`session.instructions.append`), so "the number I'm calling from" is read back from real data. Hidden or missing caller ID means the agent asks for a number.
- **Third inbound test (caller ID + specifics, ~55 s):** ✅ greeted first; asked "What time is the appointment next week?" (got "Tuesday at 3 p.m."); for "this number right here" it **read back the real caller ID** and asked to confirm (checked against Twilio's `From`, no invented number). `session.instructions.append` was accepted with no GPT-Live error. `completed`; reply delay median ≈ 0.83 s, p90 ≈ 1.5 s.
- **Fourth inbound test (second tester, ~60 s):** took a reservation-style request as a message (name, organization, reason, number, time window). Extraction: `appointment_confirm`, "this Thursday" plus "any time after 4:37 p.m.", `message_complete: true`.
  - ❌ **Ignored the caller's question twice** ("When can I expect him to call me back?"); the prompt only told it to collect, not to answer. Fix: answer caller questions before the next question, honestly, with no invented commitments.
  - ⚠️ **Asked for a number when caller ID was available**; the caller recited the same number. Fix: offer the caller ID first ("Is the number you're calling from the best one?").
  - ⚠️ **Time-zone bug:** "this Thursday" was resolved to midnight *Pacific*, the server machine's zone. Set `SPIKE_TIMEZONE` (or `config.json` `principal.timezone`) to the user's zone.
- **Gap (still real):** nothing ends a call when the caller goes silent or leaves without a goodbye. Outbound calls have a 10-minute cap; inbound has none. Candidate fix: an idle timeout on caller silence (inbound only; outbound must tolerate holds).

## MCP end-to-end test

A separate Claude Code session loaded the spike's MCP server (`.mcp.json`) and drove a call with
`get_setup_status`, then `place_call` (a dry run, then `confirm: true` after the user's own yes in that
chat), then `get_call_outcome`.

- **Found a bug:** `place_call` failed unless `principal` was passed (the schema requires it, the tool
  said optional). Fixed by filling it from config, as the main server does.
- **Call:** waited for "Hello", asked, disclosed, clarified when the callee was vague. **But it
  accepted "we close at eight" and said goodbye without asking the opening time.** Analysis flagged
  it ("Opening time was not provided") yet still said `completed`. Fix (spike prompt only): before
  goodbye, check every part of the objective is answered and ask one short follow-up per missing
  part. **Likely applies to the shared `generic-prompt.md` (Retell) too.**
- Reply delay median ≈ 1.1 s over 4 replies.

## Callback test (outbound, then the "business" calls back)

1. **Outbound:** the tester played a business that couldn't answer ("I'm going to have to call you
   back"). Recorded `callback_needed` with the open item (open Sunday Dec 6? hours?).
   - ❌ The tester asked "What number should I call you on?" and the agent dodged: the job had no
     `callback_number`, so it rightly didn't invent one. **Fix:** the spike now uses its own Twilio
     number as the default callback number (`SPIKE_DEFAULT_CALLBACK=0` to disable), since callbacks
     to it reach the inbound agent.
2. **Callback** from the same phone, 40 s later: ✅ recognised from the spike's own records
   (`callback: true`, `relatedCallId` = the outbound call). Greeted "Thanks for calling back from
   Callwright Test Line about whether you're open this Sunday and your hours", confirmed the date,
   offered the caller ID as the callback number. Extraction: `is_callback: true`, open item marked
   answered ("open Sunday, December 6th, from 10 to 6"), and attached to the outbound call's
   `get_call_outcome.callbacks`.
   - **Changed later:** naming the business in the hello felt presumptuous, and caller ID can be
     shared or spoofed. Callbacks now open with the same neutral greeting as any inbound call, and
     the agent uses the context only after the caller says who they are or what it's about.
   - Minor: `message_complete: false` because no caller name was given; for callbacks,
     "open items answered" should count as complete.

## Texting live test (merged texting branch)

With `SPIKE_ENABLE_SMS_READ=1` for one server run only:
- `wait_for_code` timed out cleanly at 120 s when nothing was sent (SSE keep-alives held the MCP
  request open), and suggested asking the user whether to wait again.
- On retry it returned the code **8 s** after the text arrived, with the sender masked (`***1673`),
  the code only, and a "sensitive" note.
- The text was **linked to the earlier outbound call**, because the test call had dialed the same
  phone. That's correct by design (a business we called that texts back gets linked), but a one-time
  code from a number we also called gets linked too. Harmless; noted.
- `list_inbound_messages` showed it as `channel: "sms"` with the body. After restarting with SMS
  reading off, `get_recent_sms` and `wait_for_code` disappear and the body is hidden.

## Gap fixes and voicemail test (issue #2 test #4)

Fixed: inbound dead-air timeout (20 s) and a 10-min cap on every call; a "busy" message for a second
inbound call; outbound "completed" only when every part of the objective is answered; callbacks
count as complete once their open items are answered. Hang-up decisions now live in a pure,
unit-tested module (`src/endrules.mjs`).

**Voicemail:**
- First try (AMD `Enable`): Twilio flagged `machine_start` at 8.5 s, mid-greeting. The agent said a
  stray "Hi," and the spike hung up at 13 s, **before the beep**, because its rule only checked
  agent silence. No message was left.
- Fixes: AMD `DetectMessageEnd` (the signal arrives after the beep), and hang up only after the
  agent has spoken most of its message **and** both sides are quiet for 3 s (60 s cap).
- Retest: greeting played with the agent silent; `machine_end_beep` at 14.4 s; the agent left the
  full composed message (including the callback number, read digit by digit); the spike hung up at
  31.3 s. Outcome `voicemail`. ✅

## Test #2: interruption-heavy

The tester cut in on the opener, talked over replies, hesitated mid-sentence, and answered in parts.
- ✅ **Turn-taking:** yielded when cut in, and back-channelled ("Mm-hmm", "Yep") while the callee
  hesitated instead of barging in. This is the full-duplex benefit the spike was looking for.
- ✅ **Completeness check:** after "we open at 10" it asked "And what time do you close?", then read
  back "open next Sunday from 10 to 6". `completed`.
- Reply delay: median ≈ 0.32 s, p90 ≈ 1.5 s over 9 replies.
- ❌ **Never said it was an AI.** Cut off at "…open next Sunday," and the prompt-only recovery rule
  didn't fire for the rest of the call. **Fix:** a code-enforced backstop (`src/disclosure.mjs`). The
  server watches the agent's own transcript and, if "AI assistant" hasn't been said about 4 s after
  the conversation starts, sends one nudge to work it in at the next pause. **A disclosure that can be
  interrupted away needs enforcement outside the model; Retell should be checked for the same.**

**Retest with the disclosure backstop:** the callee cut in again before the disclosure; the server
nudged at 11.5 s, and the agent's next turn was "Oh, hi! Just to check, are you open next Sunday,
December 6th? I'm an AI assistant." Natural, and said once. ✅ It also asked for the opening time after
"we close at six" (`completed`; median reply ≈ 0.3 s).

**First delegated tool call:** at 45.1 s GPT-Live invoked `end_call` through the Responses delegate,
the first tool call in any test. Delegation works but is unreliable, so code-driven hang-up stays the
safety net. Relevant to the later mid-call tools spike.

## Decisions (maintainer, 2026-11-29)

- **English only.** Bilingual/Japanese is not a requirement; issue #2's test #6 is dropped.
- **No Retell A/B.** Released as an optional parallel provider; Retell stays the default.
- **Mid-call tool calling** (e.g. live calendar checks) → a later, separate spike.
- **No outbound texts for now** (not even replies like "reply 9 to confirm"). Every US text sent from a 10DLC number needs A2P registration, so it's deferred. Inbound SMS stays.
- **Dial policy:** the strict allowlist is replaced by a configurable policy. `allowlist` is the default for new installs; `confirm` dials any number in the allowed countries once the user confirms through their MCP client. Both have an hourly cap, a same-number cooldown and a premium-number block.
- **No calendar data loaded into calls.** Calendar cross-checks happen only after the call, in the
  MCP client, via `list_inbound_messages`.
- **International dialing:** the account allows low-risk numbers in 10 countries (US/CA, UK, DE, FR,
  AU, BR, IN, PH, IL, JP); high-risk/special numbers are off. Other countries need a Geo Permissions
  change. The spike also limits dialing to `SPIKE_ALLOWED_NUMBERS`.

## Future phase: rule-based call forwarding (not built)

Maintainer idea: forward an inbound call to Phil when it's urgent or something the AI can't handle.
Proposed concrete triggers: (1) the caller asks for Phil or a human; (2) the caller says it's urgent
or time-critical; (3) the caller needs a decision only Phil can make (confirm, pay, agree, share
private info) and won't settle for a message; (4) repeated misunderstanding after two tries.
Mechanism: not a tool (GPT-Live never delegates); the prompt has the agent say a fixed handoff line
("Let me try to connect you with Phil now"), and the spike detects it in the transcript, as with the
goodbye hang-up. It then redirects the call to `<Dial>` Phil's number, falling back to the agent to
take a message if there's no answer. Costs a second call leg; Phil's call screening may catch it
unless the forwarded caller ID is a saved contact.

## A/B against Retell: not run (decision)

The maintainer decided not to run a Retell A/B. GPT-Live is evaluated on its own merits from the
live tests above, and ships as an **optional, parallel provider**, not a Retell replacement. Retell
stays the default, and remains the choice for calls that need phone menus (DTMF).

## Open fixes (recorded 2026-11-30)

- **Voicemail message wording.** The voicemail message reuses the job's `request.summary` word for
  word, so it talks about the business in the third person: "I'm calling to ask whether **they're**
  open next Sunday, December 6th, and their hours that day" (owner test call, 2026-11-30), and
  "…whether the hotel's fitness center has a Peloton bike, **then ask** the model and the gym hours"
  (Hotel Theodore, 2026-11-30, where Grok's objective was written as instructions to the agent).
  Fix: build the voicemail line from `opening_ask` (already phrased to the listener) or have the
  agent rephrase the summary as a direct, second-person request, e.g. "I'm calling to ask whether
  you're open next Sunday, December 6th, and your hours that day."

## Accent experiment (2026-11-30): a prompt can't change GPT-Live's accent

Asked for "a natural, light British English accent" on UK (+44) calls (`SPIKE_LOCAL_ACCENT=1`).
On a test call to the owner's phone the voice (`marin`) stayed fully American; the model only
changed its vocabulary ("Brilliant, and what's the daily charge?"). Accent comes from the voice,
not the instructions. Turned off (removed from `fly.toml`); the code stays behind the flag.
A real UK accent needs a British-sounding voice, if GPT-Live offers one, or a different TTS.
