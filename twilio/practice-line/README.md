# Practice phone line

A phone number that plays a scripted menu, so Callwright can be tested at any hour without calling a real business. It is a small Cloudflare Worker with its own Twilio number. It never touches the live Callwright server, its data or its phone numbers.

## Scenarios

They are in [scenarios.mjs](scenarios.mjs), each with a goal, the keys that should be pressed and the facts that should come back.

| Name | What happens |
|---|---|
| `records-open` | Five menus, then the steps are read out, then staff are called |
| `records-closed` | The same menus, then "our office is now closed", the hours, and a hangup |
| `records-closed-steps` | The closed notice, with the wanted steps after it |
| `records-missed-offer` | The first transfer offer takes no key and the menu comes back |
| `holiday-menu` | A holiday closing notice followed by a working menu |
| `person-after-menu` | A hotel menu, ringing, then a person who answers one question |

The person is scripted. They give the same reply to whatever is said, so use this to test reaching a person, not holding a conversation. The ending of `records-closed` is a guess, because no real call has heard it.

## Set up once

1. Run `npx wrangler deploy` in this folder.
2. Run `npx wrangler secret put KEY` with a long random string, and `npx wrangler secret put CALLERS` with the numbers Callwright calls from, separated by commas. Every other caller is rejected.
3. Buy a Twilio number. Set "A call comes in" to `https://<worker address>/<KEY>/start` and "Call status changes" to `https://<worker address>/<KEY>/status`, both HTTP POST.

Do not add the number to `TWILIO_EXTRA_NUMBERS`. Callwright refuses to call its own numbers.

## Run a test

1. Choose the line: `npx wrangler deploy --var SCENARIO:records-closed`.
2. Call `place_call` with the scenario's goal and `test_to` set to the practice number. For the `navigate` scenarios set `scenario_details.phone_menu_mode` to `navigate`. Give Callwright no hint about the menu.
3. Compare the outcome with the scenario's `expect`. The Worker logs show every key the line received, when it moved on, and when Callwright hung up.

The line logs a key only while a menu is listening. During a transfer message or a missed offer it hears nothing, so read those keys from Callwright's own record.
