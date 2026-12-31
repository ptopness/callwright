# Callwright

A voice agent that places phone calls (reservations, appointments, confirmations, general inquiries) **on your behalf**, and answers the ones that come back. Your assistant shapes each call with direction and grounding. The agent says it's an AI, negotiates within bounds you set, never makes things up, and reports the outcome.

It runs on **[OpenAI GPT-Live](https://developers.openai.com/api/docs/guides/live) over your own [Twilio](https://www.twilio.com) number** by default, with **[Retell](https://retellai.com)** as a supported alternative. Both are exposed as an **MCP server**, so any MCP-capable assistant (Claude, ChatGPT, Cursor, Copilot) can place calls for you, combining Callwright (the *actuator*) with your other MCPs (Gmail, calendar and so on, the *sensors*) for context.

## Just ask

You don't fill out forms — you ask your assistant in plain language, and it gathers the context (from your calendar, email, or the chat), shapes the call, reads it back to you, and dials on your OK:

> *"Find the repair appointment in my calendar and call the contractor to confirm it's still on for Thursday."*

> *"Call Sakura Sushi and book a table for 4 this Friday at 7 — anytime between 6:30 and 8 is fine."*

> *"Ring my dentist and move my cleaning to sometime next week; my member ID is in my profile."*

> *"電話して、東京の美容院に明日の午後カットの予約を取って."* — *(places the call in Japanese; Retell server)*

> *"Call this hotel in Kyoto and ask their hire-car rate to the airport — just gathering info, don't book."*

The assistant pulls only the minimal details each call needs, confirms the plan with you first, then places it fire-and-forget and fetches the outcome when you ask.

## How it works

```
You (chat) --> Host LLM --gathers context from other MCPs--> shapes a place_call
                  |
                  v
            callwright MCP  --validate + profile + compose + guard--> GPT-Live + Twilio (or Retell) --> phone
                  |                                                                      |
                  +-- get_call_outcome / list_inbound_messages <------- outcome ---------+
```

- **Generic agent, not per-scenario.** One agent prompt = fixed guardrails (disclose AI, never pay, never fabricate, PII-minimize) + injected per-call direction. Both servers share the same job format (`place_call.schema.json`), prompt (`generic-prompt.md`) and outcome fields.
- **Caller identity.** GPT-Live can introduce itself on behalf of the caller or give an anonymous greeting. It identifies itself as AI when asked. See [disclosure settings](#a-note-on-disclosure--legality).
- **Data minimization.** PII lives in `principal.facts` (shared *only if asked*); each call carries only the minimal relevant subset, and the dry-run read-back lists exactly which data types go out.
- **Dry run first.** `place_call` returns a read-back; it dials only after you confirm.
- **Both directions (Twilio).** Answers calls to your number and takes messages, recognises callbacks from businesses you called (answers attach to the original call), and stores inbound texts.
- **Learning, languages and retries (Retell).** The Retell server can enrich scenario profiles from each call, add call languages at runtime, and re-dial an unanswered call once.

## Which server?

| | GPT-Live + Twilio (default) | Retell (alternative) |
|---|---|---|
| Command | `callwright` | `callwright-retell` |
| Outbound calls | ✅ same job format, prompt and outcome fields | ✅ |
| Turn-taking | full-duplex: listens while it speaks | silence-based |
| Phone menus (press 1…) | ✅ automatic outbound routing, with per-call opt-out | ✅ `press_digit` |
| Inbound calls to your number | ✅ message-taking agent, uses caller ID | — |
| Callbacks from businesses you called | ✅ recognised; answers attach to the original call | — |
| Inbound texts | ✅ stored, linked to calls; opt-in `wait_for_code` | — |
| Languages | English (German, Italian, French and Spanish experimental) | English, Japanese, add your own |
| Learning from calls, auto retry | — | ✅ |
| Concurrent calls | one at a time | many |
| Accounts you need | Twilio (upgraded) + OpenAI with GPT-Live access | Retell |
| Hosting | always-on process (Fly, Render, Railway; not serverless) | any host with a persistent disk |

Test history and design decisions for the GPT-Live server are in
[`docs/gpt-live-spike-findings.md`](docs/gpt-live-spike-findings.md).

## Quick start (GPT-Live + Twilio)

You need Node.js 22.13+, an upgraded Twilio account with a voice- and SMS-capable number, an OpenAI
API key with GPT-Live access and credit, and a public HTTPS address (ngrok works locally). The full
guide, including Fly.io deployment, every setting and webhooks, is
[`twilio/README.md`](twilio/README.md).

1. Install:
   ```bash
   npm install -g callwright
   ```
2. Create a `.env` from the GPT-Live + Twilio section of [`.env.example`](.env.example) in the
   folder you'll run from.
3. Start a tunnel and the server:
   ```bash
   ngrok http 8000
   ```
   ```bash
   callwright
   ```
4. In the Twilio Console, point your number's "A call comes in" at `https://<domain>/twiml` and
   "A message comes in" at `https://<domain>/sms` (both POST).
5. Check the setup without placing a call:
   ```bash
   callwright-verify
   ```
6. Connect your assistant to `https://<domain>/mcp` (see [Connect a client](#connect-a-client)).

By default it only dials numbers in `CALLWRIGHT_ALLOWED_NUMBERS`. Set `CALLWRIGHT_DIAL_POLICY=confirm`
to call any number in the allowed countries after you confirm the dry run.

From a clone instead: `npm ci`, then `npm start` and `npm run verify`.

## Tools

**GPT-Live + Twilio server**
| Tool | Purpose |
|---|---|
| `get_setup_status` | What's configured or missing, and what this server can't do |
| `place_call` | **Dry-run by default** (returns read-back); `confirm:true` to dial |
| `get_call_outcome` | Outcome + analysis + transcript by `call_id`, plus any callbacks and texts linked to it |
| `hang_up_call` | End a live call this assistant placed, before the user is connected |
| `list_recent_calls` | Recent calls, inbound and outbound |
| `list_inbound_messages` | Messages taken on inbound calls, and inbound texts |
| `get_recent_sms` / `wait_for_code` | Opt-in (`CALLWRIGHT_ENABLE_SMS_READ=1`): read texts, or wait for a one-time code |
| `send_sms` | Opt-in (`CALLWRIGHT_ENABLE_OUTBOUND_SMS=1`): text an allowlisted number, or reply within the reply window. `CALLWRIGHT_SMS_POLICY=confirm` previews other numbers in `CALLWRIGHT_SMS_COUNTRIES` and sends them with `confirm:true`. Sends from `TWILIO_SMS_FROM` when that is set. See [`twilio/README.md`](twilio/README.md#outbound-sms) |
| `list_sms_allowlist`, `add_sms_allowlist`, `remove_sms_allowlist` | Opt-in with outbound SMS: view and edit numbers stored on the server. Merged with `CALLWRIGHT_SMS_ALLOWLIST`. |

**Retell server**

*Setup & profiles*
| Tool | Purpose |
|---|---|
| `get_setup_status` | What's configured / missing |
| `configure` | Save your name, callback, standing facts (+ optional provisioning) |
| `list_scenarios` | Known scenario profiles (+ pending candidates) |

*Calling*
| Tool | Purpose |
|---|---|
| `place_call` | **Dry-run by default** (returns read-back); `confirm:true` to dial. Supports `lang` and `overrides.retry` |
| `get_call_outcome` | Outcome + analysis + transcript by `call_id` |
| `list_recent_calls` | Recent calls |
| `list_retries` | Recent automatic no-answer re-dials |

*Languages*
| Tool | Purpose |
|---|---|
| `list_voices` | Browse Retell voices (for adding a language) |
| `list_languages` | Languages this server can call in |
| `add_language` | Add a new call language at runtime (translate → agent) |
| `verify_language` | Quality-gate a new language (review card + optional live test call) |
| `update_language` / `remove_language` | Change / remove an added language |

*Learning*
| Tool | Purpose |
|---|---|
| `learn_from_call` | Enrich a profile, or stage a new-scenario candidate |
| `list_candidates` | Staged scenario candidates (pending new profiles) |
| `create_profile` | Create a new scenario profile (propose-and-confirm, guarded) |
| `add_scenario_alias` | Merge a call type into an existing profile |
| `reject_candidate` | Drop a noise/one-off candidate |

On both servers, `place_call` is fire-and-forget and **gated**: the first call returns a read-back (including the PII footprint); you dial only after confirming with `confirm:true`.

`get_call_outcome` returns a canonical `outcome` object on both servers. On Retell, its custom-analysis-first status is authoritative when Retell's built-in `call_successful` signal disagrees; both raw signals remain available for diagnosis. Successful informational calls use `completed`, while `booked` is reserved for an actual reservation, appointment, or commitment.

---

## Connect a client

Replace the URL with your host and the token with yours: one of the `CALLWRIGHT_MCP_TOKENS` pairs on the GPT-Live + Twilio server (one token per assistant), or `MCP_AUTH_TOKEN` on the Retell server. The GPT-Live + Twilio server listens on port 8000 locally, the Retell server on 8787. The server accepts the token **two ways**: an `Authorization: Bearer` header (Desktop/Code/Cursor) **or** a `?key=` URL query param (web clients whose connector form has no header field).

### Claude.ai (web)

The web connector form only takes a URL, so put the token in the URL:

1. **Settings → Connectors → Add custom connector** (or **Browse connectors → Add custom**).
2. **Name:** `Callwright`
3. **URL:** paste your host + `/mcp` + your token as `?key=`:
   ```
   https://your-host.example.com/mcp?key=<token>
   ```
4. Save, then enable it in a chat (the 🔌/tools menu). Ask *"what callwright tools do you have?"* to confirm it connected.

> Because the token is in the URL, treat that connector URL like a password — anyone with it can place calls billed to your account. Rotate the token and update the connector.

### Claude Desktop / Cursor

```json
{
  "mcpServers": {
    "callwright": {
      "url": "https://your-host.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

### Claude Code

```bash
claude mcp add --transport http callwright https://your-host.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

### ChatGPT (Developer mode / connectors)

Add a custom MCP connector with the same URL — header or `?key=` both work.

> Keep **"confirm before running tools"** on. `place_call` is already dry-run-by-default, but tool-confirmation is a good second gate for an actuator that spends money and reaches real people.

---

## Security notes

- **Tokens are your lock.** Anyone with a token can place calls billed to your account. Treat tokens like passwords. The GPT-Live + Twilio server takes one token per assistant (`CALLWRIGHT_MCP_TOKENS`), so you can revoke one without the others; the Retell server takes one (`MCP_AUTH_TOKEN`).
- **Dial policy (Twilio).** The default `allowlist` dials only your listed numbers; `confirm` dials others after you confirm. Both cap calls per hour and block premium-rate numbers.
- **Least-privilege keys.** Use a Standard Twilio API key, and a scoped Retell key if you don't need full admin.
- **PII.** Standing facts are stored in `config.json` on your host. Calls send only the minimal subset, shared only if the business asks; the read-back shows the footprint every time.
- With no tokens set, either server accepts **local connections only**.

## Key files

| File | Purpose |
|---|---|
| `twilio/` | GPT-Live + Twilio server (the default `callwright` command); see [`twilio/README.md`](twilio/README.md) |
| `server.js` | Retell MCP server (`callwright-retell`): Streamable HTTP, bearer auth, auto-learn / retry webhook |
| `dispatch-core.js` | Validate → profile → compose vars → dispatch (shared core) |
| `dispatch.js` | CLI over dispatch-core |
| `setup-core.js` | Provisioning + config + status + lazy-save helpers (shared by init & MCP) |
| `lang-core.js` | Runtime language management (add/verify/update/remove, voices) |
| `lang-phrases.json` | Per-language composed phrasing (data, not code) |
| `learn-core.js` | Profile enrichment + new-scenario candidate staging (anti-splintering) |
| `retry-core.js` | No-answer retry policy + bounded re-dial decisions |
| `routine-core.js` | Idempotent Retell call completion → Claude Routine trigger |
| `init.js` | Terminal setup wizard (`node init.js` / `node init.js status`) |
| `update-prompt.js` | Push a prompt + tools + etiquette + webhook to an existing agent |
| `place_call.schema.json` | The job contract the LLM fills |
| `generic-prompt.md` / `.ja.md` | Generic agent prompts (guardrails + `{{variables}}`) |
| `scenario-profiles.json` | Learning profiles (recommended details per scenario) |
| `learn.js` / `get-call.js` | CLIs: enrich a profile / fetch a call outcome |
| `paths.js` | Resolves mutable state paths (honors `CALLWRIGHT_DATA_DIR`) |
| `scripts/release.ps1` | One-shot release: version bump + test + push + npm & MCP-registry publish |
| `Dockerfile`, `fly.toml` (root) | Container and Fly config for the Retell server; the Twilio server's are in `twilio/` |
| `docs/` | Design specs (add-language, profile-learning) |
| `webhook/` | Optional serverless Retell→Resend email notifier (independent of the MCP) |

> Per-user runtime files — `config.json`, `agents.json`, `.retell-ids.json`, `job.*.json`,
> `grounding.*.json` — are git-ignored. They're created at runtime (by `init`/`configure`) or
> are personal call data; never commit them. Start from `config.example.json` and `examples/`.

## A note on disclosure & legality

Retell keeps its mandatory opening AI disclosure. GPT-Live inbound calls and callbacks
use a first-name assistant greeting and disclose AI when asked. For English outbound calls,
GPT-Live's `on_request` mode uses the approved full name for both live answers and voicemail.
Anonymous calls omit the name. Other outbound modes retain opening AI disclosure.
See [GPT-Live settings](twilio/README.md) for the available options. Confirm disclosure
requirements for your use case and jurisdiction before placing or answering calls.

## Optional: push events and email

The GPT-Live + Twilio server can push signed events for finished calls and inbound texts to your
own endpoint; see [Webhooks](twilio/README.md#webhooks).

For the Retell server, see [`webhook/`](./webhook): a serverless Retell→Resend notifier that emails you each outcome.
It is **independent of the MCP** (which retrieves outcomes on demand via `get_call_outcome`) and
is **not deployed or wired by default**.

---

## Alternative: Retell server

Use the Retell server when you need Japanese or another added
language, profile learning and automatic retries, or several calls at once. It's in the same
package: run `callwright-retell` instead of `callwright`.

### Retell setup (prerequisites)

The Retell server dials through [Retell](https://retellai.com), so you need a Retell account with **outbound calling enabled** before anything works. In the [Retell dashboard](https://dashboard.retellai.com):

1. **Create an account** and **add a payment method** (Stripe). Calls and phone numbers are pay-as-you-go; there's no Callwright fee on top.
2. **Complete KYC verification.** This is **required** to unlock **outbound calling** and **phone-number purchases** — without it, calls are blocked. (It's a one-time identity/business check; approval is usually quick.)
3. **Buy a phone number.** This becomes your caller ID (the `from` number). A US local number is cheapest; Callwright auto-selects it during `configure run_provisioning`.
4. **Create an API key** (Settings → API Keys). This is your `RETELL_API_KEY` — it stays server-side and must never go in a browser or chat.

**Optional, recommended:**
- **Verified phone number / branded calling** (dashboard → Telephony) — registers your number so carriers are less likely to tag it *"Spam Likely"*, which meaningfully improves pickup rates on outbound calls.

**Not required (and currently dormant here):**
- **A2P 10DLC registration** — only needed to *send SMS* from the Retell server, via a multi-step business-profile → brand → campaign approval with a recurring cost. The Retell "text me when done" path stays as it was. The GPT-Live server sends SMS when `CALLWRIGHT_ENABLE_OUTBOUND_SMS=1` (default off): from `TWILIO_SMS_FROM` when that is set, otherwise through its Twilio Messaging Service. See [`twilio/README.md`](twilio/README.md#outbound-sms).

> Costs are per-minute and destination-driven (roughly ~$0.015/min US, higher internationally) plus the monthly number rental.

### Install

The Retell server ships in the same npm package:

```bash
npm install -g callwright
```

It gives you `callwright-retell` (the Retell MCP server) and `callwright-init` (its setup wizard).
Or clone this repo and `npm install` to run from source (`node server.js`, `node init.js`).

Either way, it's a **self-hosted, single-user HTTP MCP server**: you run your own instance with
your own Retell credentials. Nothing is shared or multi-tenant.

### Run the Retell server locally

Using the global install:

```bash
callwright-init                     # one-time setup wizard (number, agent, your identity)
export RETELL_API_KEY=key_xxx       # [Environment]::SetEnvironmentVariable on Windows
callwright-retell                   # MCP server on :8787 (POST /mcp)
```

From a cloned repo, use `node init.js` and `node server.js` instead.

Check setup anytime: `callwright-init status` (or `node init.js status`).
Place a call from the CLI (bypassing MCP): `node dispatch.js <job.json> --go`.

> For **local** use, `MCP_AUTH_TOKEN` is optional — with it unset the server accepts loopback connections only, addressed as `localhost`, `127.0.0.1` or `[::1]`. Set it once you expose the server beyond localhost (see [Deploy the Retell server](#deploy-the-retell-server-single-user)).

### Deploy the Retell server (single-user)

Goal: a remote MCP URL **only you** can use. Works in both web clients (claude.ai, chatgpt.com) and local clients.

#### 1. Pick a host with a **persistent disk**
`config.json` and `scenario-profiles.json` are written at runtime (by `configure` and `learn_from_call`), so avoid ephemeral/serverless filesystems. Good fits: **Fly.io** (volume), **Railway** (volume), **Render** (disk). A small always-on instance is fine — call volume is tiny.

#### 2. Set environment variables (host dashboard)
```
RETELL_API_KEY = key_xxx            # your Retell secret - stays server-side
MCP_AUTH_TOKEN = <long random>      # the bearer token only you hold
PORT           = 8787               # or whatever the host injects
CALLWRIGHT_DATA_DIR = /data         # persistent volume for runtime state
CALLWRIGHT_PUBLIC_URL = https://your-host.example.com   # optional: enables the auto-learn webhook (Retell posts call_analyzed back here)
CLAUDE_ROUTINE_URL = https://api.anthropic.com/v1/claude_code/routines/trig_xxx/fire   # optional immediate call completion wake-up
CLAUDE_ROUTINE_TOKEN = <routine trigger token>   # dedicated token generated by the Claude Routine
```
See `.env.example`. **Never** put the Retell key in a browser or chat.

When a call originates from a TickTick task, the calling assistant can pass
`tracking.ticktick_task_id` to `place_call`. Callwright stores that opaque ID
in Retell's storage-only metadata, preserves it through automatic retries, and
uses the final `call_analyzed` webhook to wake the configured Claude Routine.
The Routine URL and token are optional; hourly polling remains the fallback.

#### 3. Deploy
The root `Dockerfile` is for the Retell server:
```bash
docker build -t callwright .
docker run -p 8787:8787 --env-file .env callwright
```
Or point the host at this repo (it auto-detects the Dockerfile). Mount a volume at the app dir so `config.json` / `scenario-profiles.json` persist across restarts.

No-Docker alternative: install from npm on the host and run the binary directly (point `CALLWRIGHT_DATA_DIR` at your persistent volume so runtime state survives restarts):
```bash
npm install -g callwright
CALLWRIGHT_DATA_DIR=/data callwright-retell     # reads RETELL_API_KEY / MCP_AUTH_TOKEN from env
```

#### 4. First-run setup over MCP (no webpage needed)
Do setup **in chat**:
1. Connect the server (below).
2. Ask the assistant to call `configure` with `run_provisioning: true` and your name + callback number. That verifies the key, selects your Retell number, creates the generic agent, and saves your profile.
3. `get_setup_status` should now report `ready: true`.

(Or run `node init.js` once on the host shell if you prefer.)
