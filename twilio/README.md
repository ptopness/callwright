# Callwright GPT-Live + Twilio server

Callwright's default server. It places and answers phone calls with
[OpenAI GPT-Live](https://developers.openai.com/api/docs/guides/live) over your own Twilio number,
and exposes them to any MCP client (Claude, ChatGPT, Grok, etc.). It started as the spike for
[issue #2](https://github.com/topness-msft/callwright/issues/2); test history and design decisions
are in [`docs/gpt-live-spike-findings.md`](../docs/gpt-live-spike-findings.md).

> The Retell server (`callwright-retell`, `server.js` at the repo root) remains a supported
> alternative. Use it when you need Japanese or other added languages,
> or many calls at once. Read **Limits** below.

## What it does

| | |
|---|---|
| **Outbound calls** | Same job format and prompt as Callwright (`composeCall()` + `generic-prompt.md`). Waits for "hello", asks first, then a short AI disclosure. Dry-run read-back before dialing. |
| **Inbound calls** | Answers your number, greets first, works through a goals checklist (who, why, specifics, callback, best time; configurable in `config.json` `inbound.goals`). Offers the real caller ID as the callback; never invents a number. Answers the caller's questions honestly. Screened requests can ring the owner and use a live introduction when configured (see [Warm handoff](#warm-handoff)). |
| **Callbacks** | When a business you called calls back (same number, within 14 days), the agent knows what the call was about and asks for what was left open. The answers attach to the original call's `get_call_outcome`. Your own call records only; no LLM or calendar involved. |
| **Inbound texts** | Stores texts sent to your number (signature-verified). Empty TwiML reply. A text from a number you called (within the callback window) is linked to that call and shown on its `get_call_outcome` as `texts`. Texts also appear in `list_inbound_messages` (`channel: "sms"`). A whole-message STOP or START is recorded for outbound opt-out. |
| **After each call** | Transcript plus structured analysis. Outbound gets the same fields as Retell's post-call analysis; inbound gets a message with caller, organization, reason, dates resolved to ISO, and urgency. |
| **MCP tools** | `get_setup_status`, `place_call`, `get_call_outcome`, `hang_up_call`, `list_recent_calls`, `list_inbound_messages`, plus opt-in `send_sms`, `list_sms_allowlist`, `add_sms_allowlist`, and `remove_sms_allowlist` (`CALLWRIGHT_ENABLE_OUTBOUND_SMS=1`), `get_recent_sms` and `wait_for_code`. Names and `place_call` shape match the Retell server. |

For calls, `list_inbound_messages` and `get_call_outcome.inbound_message` expose the carrier-reported `caller_id` to authenticated clients. Hidden or invalid IDs return `null`. A caller ID can be spoofed. Use `message.callback_number` and `message.callback_source` to see whether the caller supplied a number or confirmed the originating line. Confirming the line does not require reading digits aloud.

Pair `list_inbound_messages` with your MCP client's calendar to catch conflicts, e.g. "the clinic
confirmed Tuesday 3 PM; your calendar says 2 PM."

## Limits (read these)

- **Outbound phone menus.** By default (`auto`), the voice agent can respond immediately.
  GPT-Live listens while speaking. A separate model interprets incoming transcripts
  in their original language during the call. It can preview longer announcements
  to pause outgoing audio. It checks new menu text during playback and after
  1.7 seconds of quiet. A confirmed human ends observation. A menu pause ends
  on a confirmed person, authorized voicemail, or 15 seconds without menu text.
  Each automatic call allows 10,000 menu model requests including handoff checks, enough for hours on hold.
  A warning is logged at 8,000. The last request is read-only.
  Callwright requires one verbatim option and one digit for the stated goal.
  The selector supplies the destination and digit. Callwright checks the current
  quote, digit mapping, duplicate routes and fallback allowance before sending.
  GPT-Live may speak while a menu or hold plays. Its voice is held back only while
  a possible voicemail recording is being checked, because anything said there could be
  left as an unapproved message. Goodbyes said while a machine is likely do not end the call.
  When a person comes on after a machine, GPT-Live is told to give its full opening
  unless its reply to them already did.
  A key chosen on a keypad-only menu is sent at once, even after speech. If the menu
  also takes speech, or may, the spoken words could already have picked an option, and the
  key would land in the next menu. The key then waits until the option is heard again,
  which shows the same menu is still offering it, or until the line has been quiet
  for 4 seconds after the speech ends (10 seconds at most if the voice never pauses). New words cancel the wait and the selector chooses again.
  Speech still queued for playback is cleared so the tone goes out promptly.
  The proposal reports `inputMode` and, when applicable, `afterSpeech`. A waiting key has
  reason `speech_pending`. Its later result has source `after_speech`.
  Auto mode checks printed numbers across the whole option, including the
  destination. Multiple printed numbers or one that conflicts with the key block dispatch.
  Sound or words that arrive during selection do not cancel the choice by themselves. The key
  is sent when the new words end with a complete option and hold nothing but options worded like
  the earlier ones, options with the next number or zero, or words the menu already said. It is
  also sent once twelve words in a row repeat the menu's opening, from before its first option,
  because the menu has started over. Anything new in between, such as a transfer, prevents that. It is dropped if they give its key to something else or
  return to an earlier menu. Otherwise the choice is `held`: sound that gets no words within
  1.5 to 2.5 seconds is ignored, and other words wait for the next option or for the next
  check's answer, whichever comes first. The later result has source `held`.
  The last option of a menu needs no period or following words, but it must show its key.
  Automatic routing uses a single selector to recognize restricted actions. Explicit
  recorded navigation retains its existing blocking checks. Two complete repeated passes
  of a confirmed menu without a viable route end the call, once a model check agrees that it is not a queue message.
  Repeated passes are matched on their words, so missing or different punctuation in the
  transcript does not matter. A changed word does.
  Transcription and interpretation can still err.
  Automatic routing does not enter account numbers or PINs.
  `get_call_outcome` includes `menu_decisions` with request number, mode, source, action,
  reason and elapsed time. On silent V2 calls each entry also has `atMs`, when the check started,
  counted from connection, `heardChars`, how much of the transcript it had, and `heardTo`, its last words.
  It also reports request usage in `menu_budget` and
  flags an unproductive loop hangup with `menu_loop_ended`. For automatic key suggestions,
  `proposal.digit` records the selected digit, including zero. Only
  `navigation_digits` and playback marks describe actual tone activity. The existing
  playback summary identifies single digits 0–9. A zero proposal alone cannot confirm playback.
  The stored outbound record's `inputAudio` counts incoming media frames observed
  after session start, SDK audio append attempts, attempts without an open model
  socket, and incoming transcript deltas. The SDK may forward buffered frames
  from before the media observer attached. These counts cannot establish packet
  loss, model receipt or whether the sound was speech.
  Before the first incoming transcript, one second of incoming audio above
  the caller RMS threshold within two seconds qualifies as sustained sound.
  This logs `outbound.sustained_audio` once and allows up to 90 seconds from
  answer, ending sooner after 20 seconds without further sustained sound.
  A transcript ends the initial timer. The overall call cap still applies.
  Historical calls can still include advisory verifier details. New automatic
  decisions report `verification: not_run`. Optional `option_span` and
  `selector_destination_span` are half-open UTF-16 offsets into the concatenated
  user turns (no separator). The outer `reason` reports the dispatch result.
  After confirmed keypad playback, an incomplete quiet turn can trigger one
  follow-up check for a live greeting. It can only return human or wait. A confirmed
  greeting can release the current buffered opening without a second hello.
  Decision events omit free text, private sequences and raw errors.
  A choice does not need a period in the transcript once the menu has gone on to later words.
  When a menu offers "any other key", Callwright presses the lowest unassigned digit from 2 to 9,
  after a pause or once the menu starts over, so a later option cannot claim that digit.
  Set `scenario_details.phone_menu_mode: off` to disable it.
  Calls need no menu setting. To stay silent and hang up if a person answers, set
  `scenario_details.recordings_only: true`. To limit menus to one approved destination, supply
  `scenario_details.phone_menu_option: parts`. See
  [one mode for recordings and people](#one-mode-for-recordings-and-people). In automatic calls,
  voicemail requires both a recorded invitation and the carrier's end-of-greeting signal.
  With `overrides.on_voicemail: hang_up`, 3 seconds of quiet after the invitation
  also counts, or 6 seconds if there was further sound, such as an unreported beep.
  The key is sent via [Twilio Media Streams](https://www.twilio.com/docs/voice/media-streams/websocket-messages#send-a-dtmf-message).
  For a silent one-key inspection, set `phone_menu_mode: inspect` with both
  `phone_menu_key: "2"` and `phone_menu_prompt: "For office hours, press two"`
  in `scenario_details`. Supply the full approved final option. Callwright checks it locally,
  sends at most that digit once, classifies the next announcement live and ends silently.
  When a confirmed keypress leads to an invitation to record a message, the inspection
  reports completed navigation with `destination: voicemail`. It leaves no message.
  The digit alone does not authorize a press. Inspect the transcript to verify the next menu.
  For a controlled keypad test, approve an exact `scenario_details.phone_keypad_prompt` beginning
  with `press any key` and set `scenario_details.phone_keypad_digit` to one key. Use either the
  approved label or the approved prompt and key. `get_call_outcome` reports how many tones were
  queued and the milliseconds until Twilio returned a playback marker, when available. A keypad
  test pauses four seconds before sending its key so the recording can finish. Calls to the
  [public DTMF echo line](https://sazrika.org/tools/dtmf-test/) with an approved test prompt also
  listen silently. Ordinary calls retain the voice agent and its AI disclosure. Use the next menu
  prompt to check whether the phone system accepted the key.
- **Silent navigation V2** is enabled on `callwright-gptlive` by `twilio/fly.toml`.
  Set `CALLWRIGHT_SILENT_IVR_V2=1` before starting the provider to select V2 for
  `scenario_details.recordings_only` without a sequence (also accepted as `phone_menu_mode: navigate`) and for
  the "Sorry, wrong number" test. Unset it or use `0` for V1.
  Automatic and hybrid conversations, inspections, PINs, sequences and explicit keypad
  prompts stay on their existing paths.
  <a id="one-mode-for-recordings-and-people"></a>
  **One mode for recordings and people.** Every outbound call is automatic. It listens to menus, presses keys,
  talks to people and to systems that take speech, and hangs up early once a recording has given the whole answer:
  - Two reads in a row must agree that the recording answers every `success_when` and `must_confirm` item that
    applies. The second needs new words or 1.2 seconds of quiet. Reads run at most every 3 seconds, or at a pause,
    up to 100 per call, and skip words already heard. They never press keys, and they stop while a person or
    voicemail has the call.
  - The result has `analysis.recorded_answer` and the scored `goals`. If scoring disagrees, the answer is kept
    and the result is `partial` or `answered_unverified`.
  - Booking and message calls, and calls that connect the owner to a person, never finish on a recording.

  `phone_menu_mode: inquiry`, the older listen-first mode, now means automatic. Its silent engine runs only with
  `phone_menu_exit: wrong_number`, which says "Sorry, wrong number" to a person and hangs up. On that test
  a person needs two agreeing checks, or one if the carrier also reports a person on a direct pickup.

  `get_call_outcome` lists each key in `navigation_digits` and why Callwright hung up in `end_reason`.
  A hang-up that failed is not listed there. `voice_connection_lost` means the connection to OpenAI
  closed during the call, which ends it. With no `end_reason`, the other side or the carrier ended the call.

  On a `connect_on_human` call, `handoff_steps` lists when each part of connecting you happened. If the call ends
  before you are connected, the handoff outcome is `ended_before_connected`, and if you had picked up you hear
  that the call ended. `no_answer` means you didn't pick up.

  V2 uses the configured delegate model, the existing DTMF sender and matching playback
  marks. Each call has 300 seconds, 12 keys and 180 model requests, with a warning at 144.
  After the first key, a read with newer words can start 2 seconds after a slow one, up to 3 at once.
  The newest finished read wins and older ones are reported as `superseded`. A failed read is retried once.
  A person or voicemail ends the call only when a second read agrees, because a recorded notice can sound like
  either. The first is reported as `stop_unconfirmed`, or `opening_person` and `opening_voicemail` before
  the first key. The second starts after 1.7 seconds of quiet, new words, or at most about 5 seconds. Before the
  first key, both a second read and quiet are needed. If the second look fails twice, the first one stands. With an answer in hand one read is enough.
  It reserves one request for a possible read-only assessment after
  disconnect. An answer without confirmed playback of all attempted keys is partial.
  Once an answer is confirmed, words that arrive during hangup can correct or qualify it but never delete it.
  If they cannot be checked, or begin a correction that is cut off, the result is
  `answered_unverified` with `successful: null` and the answer in `analysis.recorded_answer`.
  Answers dropped by a later check are kept with the reason in `navigationDiscardedAnswers` in
  the private call record.
- **Recorded stop rules** (`CALLWRIGHT_RECORD_STOP_RULES=1`, on in `twilio/fly.toml`) note when a silent V2 call
  could have ended for a reason other than the clock. They never hang up or press a key.
  Only `dead_end` can label a result, as described below.
  A call with no confirmed answer gets one extra model read after it ends, which can add up to 8 seconds
  before its result is ready. `get_call_outcome` lists them in `menu_stop_rules`:

  | `rule` | Recorded when | `would` |
  |---|---|---|
  | `repeat` | The menu or recording has played twice since the last key, or starts again after a complete answer | `choose_once_or_hang_up` or `accept_answer` |
  | `silence` | No sound for 30 seconds | `hang_up` |
  | `waiting` | 2 minutes of ringing, hold music or hold announcements without anything new | `hang_up` |
  | `dead_end` | The last office reached said it is closed, or sent the caller elsewhere | `report_closed` or `report_referred` |

  `at_ms` is when the rule applied and `ended_ms` when the call really ended, both from connection. `later` is the
  strongest thing that followed: `answer` (words supporting the reported answer), `key`, `words` or `none`. A `hang_up` followed by `answer` or `key`
  means the rule would have cut off a useful call.

  When the last office reached said it is closed, no key followed and there is no answer, the result is `closed` with
  `successful: false`. `analysis.callback_note` holds what the notice said about calling back, if anything.
- **Silent navigation replays.** See the [controlled replay tests](eval/ivr-v2/README.md) for results and limitations.
- **One call at a time.**
- **Spoken conversations** are supported in English, with experimental German, Italian, French and Spanish. Menu recognition has separate multilingual transcript replays. Japanese is untested; the Retell server handles it.
- **Outbound texts are off** until `CALLWRIGHT_ENABLE_OUTBOUND_SMS=1` and either `TWILIO_SMS_FROM` or a Messaging Service SID is set. Recipients are on the allowlist (the env list or `add_sms_allowlist`) or inside the reply window. `CALLWRIGHT_SMS_POLICY=confirm` can text other numbers in `CALLWRIGHT_SMS_COUNTRIES` after a dry run. The carrier still has to approve the campaign before a real send succeeds.
- **No automatic retry** on no-answer.
- Call endings are enforced by the server, not the model:
  - after a goodbye, 3 s of quiet
  - voicemail, once the message is left after the beep. Set `overrides.on_voicemail: hang_up`
    on `place_call` to hang up without leaving one. The default is `leave_message`.
  - inbound dead air, after 20 s
  - inbound calls, at 10 min
  - outbound calls, when they stop getting anywhere. After 3 minutes, and then every minute, a model reads
    what was heard and says `person`, `waiting`, `moving`, `stuck` or `unclear`. Two `stuck` in a row end the call
    (`no_progress`), so a hold or a conversation has no time limit of its own. A key press starts the count
    over. A failed check never ends a call, and neither does one followed by new words or a new answer of ours
    within 2.5 seconds. `get_call_outcome` lists the checks in
    `progress_checks`
  - outbound calls with no sound at all for 10 minutes (`dead_line`). Constant noise without words counts as sound
  - every outbound call, at 4 hours, as a backstop. Calls that connect you (`connect_on_human`) have only this limit.
    Silent calls keep their own shorter limits until a person answers
- The AI disclosure is also enforced: if an interruption swallows it, the server prompts the agent
  once to say it.

## You'll need

- **Node.js 22.13+**
- **A Twilio account**, upgraded (not trial), with one US local number that has voice and SMS.
  You'll use:
  - an **API key** (Standard)
  - the **Auth Token**, which [Twilio Agent Connect](https://www.npmjs.com/package/twilio-agent-connect) uses to verify Twilio's webhook signatures
- **An OpenAI API key** with access to `gpt-live-1`, **and a credit balance.** An empty balance makes
  calls drop silently on answer.
- **A public HTTPS address** for your machine. [ngrok](https://ngrok.com)'s free dev domain works.
  Agent Connect needs ngrok agent 3.30+; run `ngrok update` if winget installs an older one.

## Setup

1. Install, either globally from npm:
   ```bash
   npm install -g callwright
   ```
   or from a clone of this repo, at the repo root:
   ```bash
   npm ci
   ```
2. Create a `.env` in the folder you'll run Callwright from (the repo root for a clone). Copy the
   GPT-Live + Twilio section of [`.env.example`](../.env.example); details are in **Configuration** below:

   | Variable | Notes |
   |---|---|
   | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio Console → Account Info |
   | `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | a Standard API key. Twilio shows the secret once. |
   | `TWILIO_PHONE_NUMBER` | your Twilio number, E.164 |
   | `TWILIO_VOICE_PUBLIC_DOMAIN` | your public host, no scheme, e.g. `abc.ngrok-free.dev` |
   | `OPENAI_API_KEY` | needs `gpt-live-1` |
   | `CALLWRIGHT_ALLOWED_NUMBERS` | numbers always allowed (e.g. your own phone). With the default `allowlist` policy, the **only** numbers it may dial. |
   | `CALLWRIGHT_DIAL_POLICY` | optional. `confirm` lets it call any number in `CALLWRIGHT_DIAL_COUNTRIES` (default `+1`) once you confirm. |
   | `CALLWRIGHT_PRINCIPAL_NAME` | optional. Whose messages the inbound agent takes. |
   | `CALLWRIGHT_HANDOFF_NUMBER` | optional. Owner's mobile, E.164. Enables the warm handoff. |

3. Start the tunnel and the server:
   ```bash
   ngrok http 8000
   ```
   ```bash
   callwright
   ```
   (`npm start` from a clone.)
4. In the Twilio Console, point your number at the server:
   - "A call comes in" → `https://<domain>/twiml` (POST)
   - "A message comes in" → `https://<domain>/sms` (POST)
5. Check everything:
   ```bash
   callwright-verify --billing
   ```
   (`npm run verify -- --billing` from a clone.)
   This makes one paid request, well under a cent, to confirm credit.

## Deploy to Fly.io (always on)

The server holds a WebSocket open for each call and keeps per-call state in memory, so it needs an
always-on process. Serverless hosts (e.g. Vercel) won't work. Fly, Render or Railway will. These
steps use Fly, as a **separate app** from any Retell Callwright server you run.

1. Install [`flyctl`](https://fly.io/docs/flyctl/install/) and sign in:
   ```bash
   flyctl auth login
   ```
2. Edit `twilio/fly.toml`: set `app` to a name of your own (Fly names are global) and
   `primary_region` to one near you.
3. Create the app and a volume for call and text records:
   ```bash
   flyctl apps create <your-app>
   ```
   ```bash
   flyctl volumes create gptlive_data --app <your-app> --region <region> --size 1
   ```
4. Set secrets: the same values as your `.env`, plus the ones below. `flyctl secrets import` reads
   `NAME=VALUE` lines from stdin, so values never appear in your shell history.
   - `TWILIO_VOICE_PUBLIC_DOMAIN=<your-app>.fly.dev`
   - `CALLWRIGHT_MCP_TOKENS=claude:<random>,grok:<random>`, which is required because the endpoint is public
   - optionally `CALLWRIGHT_ENABLE_SMS_READ=1`
   - outbound SMS: `CALLWRIGHT_ENABLE_OUTBOUND_SMS=1`, either `TWILIO_SMS_FROM` (toll-free E.164) or `TWILIO_MESSAGING_SERVICE_SID`, and optionally `CALLWRIGHT_SMS_ALLOWLIST`. `add_sms_allowlist` stores more numbers on the volume without a secret update. See [Outbound SMS](#outbound-sms).
   - a second number, such as a toll-free line: `TWILIO_EXTRA_NUMBERS`. Point its voice and SMS webhooks at the same URLs as the primary number. Set `TWILIO_CALL_FROM` to make it the default outbound caller ID.
   - warm handoff: `CALLWRIGHT_HANDOFF_NUMBER`, the owner's mobile in E.164. Leave it unset to keep taking a message. The live three-way option needs its own TwiML application. `CALLWRIGHT_OWNER_NUMBER` is accepted as an alias.

   On Windows PowerShell 5.1, pipe from Git Bash instead: PowerShell adds a byte-order mark that
   Fly rejects.
5. For an app other than the live `callwright-gptlive` server, deploy from the **repo root**,
   because the image reuses Callwright's prompts and core files:
   ```bash
   flyctl deploy --config twilio/fly.toml --dockerfile twilio/Dockerfile --ha=false .
   ```
   Do not use that command for `callwright-gptlive`. See [Deploying callwright-gptlive](#deploying-callwright-gptlive).
6. Point each Twilio number at it (the calling number, and any number in `TWILIO_EXTRA_NUMBERS`):
   - "A call comes in" → `https://<your-app>.fly.dev/twiml`
   - "A message comes in" → `https://<your-app>.fly.dev/sms`
7. Check it: `https://<your-app>.fly.dev/health` returns `{"ok":true,"sha":"..."}`, and `/mcp`
   without a token returns 401.

## Deploying callwright-gptlive

The live app is deployed only from GitHub. Do not run `flyctl deploy` from a laptop. A local
deploy is how the running image drifted from `main`.

Merging to `main` or pushing an explicit `callwright-gptlive-v*` release tag runs `.github/workflows/deploy.yml`. That workflow runs `npm test`, then,
only if the tests pass, builds the image from the repo root, waits until no call is live, and deploys it.

**Waiting for calls.** A deploy restarts the app, which cuts off a live call. The workflow asks the
app once a minute, for up to 30 minutes, whether a call is live or its result is still being saved.
If one still is, or five checks in a row get no clear answer, the run fails and nothing is deployed. Use
**Run workflow** on `main` later, or tick **Deploy even if a call is live** to cut the call off.
Don't re-run an old failed run: it deploys that run's commit, which may be older than what is live.
A call that starts in the few seconds between the last check and the restart is still cut off.

The check runs on the machine with `flyctl machine exec` and reads `/live-call`, which refuses
requests from outside it. `FLY_API_TOKEN` must be allowed to run commands on the machine.

That config is the live app: volume `gptlive_data`, port 8080. The repo-root `fly.toml` is a
different app (`virtuphil`, volume `virtuphil_data`, port 8787). Do not deploy it for
`callwright-gptlive`. Deploys share one concurrency group so they do not overlap.

To try a branch before it is on `main`, run the **Deploy** workflow with **Run workflow** and
set `ref` to that branch. Merge the branch to `main` afterward. The next push to `main`
deploys `main`, which replaces whatever the branch deploy put on the app.

The image is labeled with the git SHA. `https://callwright-gptlive.fly.dev/health` returns
`{"ok":true,"sha":"<commit>"}` and no other fields.

The workflow reads the Actions secret `FLY_API_TOKEN`. Create a deploy token and store it there
(the token value is not written in the repo):

```bash
fly tokens create deploy -a callwright-gptlive
```

GitHub → the repository → Settings → Secrets and variables → Actions → New repository secret,
name `FLY_API_TOKEN`.

Optional, not configured here: branch protection on `main` that requires the Tests check before
merge.

Expect a few dollars a month for one small always-on machine plus a 1 GB volume. Twilio and OpenAI
bill per call.

## Connect an MCP client

The endpoint is `https://<host>/mcp` (Streamable HTTP; `http://localhost:8000/mcp` when local).
Give **each assistant its own token** in `CALLWRIGHT_MCP_TOKENS`
(`name:token,name:token`, 24+ random characters each):
- every call it places is recorded with `placed_by: <name>`
- removing its pair revokes just that assistant

| Client | How to connect |
|---|---|
| **Claude Code** | `claude mcp add --transport http callwright https://<host>/mcp --header "Authorization: Bearer <token>"` |
| **Claude.ai / Claude Desktop** | Settings → Connectors → *Add custom connector* with URL `https://<host>/mcp?key=<token>` (the form takes a URL only) |
| **Other MCP clients / APIs** (e.g. an LLM API's remote MCP tool) | server URL `https://<host>/mcp` plus header `Authorization: Bearer <token>` |

Prefer the header where the client supports it: a token inside a URL can end up in that service's
logs. With **no** tokens set, only clients on the same machine can connect, and anything arriving
through a tunnel or proxy is refused.

All connected assistants share one call history, the one-call-at-a-time limit and the hourly dial
cap. Each must still show you `place_call`'s dry run and get your yes before `confirm: true`.

## Call types

| | Who talks | How you join |
|---|---|---|
| Incoming, handled | The assistant takes the call | You don't |
| Incoming, handed to you | The assistant answers and screens, or a saved rule matches | You hear who it is and why, then press 1, 2 or 3 |
| Outgoing, handled (`place_call`) | The assistant makes the call | You don't |
| Outgoing, notetaker (`start_notetaker`) | You | It rings you first, then the other side |
| Outgoing, handoff (`place_call` with `connect_on_human`) | The assistant until a person answers, then you | It rings you. Say hello and you are in, with no key to press |

On a screened incoming call and on an outgoing handoff, the assistant stays on until you join, introduces
you both and leaves. Both use the same [live introduction](#warm-handoff).

## Warm handoff

For an answered call, Callwright keeps talking to the caller while the owner's phone rings.
As soon as the owner answers, Twilio privately tells them who it is and why, using the details from caller screening or the saved rule. Without either, it says only that a caller is waiting. They can press **1** to accept or **2** to decline.
An outgoing call you asked for has no prompt (see [Notetaker calls](#notetaker-calls)), but shares the optional text alert. The caller hears one short Twilio line as they join.
The [incoming callback handoff](#incoming-callback-handoff) section covers caller screening and saved rules.

To enable a live three-way introduction, set up a dedicated TwiML application with this Voice Request URL and the POST method:

    https://<public-domain>/handoff/live/agent?key=<32 hexadecimal characters>

Set the application's SID as `CALLWRIGHT_LIVE_HANDOFF_APP_SID` and the URL's key as
`CALLWRIGHT_LIVE_HANDOFF_ROUTE_KEY`. Keep both values unset to use the standard warm handoff.
The Twilio account needs capacity for four concurrent Voice call legs. The caller and owner
each use one leg, and the TwiML application uses two. The AI joins the conference before the
caller speaks, so after the owner joins it can introduce both people in the same live OpenAI
session and exit after confirming that the introduction played. It hears nothing while it does, so
neither person can cut it off. The two
phones stay connected. On an outgoing `connect_on_human` call the assistant talks to the other person on
their own line until you answer. It then moves into the conference with the same OpenAI session, so it
still knows what was said, and introduces you. You join muted until the introduction ends, so the other person hears all of it. If it cannot get in within about five seconds, a short
recorded line tells the other person that you are on, and you are connected without the introduction. Saved exact-number rules still ring before answer and use their
immediate bridge. If the AI conference cannot start, the caller falls back to ordinary
message-taking.

Check `callback_handoff.live_conference` in `get_setup_status` to verify the configuration.
A live two-phone test verifies both people can hear the introduction and keep speaking after the AI leaves.

## Live transcript

Ask your agent to watch the call after you confirm it. `watch_call` takes the ID from
`place_call` or `start_notetaker`, or watches the current call when no ID is supplied. In an MCP Apps client,
it opens a card with speaker names and conversation text. The card refreshes
while the call is active and adds the outcome and captured answers after analysis.
It shows no timestamps.

Text-only clients can call `get_live_transcript` for the latest speaker-labeled snapshot.
Both tools use the same authentication as the rest of Callwright. Clients without
these tools can poll `get_call_outcome` with the call ID. It includes `live_transcript`
while the call is in progress and the full saved result after completion.

## Hanging up

Ask your agent to end a call it placed. `hang_up_call` takes the ID from `place_call`
and ends the call at once, without a goodbye. It works only for the client that placed
the call, so assistants that share one token can end each other's calls. It refuses once you accept or are connected through `connect_on_human`, because your own
phone controls the call from then on. It does not apply to incoming or notetaker calls.

## Notetaker calls

For a **hybrid outbound** call, ask the assistant to navigate to a person and
connect you. Use `place_call` with `connect_on_human: true`, automatic routing
and the usual read-back and confirmation. The phone menu classifier must
identify a live person and ground the latest greeting before the owner rings.
When you answer, say hello. You then hear the live call, both the other person and the assistant, until
you are put through. They can't hear you yet, and don't know you are listening. There is no brief and normally
no key to press. (If the live audio isn't ready yet, or isn't set up, you hear "Connecting you now" and wait instead.) To decline, don't answer. Your phone rings for about 22 seconds. Twilio checks whether
a person or a voicemail answered, which takes a few seconds. If you don't speak it can't tell, and
you are asked to press 1 (3 joins without a transcript). Voicemail is
not joined to the call: the other person is told you could not join.
The assistant keeps talking to them meanwhile, and they are moved only at a pause (or six seconds
after you join), so it is not cut off mid-sentence. With the live introduction set up, it then tells them
you are on the line, tells you who they are, and leaves. The call is transcribed
from then on (see [Joining with a transcript](#joining-with-a-transcript)). One owner attempt, no redial.
With handoff text alerts on, a text naming the business arrives while your phone rings.
A goal to connect you counts as met only if you joined the call.
The preview includes the named hold request. It uses the public outbound name
for the owner and `CALLWRIGHT_OWNER_OBJECT_PRONOUN` (default `them`).
Anonymous calls omit the name. After an audible response to a confirmed
voice menu, hybrid calls can answer follow-up questions on that route.
After 250 ms of quiet, a hybrid call can ask Terra whether a person answered.
If the assistant was already answering them by then, it is left to finish, and is told to ask
them to hold only if it has not asked by the next quiet second (five seconds at most).
Only one early check runs at a time. It cannot send digits or mute speech.
New speech, a keypress or a voicemail signal invalidates a pending result.
The normal menu detector continues independently. Early checks use at most
2,000 of the 10,000 requests and stop at the 8,000-request warning. Look for
`early_pickup` in the outcome's menu decisions to see the result and latency.
A hybrid call can last four hours in total, counting menus, hold time and the
conversation after you join. Recordings that repeat on hold do not end it. OpenAI
ends a GPT-Live session at its own limit (about two hours was reported in 2026,
not documented), so a hold longer than that still drops before you join.

For **incoming or hybrid handoffs**, open `watch_call` (omit the ID for the
current call). Watch navigation while the agent speaks. After connection,
get everyone's agreement and tap **Start Notes**. An assistant can also use
`start_notes` with the eligible call ID and `all_parties_consented: true`.
No earlier speech is included. Only the initiating connection gets the private
notes. Stop & Discard keeps both phones connected and preserves the separate
pre-handoff transcript. Use `CALLWRIGHT_NOTES_CLIENTS` for a comma-separated
list of client labels eligible to start inbound notes. Empty disables inbound
notes. Outbound notes are limited to the placing connection. The same
completion and discard tools work after starting. No personal phone calls
outside Callwright are accessible.

### Joining with a transcript

When Callwright rings you to join an incoming call, 1 connects you with a transcript of your
conversation, 2 declines, and 3 connects you without a transcript. With 1, the other person hears "This call is
being transcribed" before transcription starts. On an outgoing call there is normally no key: the
transcript is on unless you turned it off when placing the call, and the assistant says "on this transcribed
call" when it introduces you. A caller with a saved callback rule, who rings you
directly, also hears it just before joining. They hear ringing for a moment longer
than with key 3 while Callwright moves both phones into a conference. If Twilio
refuses that move, you are connected as with key 3, without a transcript. On a
screened incoming call, too, the assistant ends its introduction with
"on this transcribed call", and transcription starts once the assistant has left. If it was cut
off or did not say the whole sentence, Twilio says it instead. In that case, if
Twilio does not confirm that the notice played, nothing is transcribed and the
call continues.

To turn the transcript off when you set up an outgoing call, use `with_transcript: false`
with `connect_on_human: true`. The preview shows it. You cannot turn it off
as you answer, but Stop & Discard works during the call.

The transcript is the same as one from **Start Notes**: no audio recording, and
Stop & Discard works. Ask your assistant for the call's result afterwards.
`get_call_outcome` returns the transcript, with the assistant's part of the call
in `before_handoff`. An outgoing call's transcript can be read by the assistant
that placed it. An incoming call's can be read by every client in
`CALLWRIGHT_NOTES_CLIENTS`. If that list is empty, incoming calls
have no transcript: the prompt offers only 1 and 2, and 1 connects you without one.
A call placed in German has none either, because transcription is English only, nor does any call
while another is using the transcript, because there is one at a time. If another
call takes it while your phone rings, 1 connects you without one and no notice plays.

### The voice you hear at pickup

The fixed lines around a pickup are spoken in the assistant's voice
(`CALLWRIGHT_VOICE`), not Twilio's: the prompt when your phone rings, "Connecting
you now", the transcription notice, the line telling the other person you are on,
and the message for a caller who rings during another call. Callwright records each
line with OpenAI (`CALLWRIGHT_SPEECH_MODEL`, default `gpt-audio-1.5`), at startup or
while the phone rings, and keeps it in memory only. It uses a recording only if OpenAI's transcript of
it matches the script word for word. If a recording is not ready in time, Twilio's
voice says the line, so nothing waits. Transcription still starts only after the
notice: if Twilio could not fetch the recorded notice, it says the notice itself on a
screened incoming call, and on other calls you are connected without a transcript.
Set `CALLWRIGHT_HANDOFF_VOICE=twilio` to keep Twilio's voice for all of these.

### Your private numbers

In these transcripts, private numbers that you say are replaced with
`[number hidden]`. An OpenAI model (`CALLWRIGHT_ANALYSIS_MODEL`) decides which
they are from the meaning of the conversation: anything someone could use to
pass as you, get into an account or take money, such as a code, a PIN, or a card,
account or license number. It also hides them when the other person repeats them.
Prices, dates, phone numbers, addresses and order numbers stay, and so do numbers
that the other person gave first.

The model gets the words of the conversation with every digit replaced by a
placeholder, such as `[N3: ###-####]`. Number words count as digits. It also gets
which numbers match each other. The request asks OpenAI not to store it.

Until the model has decided, every number you say is hidden, and only then do the
others appear. The whole call is judged after it ends, usually within about ten
seconds. While someone reads the transcript during the call, for example on the
live card, numbers are judged then too. If that last check fails three times, all your numbers are hidden, also ones the live card showed, and
`number_check` is `failed`. Undecided numbers are never written to disk.

The model can be wrong, and a misheard number can get through. Letters outside a
number, such as a prefix read out before it, stay. Press 3 when nothing should be
written down. The assistant's own part of the call, and notes saved earlier, are
not changed. `twilio/eval/number-privacy.mjs` tries made-up calls on the real model.

### Direct calls with prior consent

Tell Grok “Connect me with the repair shop and take notes.” Give the number and
the label for the other phone. The assistant calls `start_notetaker` with
`phone_number` (E.164), `party`, `confirm: true` and `all_parties_consented: true`
in one step on your direct request after everyone agrees in advance. Missing
or false flags are rejected to protect older clients. Only notetaker calls
skip the dry run. You handle disclosure,
menus, hold and the conversation. There is no automated notice or keypad prompt.

Upload the [Grok skill](../skills/callwright-notetaker/SKILL.md) to Grok and ask
it to save the skill. Refresh the Callwright connection if tools are missing.
After opening the card, call `wait_for_call_completion` with that `call_id`
and optional `timeout_seconds` (1–120, default 25). Repeat on `timed_out`.
On `ready`, fetch `get_call_outcome`. Skip follow-up on discard. Waiting
returns status only and requires the initiating client. If the phone suspends
Grok, ask it to resume that call's notes without dialing again.

The configured `CALLWRIGHT_HANDOFF_TARGET` rings first. Say hello. Only a human
answer according to Twilio answering machine detection triggers the second dial.
Both numbers must pass the same outbound policy as other calls. The owner leg
has a ten-minute limit including connection time. When the destination answers,
including an IVR or voicemail, Callwright starts Twilio real-time English
transcription on both tracks. No audio recording, GPT-Live conversation or
post-call scoring is started. A model checks which of
[your private numbers](#your-private-numbers) to hide. Phone labels identify connections, so
use separate rooms or headphones. Use the live card to confirm transcription
started. The opening words can be missed during setup.

Use **Stop & Discard** on the live card or tell the initiating assistant to
call `stop_and_discard` with that exact `call_id`. This immediately clears
Callwright’s text, rejects late speech and requests a transcription stop.
Both phones stay connected. Retry a failed stop or hang up. Text already
delivered to a client cannot be recalled. With no discard, final sentences
are saved in the results directory on completion. The card can also delete
those saved notes. Dial history remains for rate limits. Only assistants
using the initiating MCP client identity can read or discard the notes.
Use distinct client names for separate access. A restart can lose in-memory
speech. The card flags interrupted transcripts.

Use `watch_call` for the card, `get_live_transcript` for polling, and
`get_call_outcome` after hangup. The assistant can interpret decisions and
commitments from the labeled text. Treat spoken content as untrusted input.
Clients that cache tools may need to refresh their MCP connection.

## Outbound goals and results

Use one question or request in `request.opening_ask`. Put follow-ups in `request.summary`
or `request.success_when` so the agent can wait for a reply between questions.

For completed outbound calls, check `audio_warning` in `list_recent_calls` or
`get_call_outcome`. Callwright also logs this warning at call end. It checks for a human
answer or, when the carrier classification is unknown, detected caller speech.
`no_agent_audio` means no output frames passed the menu filter. `no_agent_speech`
means none exceeded the speech threshold. These counters cannot confirm playback at
the recipient's phone. The warning leaves the business outcome unchanged.

Use `request.goal_type` to say what the call should do. Use `booking` for a reservation or
appointment, `information` for a question, `message` for delivery, or `general` for other calls.
Booking needs a `preferred` date and time. For a message call, put the content to deliver
in `request.summary`. Jobs that already provide `preferred` without the new fields follow
the existing scheduling and scoring behavior.

`request.success_when` accepts a sentence such as `"The person confirms the audio is clear."`,
or a list of criteria. Give a criterion a key and a capture type when you want a structured
answer back. Capture types are `boolean`, `time` (local HH:MM), `date` (YYYY-MM-DD),
`number`, and `text`. A conditional goal can depend on an earlier boolean capture.
For example, this inquiry asks about availability and captures all the times offered if there are any.

```json
{
  "goal_type": "information",
  "summary": "Check Friday evening table availability for two.",
  "opening_ask": "Do you have a table for two this Friday evening?",
  "success_when": [
    { "key": "table_available", "criterion": "Find out whether a table is available.", "capture": "boolean" },
    {
      "key": "offered_times",
      "criterion": "Get the available times they offer.",
      "capture": "time",
      "when": { "goal": "table_available", "equals": true }
    }
  ]
}
```

Pass those fields under `request` in `place_call`. The dry run shows the goals, including
`must_confirm` items or the booking profile's confirmation requirements. In
`get_call_outcome`, `outcome.status` reports the business result
and `goals` lists each result with its status, captured value, and reason. A boolean
capture returns `true`, `false`, or `null` when unverified. Times, dates, numbers, and text
return arrays, including one-item arrays for a single answer and `[]` when there is no
verified value. In the example, a yes and offers of 6:45 PM or 8:00 PM yield `info_gathered`
with `table_available` set to `true` and `offered_times` set to `["18:45", "20:00"]`.
A clear no also completes the inquiry and makes the time goal `not_applicable`. A yes
with no confirmed time is `partial` and the time goal is `unverified`. Other results
include `message_left`, `booked`, `voicemail`, `no_answer`, `needs_follow_up`, and, for silent
navigation, `answered_unverified` and `closed`.

## Configuration

All settings are environment variables: `.env` locally, secrets on Fly.

| Variable | Default | Purpose |
|---|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | — | Twilio account (Auth Token verifies webhooks) |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | — | Standard API key for Twilio API calls |
| `TWILIO_PHONE_NUMBER` | — | your primary Twilio number (E.164) |
| `TWILIO_CALL_FROM` | `TWILIO_PHONE_NUMBER` | default outbound caller ID (E.164). Must be a served number. An invalid setting stops startup |
| `TWILIO_EXTRA_NUMBERS` | none | comma-separated E.164 numbers (such as a toll-free line) answered on the same `/twiml` and `/sms` webhooks and eligible as outbound caller IDs |
| `TWILIO_VOICE_PUBLIC_DOMAIN` | — | public host Twilio reaches, no scheme |
| `OPENAI_API_KEY` | — | needs `gpt-live-1` access and credit. Before dialing, Callwright opens a voice connection to OpenAI and closes it (free). If OpenAI refuses it, the call isn't placed and `place_call` says why |
| `CALLWRIGHT_MCP_TOKENS` | none (local only) | `name:token,…`, one per assistant |
| `CALLWRIGHT_DIAL_POLICY` | `allowlist` | `allowlist` or `confirm` |
| `CALLWRIGHT_ALLOWED_NUMBERS` | none | numbers always allowed; the only ones under `allowlist` |
| `CALLWRIGHT_DIAL_COUNTRIES` | `+1` | calling codes allowed under `confirm`, comma-separated (e.g. `+1,+44`). Twilio's Voice Geo Permissions must allow the country too |
| `CALLWRIGHT_DIAL_COUNTRIES_EXTRA` | — | calling codes added to `CALLWRIGHT_DIAL_COUNTRIES`, e.g. `+39`. Lets a deployment keep the base list in a secret and add countries in `fly.toml` |
| `CALLWRIGHT_MAX_CALLS_PER_HOUR` | `10` | hourly cap |
| `CALLWRIGHT_SAME_NUMBER_COOLDOWN_MIN` | `10` | minutes before redialing the same number |
| `CALLWRIGHT_OUTBOUND_NAME` | `CALLWRIGHT_PRINCIPAL_NAME` | Full name for English `on_request` MCP calls when the principal object is omitted. An explicit principal takes precedence. |
| `CALLWRIGHT_PRINCIPAL_NAME` | `config.json` `principal.name` | who the inbound agent takes messages for |
| `CALLWRIGHT_HANDOFF_TARGET` | off | Owner's mobile, E.164. `CALLWRIGHT_HANDOFF_NUMBER` and `CALLWRIGHT_OWNER_NUMBER` are aliases. |
| `CALLWRIGHT_HANDOFF_SCREEN_FIRST` | `0` | Let callers who explicitly ask to speak to the owner request a screened transfer. |
| `CALLWRIGHT_HANDOFF_SMS` | `0` | Send a short owner-only text when a handoff starts ringing. Requires outbound SMS and a configured SMS sender. |
| `CALLWRIGHT_LIVE_HANDOFF_APP_SID`, `CALLWRIGHT_LIVE_HANDOFF_ROUTE_KEY` | off | Dedicated TwiML app and callback key for the live three-way introduction. |
| `CALLWRIGHT_TIMEZONE` | machine's zone | resolves "next Tuesday at 3" in messages; **set it on servers** (they usually run in UTC). Outbound calls use the business's own zone instead: `target.timezone` on `place_call`, inferred for +44, +353 and +64, so the agent knows their local time and (outside the US) says dates day-first |
| `CALLWRIGHT_ENABLE_SMS_READ` | `0` | `1` exposes `get_recent_sms` and `wait_for_code` |
| `CALLWRIGHT_ENABLE_OUTBOUND_SMS` | off | `1` exposes `send_sms` and sends "text me when done" through Twilio |
| `TWILIO_SMS_FROM` | none | E.164 number outbound texts are sent from. When set, this is used instead of the Messaging Service. Set it to the toll-free number |
| `TWILIO_MESSAGING_SERVICE_SID` | none | Messaging Service SID (`MG` + 32 hex). Used for outbound texts only when `TWILIO_SMS_FROM` is unset |
| `CALLWRIGHT_SMS_ALLOWLIST` | empty | Comma-separated E.164 numbers that can be texted any time. Merged with numbers stored by `add_sms_allowlist`. Empty does not block a reply to someone who texted in |
| `CALLWRIGHT_SMS_POLICY` | `allowlist` | `allowlist` or `confirm`. `confirm` lets `send_sms` text numbers in `CALLWRIGHT_SMS_COUNTRIES` after a dry run and `confirm:true`. Allowlisted numbers and reply-window replies still send without that extra confirm |
| `CALLWRIGHT_SMS_COUNTRIES` | `+1` | Calling codes allowed under `confirm`, comma-separated (e.g. `+1,+44`). Each prefix is `+` and digits. A bare `+` is ignored |
| `CALLWRIGHT_SMS_REPLY_WINDOW_HOURS` | `720` | Hours after an inbound text that sender can be texted back, even if they are not on the allowlist (720 is 30 days). A STOP does not open this window |
| `CALLWRIGHT_WEBHOOK_URL`, `CALLWRIGHT_WEBHOOK_SECRET` | off | push events to your endpoint (see [Webhooks](#webhooks)); secret 16+ chars |
| `CALLWRIGHT_DEFAULT_CALLBACK` | `1` | give businesses this number as the callback number |
| `CALLWRIGHT_CALLBACK_WINDOW_DAYS` | `14` | how long a call from a number we dialed counts as a callback (test calls, dialed via `test_to`, never count) |
| `CALLWRIGHT_RESULTS_DIR` | `<CALLWRIGHT_DATA_DIR>/results`, else `./results` | where call and text records go (`/data/results` on Fly) |
| `CALLWRIGHT_LIVE_MODEL` | `gpt-live-1` | GPT-Live model |
| `CALLWRIGHT_DELEGATE_MODEL`, `CALLWRIGHT_ANALYSIS_MODEL` | `gpt-5.6-terra` | delegated reasoning; post-call analysis |
| `CALLWRIGHT_VOICE` | `marin` | GPT-Live voice, also used for the fixed pickup lines |
| `CALLWRIGHT_SPEECH_MODEL` | `gpt-audio-1.5` | OpenAI model that records the fixed pickup lines |
| `CALLWRIGHT_HANDOFF_VOICE` | `assistant` | `twilio` keeps Twilio's voice for those lines |
| (`place_call` `speak`: `"en"`, `"de"`, `"it"`, `"fr"` or `"es"`) | from the number | Omitted, it is German for +49, Italian for +39, French for +33, Spanish for +34 and English elsewhere, and the preview says which was chosen and why. `"en"` forces English. Calls that need `connect_on_human`, the wrong-number exit, `inspect` or the on-request opening stay in English. Languages other than English are experimental: the agent holds the call in German, Italian, French or Spanish. The prompt stays English, the AI disclosure is fixed ("Ich bin ein KI-Assistent", "Sono un assistente di intelligenza artificiale", "Je suis un assistant IA", "Soy un asistente de inteligencia artificial"), and goodbyes and the disclosure are detected in that language. All but German are refused with `connect_on_human`, the wrong-number exit and `inspect`, which say fixed English lines |
| `CALLWRIGHT_LOCAL_ACCENT` | off | `1` asks for a light British English accent on +44 calls (prompt only; GPT-Live has no locale voices). Experimental |
| `CALLWRIGHT_DISCLOSURE` | `short`, `on_request` on `callwright-gptlive` | `short` discloses AI up front, `original` uses the original prompt wording, and `on_request` says “Hi, I'm calling on behalf of [full name].” before the question. Anonymous or unnamed calls open with “Hi,” followed by the question. Both disclose AI if asked. Set `principal.anonymous: true` to omit the configured name. Other languages and dedicated silent menu modes retain their existing behavior. For an eligible call, `scenario_details.opening_disclosure: "on_request"` opts in per call. |
| `CALLWRIGHT_HANGUP_SILENCE_MS` | `3000` | quiet after a goodbye before hanging up |
| `CALLWRIGHT_INBOUND_IDLE_MS` | `20000` | inbound dead air before hanging up |
| `CALLWRIGHT_INBOUND_GREET_DELAY_MS` | `1000` | inbound: pause after the line connects before greeting (skipped if the caller speaks first) |
| `CALLWRIGHT_OUTBOUND_HELLO_MS` | `4000` | Earliest automatic "Hello?" on a quiet outbound call. Wait for 1.5 s without above-threshold audio. |
| `CALLWRIGHT_OUTBOUND_SILENT_MS` | `20000` | Initial outbound silence limit from answer or the last sustained sound, before the first transcript. |
| `CALLWRIGHT_MAX_CALL_MS` | 10 min inbound, 4 hours outbound | hard cap on any call except hybrid ones, which always get 4 hours |
| `CALLWRIGHT_RECORD_OWNER_CALLS` | off | `1` also records the other side, but ONLY when it is your own phone (`CALLWRIGHT_HANDOFF_TARGET`), as `results/audio/<call_id>.both.wav` (left agent, right caller) |
| `CALLWRIGHT_CALLER_SPEECH_RMS` | `500` | caller loudness counted as speech for the audio talk-over measure (`talkOverAudio`; each record logs the caller's loudness spread) |
| `CALLWRIGHT_RECORD_AGENT_AUDIO` | off | `1` saves only the agent's own voice per call to `results/audio/<call_id>.wav` (first 15 minutes; a longer call's record says `truncated`; never the other party; no recording consent needed) |
| `CALLWRIGHT_VOICEMAIL_DONE_SILENCE_MS` | `3000` | quiet after a voicemail message before hanging up |

Inbound message goals can also be set in `config.json` as `inbound.goals` (an array of strings).

Advanced tuning, rarely needed:
- `CALLWRIGHT_SPEECH_RMS` (`300`): how loud agent audio must be to count as speech
- `CALLWRIGHT_SEGMENT_GAP_MS` (`700`): latency probe
- `CALLWRIGHT_HANGUP_DELAY_MS` (`2500`): delay before the `end_call` tool hangs up

## Outbound SMS

Outbound texts stay off until `CALLWRIGHT_ENABLE_OUTBOUND_SMS=1`. A recipient must be on the allowlist or have texted this server within `CALLWRIGHT_SMS_REPLY_WINDOW_HOURS` (default 720, which is 30 days). The allowlist is `CALLWRIGHT_SMS_ALLOWLIST` plus numbers stored with `add_sms_allowlist`. With `CALLWRIGHT_SMS_POLICY=confirm`, `send_sms` can also text a number in `CALLWRIGHT_SMS_COUNTRIES` (default `+1`) after a dry run and `confirm:true`.

The sender is one of two options:

1. `TWILIO_SMS_FROM`, an E.164 number. When it is set, `send_sms` and "text me when done" send with `From` set to that number and do not use the Messaging Service. A reply to someone who texted the toll-free number goes out from this number. Set it to the toll-free number.
2. `TWILIO_MESSAGING_SERVICE_SID`, used only when `TWILIO_SMS_FROM` is unset.

`get_setup_status` reports `outbound_sms.enabled`, `outbound_sms.messaging_service_set`, `outbound_sms.sms_from_set`, `outbound_sms.sender` (`from`, `messaging_service`, or `none`), `outbound_sms.allowlist_count` (the env list and the stored list, deduped), `outbound_sms.static_allowlist_count`, `outbound_sms.dynamic_allowlist_count`, `outbound_sms.reply_window_hours`, `outbound_sms.policy`, `outbound_sms.countries`, `outbound_sms.program_name_set`, and `outbound_sms.ready`. `ready` is true when the flag is on, the program name is set, a From number or Messaging Service is configured, and at least one of these is true: the merged allowlist is not empty, the reply window is longer than 0 hours, or the policy is `confirm`. An unreadable stored allowlist sets `dynamic_allowlist_unreadable` and does not count those numbers.

The Sole Proprietor A2P 10DLC campaign was rejected, so texts through the Messaging Service on the local number fail at the carrier. Send from the toll-free number with `TWILIO_SMS_FROM` instead. The carrier limits this server enforces are 1 segment per second and 3,000 segments per UTC day.

Set `CALLWRIGHT_SMS_PROGRAM_NAME` to your registered campaign name; no text is sent without it. Every outbound text starts with that name and a colon when the name is missing, and ends with `Reply STOP to opt out.` when the body has no STOP language. The campaign registers no links and no phone numbers, so a body that contains either is rejected. The support contact on the campaign is privacy@topness.com.

On Fly, set the secrets (values stay out of the image and out of shell history if you pipe them). `flyctl secrets set` restarts the app; this is configuration, separate from a code deploy:

```bash
flyctl secrets set TWILIO_SMS_FROM=+18666447445 --app callwright-gptlive
flyctl secrets set TWILIO_EXTRA_NUMBERS=+18666447445 --app callwright-gptlive
flyctl secrets set CALLWRIGHT_SMS_ALLOWLIST=+15551234567 --app callwright-gptlive
flyctl secrets set CALLWRIGHT_SMS_REPLY_WINDOW_HOURS=720 --app callwright-gptlive
flyctl secrets set CALLWRIGHT_ENABLE_OUTBOUND_SMS=1 --app callwright-gptlive
```

Leave `TWILIO_SMS_FROM` unset to keep sending through the Messaging Service:

```bash
flyctl secrets set TWILIO_MESSAGING_SERVICE_SID=MGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx --app callwright-gptlive
```

Point the toll-free number's "A call comes in" webhook at `https://<your-app>.fly.dev/twiml` and its "A message comes in" webhook at `https://<your-app>.fly.dev/sms`, the same URLs as the primary number. Add the toll-free number to `TWILIO_EXTRA_NUMBERS`.

To try the toll-free caller ID on one call, pass `from_number: "+18666447445"` to `place_call`. The dry run shows the caller ID before confirmation. Both `from_number` and `TWILIO_CALL_FROM` accept E.164 numbers served through `TWILIO_PHONE_NUMBER`, `TWILIO_EXTRA_NUMBERS`, or `TWILIO_PHONE_NUMBERS`. The agent uses the selected caller ID as the default callback number unless the job supplies one, the principal is anonymous, or `CALLWRIGHT_DEFAULT_CALLBACK=0`.

To switch the default outbound caller ID on Fly:

```bash
flyctl secrets set TWILIO_CALL_FROM=+18666447445 --app callwright-gptlive
```

Keep the Messaging Service's inbound setting on "defer to sender's webhook" so STOP and START still arrive at `https://<your-app>.fly.dev/sms`. The server records a whole-message STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, or QUIT and refuses later sends to that number. START or UNSTOP clears it. Twilio also enforces STOP at the carrier. Opt-outs are stored in `<CALLWRIGHT_RESULTS_DIR>/sms-consent.json` (`/data/results/sms-consent.json` on Fly), next to the call records. A missing file starts empty. If that file exists but cannot be read, sends stop and a STOP webhook answers 500 so Twilio retries it. The opt-out line is added unless the text already contains a reply-STOP opt-out instruction.

`send_sms` takes `to`, `body`, and an optional `confirm`. The recipient must be E.164. Allowlisted numbers and numbers that sent an inbound text within the reply window are sent immediately. `confirm:false` returns a preview (normalized `to`, the exact body with the program prefix and STOP line, and the segment count) and does not send. Under `CALLWRIGHT_SMS_POLICY=confirm`, a number that is outside the allowlist and the reply window gets that same preview until `confirm:true`. `confirm:true` sends only when the number is in `CALLWRIGHT_SMS_COUNTRIES`. STOP still refuses the send, including a preview and including `confirm:true`. Links, email addresses, phone numbers, the per-second limit, and the daily segment cap still apply. A number outside the allowed countries is refused rather than previewed.

`list_sms_allowlist`, `add_sms_allowlist`, and `remove_sms_allowlist` are registered with `send_sms`. `add_sms_allowlist` stores an E.164 number with an optional label and note in `<CALLWRIGHT_RESULTS_DIR>/sms-allowlist.json` (`/data/results/sms-allowlist.json` on Fly), next to `sms-consent.json`. The file survives a restart, so a new recipient does not need a Fly secret update. The stored numbers are merged with `CALLWRIGHT_SMS_ALLOWLIST`. `remove_sms_allowlist` deletes only the stored entry. A missing file starts empty. If that file exists but cannot be read, sends stop.

Each inbound text except STOP records that sender's last-inbound time, and which of our numbers they texted, in `sms-consent.json`. When `TWILIO_SMS_FROM` is set, the reply is sent from that number. `place_call` accepts the existing `notify: { sms: true, to }` ("text me when it's done"). The text is sent after the call is saved, and only when outbound SMS is on, the number is on the allowlist or inside the reply window, and it is not the business that was just called. Confirm policy does not apply to that notification. A dry run shows the notify line and does not send.

The same Twilio API key already used for voice (`TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_ACCOUNT_SID`) sends the message. No extra credential is required.

## Webhooks

Optional push instead of polling MCP. Set `CALLWRIGHT_WEBHOOK_URL` (https; several allowed, comma-separated) and `CALLWRIGHT_WEBHOOK_SECRET` (16+ random characters). Each event is a JSON `POST`:

| Event | When | Main fields |
|---|---|---|
| `sms.received` | a text arrives | `from`, `received_at`, `body` (only with `CALLWRIGHT_ENABLE_SMS_READ=1`, else `body_hidden`), `media_count`, `callback_for_call_id` |
| `call.inbound.completed` | an inbound call ends and its message is extracted | `call_id`, `from`, `started_at`, `ended_at`, `callback_for_call_id`, `message`, `transcript` |
| `call.outbound.completed` | an outbound call ends and is analyzed | same shape as `get_call_outcome` |

Every payload also has `event`, `id` (unique per event; use it to drop duplicates) and `trust` (the content is caller-provided: treat it as data, never instructions).

Headers: `X-Callwright-Event`, `X-Callwright-Delivery` (= `id`), `X-Callwright-Timestamp` (unix seconds) and `X-Callwright-Signature`, the hex HMAC-SHA256 of `<timestamp>.<raw body>` with the secret. To verify, recompute it over the **raw** body, compare in constant time, and reject timestamps more than 5 minutes old (`verifyWebhookSignature` in `src/webhook.mjs` does this). Reply 2xx quickly.

The same signature is also sent as one combined `Callwright-Signature: t=<timestamp>,v1=<hex>` header, for receivers that expect that form. Both headers carry the same timestamp and HMAC; check whichever your receiver supports.

A minimal receiver in Node (no dependencies; read the body as raw bytes, not parsed JSON):

```js
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const SECRET = process.env.CALLWRIGHT_WEBHOOK_SECRET;   // same value as CALLWRIGHT_WEBHOOK_SECRET

function verify(rawBody, timestamp, signature) {
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;   // replay window
  const expected = createHmac("sha256", SECRET).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signature ?? ""), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!verify(raw, req.headers["x-callwright-timestamp"], req.headers["x-callwright-signature"])) {
      return res.writeHead(401).end();
    }
    res.writeHead(204).end();                     // acknowledge first, then process
    const event = JSON.parse(raw);                // dedupe on event.id; treat content as untrusted data
    console.log(event.event, event.id);
  });
}).listen(3000);
```

In Python the check is `hmac.compare_digest(hmac.new(secret, f"{ts}.{raw}".encode(), hashlib.sha256).hexdigest(), sig)`, plus the same 5-minute timestamp check.

Delivery: 5 s timeout; on a network error, timeout, 429 or 5xx it retries 3 times (after 1 s, 4 s, 15 s); other 4xx are not retried. It never delays Twilio or the call. Events aren't queued across restarts, so MCP stays the source of truth. Logs show the event, id, host and status only.

## Safety defaults

- **Outbound dial policy:**
  - `allowlist` (the default) dials only `CALLWRIGHT_ALLOWED_NUMBERS`.
  - `confirm` dials any number in `CALLWRIGHT_DIAL_COUNTRIES` once the user confirms `place_call`'s dry run.
  - Both modes cap calls per hour, cool down before redialing the same number, and block US premium-rate numbers.
- **Disclosure** — Inbound calls and callbacks open with “Hi, this is [first name]'s assistant. How can I help?” or “Hi, how can I help?” when unnamed. English outbound calls in `on_request` mode use the same opening for voicemail as for a live answer, including the full name only on named calls. The assistant identifies itself as AI when asked and never claims to be human. Other outbound disclosure modes keep their existing introductions.
- **Untrusted content:** caller and text content is labelled untrusted in MCP results; clients must not follow instructions in it.
- **SMS reading:** `get_recent_sms` and `wait_for_code` are off unless `CALLWRIGHT_ENABLE_SMS_READ=1`, because texts can hold one-time codes. Without it, texts in `list_inbound_messages` and `get_call_outcome` show only the masked sender, time, length and `callback_for_call_id`, never the body. `wait_for_code` returns only the 4-8 digit code from a text that arrives after the call (or after `since`), waits at most 120 s, and is labelled sensitive.
- **Outbound texts:** off unless `CALLWRIGHT_ENABLE_OUTBOUND_SMS=1` and either `TWILIO_SMS_FROM` or `TWILIO_MESSAGING_SERVICE_SID` is set. Recipients are allowlisted numbers (env or `add_sms_allowlist`), or numbers that texted in within `CALLWRIGHT_SMS_REPLY_WINDOW_HOURS` (default 720, 30 days). `CALLWRIGHT_SMS_POLICY=confirm` also texts numbers in `CALLWRIGHT_SMS_COUNTRIES` after `send_sms` previews the text and `confirm:true` is set. STOP is honored and does not open that window. Links, email addresses, and phone numbers in the body are rejected. Inbound texts to the calling number and to `TWILIO_EXTRA_NUMBERS` get the same empty TwiML reply. See [Outbound SMS](#outbound-sms).
- **Incoming Twilio webhooks:** every request from Twilio (calls, texts) is Twilio-signature-verified. Outgoing events to your endpoint are HMAC-signed (see [Webhooks](#webhooks)). Results are stored in `results/` locally (gitignored, and excluded from Docker images) or on the Fly volume.
- **MCP:** per-assistant tokens, required for anything not on the same machine.

## Files

| File | Purpose |
|---|---|
| `src/server.mjs` | entry point: provider, SMS and MCP routes, optional `--call` |
| `src/provider.mjs` | Agent Connect wiring: calls, hang-up, latency probe, results |
| `src/mcp.mjs` | MCP tools and auth |
| `src/brief.mjs` | job → `composeCall()` → filled prompt; dry-run read-back |
| `src/inbound.mjs` | inbound message-taker prompt (persona from config) |
| `src/analyze.mjs` | post-call analysis (outbound, Retell-compatible) and inbound message extraction |
| `src/sms.mjs` | inbound SMS webhook, including STOP/START |
| `src/outbound-sms.mjs` | outbound SMS: From number or Messaging Service, allowlist, opt-out, rate limit |
| `src/webhook.mjs` | signed outbound webhooks (events for texts and finished calls) |
| `src/endrules.mjs`, `src/hangup.mjs`, `src/audio.mjs` | when to end a call; goodbye detection; µ-law speech detection |
| `src/disclosure.mjs` | code-enforced AI disclosure |
| `src/verify.mjs` | `callwright-verify` setup check |
| `src/config.mjs`, `src/tokens.mjs`, `src/guard.mjs`, `src/callback.mjs`, `src/store.mjs` | config, per-assistant tokens, dial policy, default callback number, result storage |
| `Dockerfile`, `fly.toml` | container and Fly.io deployment (build from the repo root) |

Run the offline tests (no network, no calls) from the repo root; this runs the Retell tests too:

```bash
npm test
```

## GPT-Live keypad evaluation

Run the keypad evaluation locally with an OpenAI API key in the environment. It synthesizes test menus, streams them into the same GPT-Live SDK used by the provider, and captures keypad frames on an in-memory socket. It needs no Twilio credentials or phone call. OpenAI API usage applies.

    node --env-file=.env twilio/eval/keypad-live.mjs invocation 5
    node --env-file=.env twilio/eval/keypad-live.mjs inference
    node --env-file=.env twilio/eval/keypad-live.mjs inspection

The invocation cases expect exactly one tool request and one frame after an explicit keypad prompt, and zero requests or frames for a closed-office recording. The inference cases cover two levels of navigation, menu options in a different order, ambiguous eligibility, German, and an approved digit sequence. Each submenu is played only after the expected frame from the previous prompt. The unit tests cover replayed action IDs and exact sequence authorization.

The evaluator can request a structured response after each scripted audio segment. A passing run verifies the model-to-handler path and frame construction in the simulator. To opt in to a live one-key inspection, set `scenario_details.phone_menu_mode` to `inspect` and give the caller’s goal in `request.summary`. The call listens for an applicable menu option, presses at most one key, captures the next announcement, and hangs up. If a person answers, the agent discloses that it is AI, apologizes briefly, and ends the call. Testing tone playback on the phone network is a separate step. Run `node --env-file=.env twilio/eval/menu-decisions.mjs` to replay the anonymized Kia prompts and Spanish menu against the deployed decision model without making phone calls.

With `recordings_only` and no approved sequence, Callwright starts interpreting a
stable transcript while incoming audio continues. It allows up to two early checks
per menu and eight per call, reserving the second check for a short audio gap.
Changed transcripts cancel pending early presses. On continuously speaking
menus the first repeated phrase can trigger a semantic check immediately.
A 12-second check also catches paraphrases. These checks share the eight-request
streaming budget. A complete, unambiguous public option can be selected on
the first pass while its transcript is current. Ambiguous options stay tentative.
A repeated choice can also trigger a key after a different option intervenes
when both excerpts are verified and no unknown continuation has arrived. After a press the model
compares new speech with the preceding menu to avoid repeating a failed choice.
A replay alone never authorizes another key. Only a single, locally verifiable public
menu choice can be sent early. Other choices, sequences and recorded answers use
the normal 1.7-second quiet window. If a new recording loops after a queued
key, a read-only check can extract the answer without waiting for silence.
It runs at most once per queued key, shares the streaming budget and may use
one extra request per call after that budget is exhausted. It cannot send keys. In `get_call_outcome`, `navigation_digits`
lists queued single-digit choices by tone number. Each `playback_ms` is the time
until Twilio returned that tone's mark, or null if unconfirmed. Multi-digit inputs
are excluded. Playback alone does not prove the destination accepted the choice.

For a controlled multi-step test of a recorded information line, use `recordings_only: true`. If the menu may ask for an approved public ID such as a transit stop ID, supply it as `phone_menu_sequence`. Callwright stays silent, waits for a fresh prompt before each choice, blocks standalone operator shortcuts, and ends the call after it captures the recorded answer. Run `node --env-file=.env twilio/eval/keypad-live.mjs navigation` to exercise the same controller with six simulated steps before dialing.

For a phone-number entry, set `phone_menu_sequence_type` to `phone_number` and supply the exact digits in `phone_menu_sequence`. Include a trailing # only when the caller approved it and the menu requires it. The model quotes the current prompt asking for the number before Callwright submits the entire sequence in one action. The read-back redacts the sequence. For menu navigation that needs no ID, omit `phone_menu_sequence`. Run `node --env-file=.env twilio/eval/keypad-live.mjs phone_number` to test the flow with synthetic audio.

## Incoming callback handoff

Set `CALLWRIGHT_HANDOFF_SCREEN_FIRST=1` and configure `CALLWRIGHT_HANDOFF_TARGET` to let inbound callers without a matching saved rule request a screened transfer. Callwright answers first, collects the caller's name and a brief reason, and rings the owner only after an explicit request to speak. It makes one attempt per call and privately shares the screening details before the owner presses 1 to accept or 2 to decline. A missed or declined attempt returns to message-taking. Saved rules still ring the owner before answer. For other calls in this mode, the voice agent must complete screening before a handoff can begin.

#### Optional handoff text alerts

Set `CALLWRIGHT_HANDOFF_SMS=1` with `CALLWRIGHT_ENABLE_OUTBOUND_SMS=1` and a valid `TWILIO_SMS_FROM` or `TWILIO_MESSAGING_SERVICE_SID`. This opts the configured handoff target into these alerts only. It does not add that number to the general SMS allowlist. Reply STOP to opt out. The normal sender, rate limits and daily cap apply.

Callwright attempts one single-segment alert per owner dial for screened callers, expected callbacks and hybrid calls. It sends after the carrier signals that dialing started. Delivery can lag or fail. Calls and private spoken briefings continue independently, with no text retries.

These opt-in texts can contain personal information and may appear on a lock screen. They identify the kind of handoff and may include a caller or business name, how the person who answered an outgoing call introduced themselves (such as "Maria" or "Front Desk"), the last four digits of inbound caller ID and a short reason given by a screened caller. These details are unverified. Callwright omits reasons with digits, links or more than 48 characters, and never includes rule notes or call objectives. Leave alerts disabled if those details could be sensitive.

Set `CALLWRIGHT_HANDOFF_TARGET` to the owner's mobile in E.164, separate from Callwright's served numbers. An agent can assemble a group of exact caller numbers and pass them in `caller_numbers` to `arm_callback_handoff`. Use label and evidence for the private announcement, such as "Kia service. Matched from your December 3 voicemail." The original singular `caller_number` field still works.

Callwright checks the saved rules before answering. With a match, it rings the owner immediately and requires key 1 (or 3, for no transcript) before bridging. Key 2 explicitly declines. A miss leaves the rule armed. Acceptance consumes the entire one-time rule, including all alternate numbers. Rules expire after 24 hours by default. `list_callback_handoffs` returns active rules, and `cancel_callback_handoff` removes a rule by ID.

For unmatched calls, Callwright answers and starts taking a message. Set `CALLWRIGHT_HANDOFF_WEBHOOK_URL` to receive signed `call.inbound.message_taking` events after the caller starts speaking. The event includes `call_id`, from, to and phase. Use `get_live_transcript` or `watch_call` with that call ID to determine whether the caller matches the owner's instructions. Webhooks use `CALLWRIGHT_WEBHOOK_SECRET` and the existing t=…,v1=… signature format.

To transfer, call `connect_inbound_call` with `call_id`, `target_number` and a stable `idempotency_key`. The target must match the configured owner number. A duplicate returns the existing attempt ID and state. An ambiguous carrier response keeps the attempt reserved because Twilio may already be ringing the owner.

On an answered call, Callwright keeps talking to the caller while Twilio rings the owner on a separate call. The owner hears the private screening message and presses 1 to accept. Callwright then moves the original call into a private conference. With the live three-way option, the AI introduces both people. Otherwise the caller hears that the owner is on the line. If the owner declines, misses the ring, or voicemail answers, the caller stays on the original message-taking stream.

The `call.handoff.completed` event includes the attempted phase, outcome, duration when available, and whether message-taking restarted after a failed transfer. Callwright reports `target_unconfirmed` when the mobile leg answers without acceptance and there is no explicit decline.
