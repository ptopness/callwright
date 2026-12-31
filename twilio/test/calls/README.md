# Saved real calls

Every case here is a call Callwright really made, failures included, with the outcome it should have had. `npm test` replays all of them, so they run on every pull request and before every deploy. They use no network, phone or paid AI. A case that tries to reach the network fails.

```
npm run calls                                  # all of them, with how long each key took
npm run calls -- berlin                        # only the matching ones
npm run calls -- --src ../other/twilio/src     # the same calls on another checkout
```

## What is real and what isn't

The whole app runs: prompts, menu code, timers, Twilio messages and hang-up rules. Three things around it are stand-ins, and time is pretend, so a ten-minute call takes about a second.

| Stand-in | File | How it behaves |
| --- | --- | --- |
| The phone line | `line.mjs` | Plays the recording at the speed of the saved calls, obeys keys, and has people who hang up after waiting in silence |
| The AI that reads menus | `reader.mjs` | Gives the choices saved with the case, after the delays real checks had. It only sees the words in the request |
| The AI voice | `voice.mjs` | Says the saved lines and follows Callwright's instructions. It thinks a muted line was said, like the real one |

Each call is replayed five times ("takes"), answering a little later each time and shifting the AI's delays, because small differences in timing decided several real calls. Gaps and delays that weren't recorded are estimates.

**So these can't tell you** whether a changed prompt makes the real AI choose differently, or how the real voice will sound or time itself. That needs the live model, which costs money.

## Adding a call

Add a case to `cases.mjs`. This repository is public: keep a business's recording word for word, but replace people's names, the caller's details and any account number.

- `steps`: what the line plays. `kind` is `menu`, `recording`, `hold`, `voicemail` or `person`. `keys` says where each key leads, `then` what follows after `after` seconds. For a spoken menu, `hears` is what it must hear first. Otherwise it asks once more, then hangs up.
- `options`: what the AI chose from that menu, best first, quoted exactly. `needs` is for a choice it makes only if the prompt tells it something.
- `replies`: what a person says once they have heard words matching `to`, and what the voice says next. `patience` is how many seconds of silence they accept.
- `mode`: what the caller wanted, not a setting. `jobFor` is the only place that turns it into settings.
- `expect`: the right outcome. `check.mjs` lists what can be checked.
- `late`: keys known to go out too slowly today, with the most seconds allowed. It stops them getting worse. Lower or delete it when they get faster. Don't raise it to make a test pass.

A case from a failed call should fail on the code that made the call. Check that with `--src` before relying on it.
