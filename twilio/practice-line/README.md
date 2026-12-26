# Practice phone line

Scripted menus for testing Callwright at any hour without calling a real business. There are two ways to play them:

- **Locally, with no phone call.** The real provider and the real OpenAI models run on your machine against a simulated Twilio connection. Start here.
- **By phone.** A small Cloudflare Worker answers its own Twilio number. Use it to check what a simulation can't: carrier audio, Twilio's voicemail detection and real keypad tones.

Neither touches the live Callwright server, its data or its phone numbers.

## Scenarios

They are in [scenarios.mjs](scenarios.mjs), each with a goal, the keys that should be pressed and the facts that should come back.

| Name | What happens |
|---|---|
| `records-open` | Five menus, then the steps are read out, then staff are called |
| `records-closed` | The same menus, then "our office is now closed", the hours, a mention of voicemail, and a hangup |
| `records-closed-steps` | The closed notice, with the wanted steps after it |
| `records-missed-offer` | The first transfer offer takes no key and the menu comes back |
| `holiday-menu` | A holiday closing notice followed by a working menu |
| `person-after-menu` | A hotel menu, ringing, then a person who answers one question |

The person is scripted. They give the same reply to whatever is said, so use this to test reaching a person, not holding a conversation. The goodbye in `records-closed` is a guess, because no real call has heard it.

## Run locally

```sh
OPENAI_API_KEY=... node twilio/eval/practice-call.mjs records-closed --runs 3
```

Behind an HTTPS proxy, also set `NODE_USE_ENV_PROXY=1`. Name no scenario to run them all. Calls play in real time, so a records call takes about three minutes. The models read a menu slightly differently each time, so judge a change on several runs.

Add `--script` to leave out the live model on silent scenarios. Callwright then reads the script's own words as they play, and only the text model is real. That suits a network that blocks WebSockets, such as a Claude cloud session, but it cannot show a misheard word or test anything Callwright says.

To see how a call copes when the text model stops answering, add `--stall requester:3`. The first three checks made once the line reaches the `requester` step then get no answer, as on a clinic call of December 26, 2026.

Each result shows the keys the line received, the outcome, who hung up, and the words heard in the last step. `cutOff: true` means that step was still playing. Results and generated speech go in `results/practice/`, which git ignores. Speech is generated once per phrase and then reused.

A local call skips Twilio's voicemail detection. It uses the default models and settings in this repository plus silent navigation V2, not the live app's secrets.

## Set up the phone line once

1. Run `npx wrangler deploy` in this folder.
2. Run `npx wrangler secret put KEY` with a long random string, and `npx wrangler secret put CALLERS` with the numbers Callwright calls from, separated by commas. Every other caller is rejected.
3. Buy a Twilio number. Set "A call comes in" to `https://<worker address>/<KEY>/start` and "Call status changes" to `https://<worker address>/<KEY>/status`, both HTTP POST.

Under the default dial policy, also add the number to `CALLWRIGHT_ALLOWED_NUMBERS` and restart Callwright. Do not add it to `TWILIO_EXTRA_NUMBERS`. Callwright refuses to call its own numbers.

## Run a test by phone

1. Choose the line: `npx wrangler deploy --var SCENARIO:records-closed`.
2. Call `place_call` with the scenario's goal and `test_to` set to the practice number. For the `navigate` scenarios set `scenario_details.phone_menu_mode` to `navigate`. Give Callwright no hint about the menu. Check the read-back, then call `place_call` again with `confirm: true` to dial.
3. Compare the outcome with the scenario's `expect`. The Worker logs show every key the line received, when it moved on, and when Callwright hung up.

The line logs a key only while a menu is listening. During a transfer message or a missed offer it hears nothing, so read those keys from Callwright's own record.
