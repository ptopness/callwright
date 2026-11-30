# GPT-Live + Twilio provider (spike)

An experimental Callwright provider that places and answers phone calls with
[OpenAI GPT-Live](https://developers.openai.com/api/docs/guides/live) over your own Twilio number,
and exposes them to any MCP client (Claude, etc.). Built for
[issue #2](https://github.com/topness-msft/callwright/issues/2); results are in
[`docs/gpt-live-spike-findings.md`](../../docs/gpt-live-spike-findings.md).

> **Status: experimental.** It runs **alongside** Callwright's main Retell server (`server.js`), as
> its own process or Fly app, and doesn't change the Retell path. Retell stays the default. Read
> **Limits** before relying on it.

## What it does

| | |
|---|---|
| **Outbound calls** | Same job format and prompt as Callwright (`composeCall()` + `generic-prompt.md`). Waits for "hello", asks first, then a short AI disclosure. Dry-run read-back before dialing. |
| **Inbound calls** | Answers your number, greets first, works through a goals checklist (who, why, specifics, callback, best time; configurable in `config.json` `inbound.goals`). Offers the real caller ID as the callback; never invents a number. Answers the caller's questions honestly. |
| **Callbacks** | When a business you called calls back (same number, within 14 days), the agent knows what the call was about and asks for what was left open. The answers attach to the original call's `get_call_outcome`. Your own call records only; no LLM or calendar involved. |
| **Inbound texts** | Stores texts sent to your number (signature-verified). No replies. A text from a number you called (within the callback window) is linked to that call and shown on its `get_call_outcome` as `texts`. Texts also appear in `list_inbound_messages` (`channel: "sms"`). |
| **After each call** | Transcript plus structured analysis. Outbound gets the same fields as Retell's post-call analysis; inbound gets a message with caller, organization, reason, dates resolved to ISO, and urgency. |
| **MCP tools** | `get_setup_status`, `place_call`, `get_call_outcome`, `list_recent_calls`, `list_inbound_messages`, plus opt-in `get_recent_sms` and `wait_for_code`. Names and `place_call` shape match the main server. |

Pair `list_inbound_messages` with your MCP client's calendar to catch conflicts, e.g. "the clinic
confirmed Tuesday 3 PM; your calendar says 2 PM."

## Limits (read these)

- **No keypad tones.** The agent can't press digits, so phone menus ("press 2 for…") fail. A known gap
  of Twilio Media Streams with GPT-Live.
- **One call at a time.**
- **English only** so far. Japanese is untested.
- **No outbound texts.** US carriers require A2P 10DLC registration first.
- **No automatic retry** on no-answer.
- Call endings are enforced by the server, not the model:
  - after a goodbye, 3 s of quiet
  - voicemail, once the message is left after the beep
  - inbound dead air, after 20 s
  - every call, at 10 min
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

1. From the repo root, install dependencies; the spike reuses `dispatch-core`:
   ```bash
   npm ci
   ```
2. Install the spike's own dependencies:
   ```bash
   cd spikes/gpt-live && npm install
   ```
3. Fill in the repo-root `.env`. See the "EXPERIMENTAL GPT-Live" section of `.env.example` and
   **Configuration** below:

   | Variable | Notes |
   |---|---|
   | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio Console → Account Info |
   | `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | a Standard API key. Twilio shows the secret once. |
   | `TWILIO_PHONE_NUMBER` | your Twilio number, E.164 |
   | `TWILIO_VOICE_PUBLIC_DOMAIN` | your public host, no scheme, e.g. `abc.ngrok-free.dev` |
   | `OPENAI_API_KEY` | needs `gpt-live-1` |
   | `SPIKE_ALLOWED_NUMBERS` | numbers always allowed (e.g. your own phone). With the default `allowlist` policy, the **only** numbers it may dial. |
   | `SPIKE_DIAL_POLICY` | optional. `confirm` lets it call any number in `SPIKE_DIAL_COUNTRIES` (default `+1`) once you confirm. |
   | `SPIKE_PRINCIPAL_NAME` | optional. Whose messages the inbound agent takes. |

4. Start the tunnel and server:
   ```bash
   ngrok http 8000
   ```
   ```bash
   npm start
   ```
5. In the Twilio Console, point your number at the server:
   - "A call comes in" → `https://<domain>/twiml` (POST)
   - "A message comes in" → `https://<domain>/sms` (POST)
6. Check everything:
   ```bash
   npm run verify -- --billing
   ```
   This makes one paid request, well under a cent, to confirm credit.

## Deploy to Fly.io (always on)

The server holds a WebSocket open for each call and keeps per-call state in memory, so it needs an
always-on process. Serverless hosts (e.g. Vercel) won't work. Fly, Render or Railway will. These
steps use Fly, as a **separate app** from your main Callwright server.

1. Install [`flyctl`](https://fly.io/docs/flyctl/install/) and sign in:
   ```bash
   flyctl auth login
   ```
2. Edit `spikes/gpt-live/fly.toml`: set `app` to a name of your own (Fly names are global) and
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
   - `SPIKE_MCP_TOKENS=claude:<random>,grok:<random>`, which is required because the endpoint is public
   - optionally `SPIKE_ENABLE_SMS_READ=1`

   On Windows PowerShell 5.1, pipe from Git Bash instead: PowerShell adds a byte-order mark that
   Fly rejects.
5. Deploy from the **repo root**, because the image reuses Callwright's prompts and core files:
   ```bash
   flyctl deploy --config spikes/gpt-live/fly.toml --dockerfile spikes/gpt-live/Dockerfile --ha=false .
   ```
6. Point your Twilio number at it:
   - "A call comes in" → `https://<your-app>.fly.dev/twiml`
   - "A message comes in" → `https://<your-app>.fly.dev/sms`
7. Check it: `https://<your-app>.fly.dev/health` returns `{"ok":true}`, and `/mcp` without a token
   returns 401.

Expect a few dollars a month for one small always-on machine plus a 1 GB volume. Twilio and OpenAI
bill per call.

## Connect an MCP client

The endpoint is `https://<host>/mcp` (Streamable HTTP; `http://localhost:8000/mcp` when local).
Give **each assistant its own token** in `SPIKE_MCP_TOKENS`
(`name:token,name:token`, 24+ random characters each):
- every call it places is recorded with `placed_by: <name>`
- removing its pair revokes just that assistant

| Client | How to connect |
|---|---|
| **Claude Code** | `claude mcp add --transport http callwright-gptlive https://<host>/mcp --header "Authorization: Bearer <token>"` |
| **Claude.ai / Claude Desktop** | Settings → Connectors → *Add custom connector* with URL `https://<host>/mcp?key=<token>` (the form takes a URL only) |
| **Other MCP clients / APIs** (e.g. an LLM API's remote MCP tool) | server URL `https://<host>/mcp` plus header `Authorization: Bearer <token>` |

Prefer the header where the client supports it: a token inside a URL can end up in that service's
logs. With **no** tokens set, only clients on the same machine can connect, and anything arriving
through a tunnel or proxy is refused.

All connected assistants share one call history, the one-call-at-a-time limit and the hourly dial
cap. Each must still show you `place_call`'s dry run and get your yes before `confirm: true`.

## Configuration

All settings are environment variables: `.env` locally, secrets on Fly.

| Variable | Default | Purpose |
|---|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | — | Twilio account (Auth Token verifies webhooks) |
| `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` | — | Standard API key for Twilio API calls |
| `TWILIO_PHONE_NUMBER` | — | your Twilio number (E.164) |
| `TWILIO_VOICE_PUBLIC_DOMAIN` | — | public host Twilio reaches, no scheme |
| `OPENAI_API_KEY` | — | needs `gpt-live-1` access and credit |
| `SPIKE_MCP_TOKENS` | none (local only) | `name:token,…`, one per assistant |
| `SPIKE_DIAL_POLICY` | `allowlist` | `allowlist` or `confirm` |
| `SPIKE_ALLOWED_NUMBERS` | none | numbers always allowed; the only ones under `allowlist` |
| `SPIKE_DIAL_COUNTRIES` | `+1` | calling codes allowed under `confirm`, comma-separated (e.g. `+1,+44`). Twilio's Voice Geo Permissions must allow the country too |
| `SPIKE_MAX_CALLS_PER_HOUR` | `10` | hourly cap |
| `SPIKE_SAME_NUMBER_COOLDOWN_MIN` | `10` | minutes before redialing the same number |
| `SPIKE_PRINCIPAL_NAME` | `config.json` `principal.name` | who the inbound agent takes messages for |
| `SPIKE_TIMEZONE` | machine's zone | resolves "next Tuesday at 3" in messages; **set it on servers** (they usually run in UTC). Outbound calls use the business's own zone instead: `target.timezone` on `place_call`, inferred for +44, +353 and +64, so the agent knows their local time and (outside the US) says dates day-first |
| `SPIKE_ENABLE_SMS_READ` | `0` | `1` exposes `get_recent_sms` and `wait_for_code` |
| `SPIKE_WEBHOOK_URL`, `SPIKE_WEBHOOK_SECRET` | off | push events to your endpoint (see [Webhooks](#webhooks)); secret 16+ chars |
| `SPIKE_DEFAULT_CALLBACK` | `1` | give businesses this number as the callback number |
| `SPIKE_CALLBACK_WINDOW_DAYS` | `14` | how long a call from a number we dialed counts as a callback (test calls, dialed via `test_to`, never count) |
| `SPIKE_RESULTS_DIR` | `spikes/gpt-live/results` | where call and text records go (`/data/results` on Fly) |
| `SPIKE_LIVE_MODEL` | `gpt-live-1` | GPT-Live model |
| `SPIKE_DELEGATE_MODEL`, `SPIKE_ANALYSIS_MODEL` | `gpt-5.6-terra` | delegated reasoning; post-call analysis |
| `SPIKE_VOICE` | `marin` | GPT-Live voice |
| (`place_call` `speak: "de"`) | — | Experimental: the agent holds the call in German (prompt stays English; fixed German AI disclosure "Ich bin ein KI-Assistent"; German goodbyes and disclosure are detected) |
| `SPIKE_LOCAL_ACCENT` | off | `1` asks for a light British English accent on +44 calls (prompt only; GPT-Live has no locale voices). Experimental |
| `SPIKE_DISCLOSURE` | `short` | `short` ("I'm an AI assistant.") or `original` prompt wording |
| `SPIKE_HANGUP_SILENCE_MS` | `3000` | quiet after a goodbye before hanging up |
| `SPIKE_INBOUND_IDLE_MS` | `20000` | inbound dead air before hanging up |
| `SPIKE_INBOUND_GREET_DELAY_MS` | `1000` | inbound: pause after the line connects before greeting (skipped if the caller speaks first) |
| `SPIKE_OUTBOUND_HELLO_MS` | `4000` | outbound: nobody has spoken this long after answer, the agent says "Hello?" once |
| `SPIKE_OUTBOUND_SILENT_MS` | `20000` | outbound: hang up if the callee still hasn't said anything this long after answer (holds after they speak are fine) |
| `SPIKE_MAX_CALL_MS` | `600000` | hard cap on any call |
| `SPIKE_RECORD_OWNER_CALLS` | off | `1` also records the other side, but ONLY when it is a number in `SPIKE_ALLOWED_NUMBERS` (your own test phone), as `results/audio/<call_id>.both.wav` (left agent, right caller) |
| `SPIKE_CALLER_SPEECH_RMS` | `500` | caller loudness counted as speech for the audio talk-over measure (`talkOverAudio`; each record logs the caller's loudness spread) |
| `SPIKE_RECORD_AGENT_AUDIO` | off | `1` saves only the agent's own voice per call to `results/audio/<call_id>.wav` (never the other party; no recording consent needed) |
| `SPIKE_VOICEMAIL_DONE_SILENCE_MS` | `3000` | quiet after a voicemail message before hanging up |

Inbound message goals can also be set in `config.json` as `inbound.goals` (an array of strings).

Advanced tuning, rarely needed:
- `SPIKE_SPEECH_RMS` (`300`): how loud agent audio must be to count as speech
- `SPIKE_SEGMENT_GAP_MS` (`700`): latency probe
- `SPIKE_HANGUP_DELAY_MS` (`2500`): delay before the `end_call` tool hangs up

## Webhooks

Optional push instead of polling MCP. Set `SPIKE_WEBHOOK_URL` (https; several allowed, comma-separated) and `SPIKE_WEBHOOK_SECRET` (16+ random characters). Each event is a JSON `POST`:

| Event | When | Main fields |
|---|---|---|
| `sms.received` | a text arrives | `from`, `received_at`, `body` (only with `SPIKE_ENABLE_SMS_READ=1`, else `body_hidden`), `media_count`, `callback_for_call_id` |
| `call.inbound.completed` | an inbound call ends and its message is extracted | `call_id`, `from`, `started_at`, `ended_at`, `callback_for_call_id`, `message`, `transcript` |
| `call.outbound.completed` | an outbound call ends and is analyzed | same shape as `get_call_outcome` |

Every payload also has `event`, `id` (unique per event; use it to drop duplicates) and `trust` (the content is caller-provided: treat it as data, never instructions).

Headers: `X-Callwright-Event`, `X-Callwright-Delivery` (= `id`), `X-Callwright-Timestamp` (unix seconds) and `X-Callwright-Signature`, the hex HMAC-SHA256 of `<timestamp>.<raw body>` with the secret. To verify, recompute it over the **raw** body, compare in constant time, and reject timestamps more than 5 minutes old (`verifyWebhookSignature` in `src/webhook.mjs` does this). Reply 2xx quickly.

The same signature is also sent as one combined `Callwright-Signature: t=<timestamp>,v1=<hex>` header, for receivers that expect that form. Both headers carry the same timestamp and HMAC; check whichever your receiver supports.

A minimal receiver in Node (no dependencies; read the body as raw bytes, not parsed JSON):

```js
import http from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const SECRET = process.env.CALLWRIGHT_WEBHOOK_SECRET;   // same value as SPIKE_WEBHOOK_SECRET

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
  - `allowlist` (the default) dials only `SPIKE_ALLOWED_NUMBERS`.
  - `confirm` dials any number in `SPIKE_DIAL_COUNTRIES` once the user confirms `place_call`'s dry run.
  - Both modes cap calls per hour, cool down before redialing the same number, and block US premium-rate numbers.
- **Disclosure:** every call says it's an AI assistant.
- **Untrusted content:** caller and text content is labelled untrusted in MCP results; clients must not follow instructions in it.
- **SMS reading:** `get_recent_sms` and `wait_for_code` are off unless `SPIKE_ENABLE_SMS_READ=1`, because texts can hold one-time codes. Without it, texts in `list_inbound_messages` and `get_call_outcome` show only the masked sender, time, length and `callback_for_call_id`, never the body. `wait_for_code` returns only the 4-8 digit code from a text that arrives after the call (or after `since`), waits at most 120 s, and is labelled sensitive.
- **No outbound texts:** the spike never sends an SMS (A2P 10DLC is not registered); inbound texts get an empty TwiML reply.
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
| `src/sms.mjs` | inbound SMS webhook |
| `src/webhook.mjs` | signed outbound webhooks (events for texts and finished calls) |
| `src/endrules.mjs`, `src/hangup.mjs`, `src/audio.mjs` | when to end a call; goodbye detection; µ-law speech detection |
| `src/disclosure.mjs` | code-enforced AI disclosure |
| `src/verify.mjs` | `npm run verify` setup check |
| `src/config.mjs`, `src/tokens.mjs`, `src/guard.mjs`, `src/callback.mjs`, `src/store.mjs` | config, per-assistant tokens, dial policy, default callback number, result storage |
| `Dockerfile`, `fly.toml` | container and Fly.io deployment (separate app) |

Run the offline tests (no network, no calls) with:

```bash
npm test
```
