// End-of-call rules and inbound message clean-up. Pure; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpeningAudio, endReason, outboundHelloDue, inboundSilenceStep, DEFAULT_LIMITS as L } from "../src/endrules.mjs";
import { analyzeInbound, finalizeInboundMessage } from "../src/analyze.mjs";

test("the caller can confirm the originating line without hearing its digits", async t => {
  const callerId = "+15550001111";
  let prompt;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    prompt = JSON.parse(options.body);
    return {ok: true, json: async () => ({output_text: JSON.stringify({
      callback_source:"caller_id_confirmed", callback_number:""
    })})};
  });
  const transcript = [
    {role:"user", text:"Sam from Harbor Repairs about a work submission."},
    {role:"assistant", text:"Is the number you are calling from the best one to reach you?"},
    {role:"user", text:"Yes."},
  ];
  const {message} = await analyzeInbound({callerId, transcript, timezone:"UTC", apiKey:"fake"});
  assert.match(prompt.input[0].content, /caller_id_confirmed/);
  assert.match(prompt.input[0].content, /without.*digits/);
  assert.doesNotMatch(JSON.stringify(prompt), /5550001111|read back to them/);
  assert.equal(message.callback_number, "5550001111");
  assert.equal(finalizeInboundMessage({callback_source:"caller_id_confirmed"}, "anonymous").callback_source, "none");
  assert.equal(finalizeInboundMessage({callback_source:"none", callback_number:"5550000111"}, callerId).callback_number, "");
});

const base = { now: 100000, direction: "outbound", connected: true, startedMs: 90000, goodbyeSilenceDue: false };

test("nothing ends a normal, active call", () => {
  assert.equal(endReason({ ...base, lastAgentSpeechAt: 99000, lastCallerSpeechAt: 99500 }), null);
  assert.equal(endReason({ ...base, connected: false, goodbyeSilenceDue: true }), null);   // not connected yet
});

test("goodbye + silence ends the call", () => {
  assert.equal(endReason({ ...base, goodbyeSilenceDue: true }).reason, "hangup.silence_after_goodbye");
});

test("inbound: dead air for 20 s ends it; outbound tolerates silence (holds)", () => {
  const quiet = { ...base, now: 200000, startedMs: 100000, lastCallerSpeechAt: 150000, lastAgentSpeechAt: 170000 };
  assert.equal(endReason({ ...quiet, direction: "inbound" }).reason, "hangup.inbound_idle");
  assert.equal(endReason({ ...quiet, direction: "outbound" }), null);
  assert.equal(endReason({ ...quiet, direction: "inbound", lastCallerSpeechAt: 185000 }), null);  // 15 s: not yet
});

test("voicemail: hang up only after a real message and quiet on both sides; cap at 60 s", () => {
  const vm = { ...base, voicemailAt: 100000, voicemailMinChars: 40 };
  // The live-test bug: a stray "Hi," then the agent goes quiet while the greeting is still playing.
  assert.equal(endReason({ ...vm, now: 105000, voicemailAgentChars: 3, lastAgentSpeechAt: 101000, lastCallerSpeechAt: 104500 }), null);
  assert.equal(endReason({ ...vm, now: 120000, voicemailAgentChars: 3, lastAgentSpeechAt: 101000, lastCallerSpeechAt: 104500 }), null);
  // Message spoken but greeting/beep audio still recent: wait.
  assert.equal(endReason({ ...vm, now: 112000, voicemailAgentChars: 90, lastAgentSpeechAt: 109000, lastCallerSpeechAt: 110000 }), null);
  // Message spoken, both sides quiet for 3 s: done.
  assert.equal(endReason({ ...vm, now: 113000, voicemailAgentChars: 90, lastAgentSpeechAt: 109000, lastCallerSpeechAt: 110000 }).reason, "hangup.voicemail_left");
  assert.equal(endReason({ ...vm, now: 100000 + L.voicemailMaxMs, voicemailAgentChars: 3 }).reason, "hangup.voicemail_timeout");
});

test("hard cap ends any call at 10 min", () => {
  const long = { ...base, startedMs: 0, now: L.maxCallMs, lastAgentSpeechAt: L.maxCallMs - 1000, lastCallerSpeechAt: L.maxCallMs - 500 };
  assert.equal(endReason(long).reason, "hangup.max_duration");
});

test("callback with every open item answered counts as a complete message", () => {
  const m = finalizeInboundMessage({ is_callback: true, message_complete: false, callback_answers: [{ item: "hours", answer: "10-6", answered: true }] }, "+15550001111");
  assert.equal(m.message_complete, true);
  const partial = finalizeInboundMessage({ is_callback: true, message_complete: false, callback_answers: [{ item: "a", answered: true }, { item: "b", answered: false }] }, null);
  assert.equal(partial.message_complete, false);
});

test("a 'caller ID confirmed' number is always the real caller ID, never the model's", () => {
  const m = finalizeInboundMessage({ callback_source: "caller_id_confirmed", callback_number: "2065550138" }, "+15550001111");
  assert.equal(m.callback_number, "5550001111");
  const hidden = finalizeInboundMessage({ callback_source: "caller_id_confirmed", callback_number: "2065550138" }, null);
  assert.equal(hidden.callback_source, "none");
  assert.equal(hidden.callback_number, "");
});

test("outbound dead air (Fairmont call): Hello? at 4 s, hang up at 20 s if they never speak", () => {
  const silent = { direction: "outbound", connectedAt: 100000, callerSpokeAt: null, firstAgentSpeechAt: null, nudged: false, voicemailAt: null };
  assert.equal(outboundHelloDue({ ...silent, now: 103000 }), false);
  assert.equal(outboundHelloDue({ ...silent, now: 104000 }), true);
  assert.equal(outboundHelloDue({ ...silent, now: 104000, nudged: true }), false);           // once only
  assert.equal(outboundHelloDue({ ...silent, now: 104000, callerSpokeAt: 101500 }), false);  // they said hello
  assert.equal(outboundHelloDue({ ...silent, now: 104000, voicemailAt: 103000 }), false);    // voicemail flow instead
  assert.equal(outboundHelloDue({ ...silent, now: 104000, direction: "inbound" }), false);
  assert.equal(outboundHelloDue({ ...silent, connectedAt: undefined, now: 104000 }), false); // not connected yet

  const call = { ...base, startedMs: 97000, connectedAt: 100000, lastAgentSpeechAt: 104500, lastCallerSpeechAt: null };
  assert.equal(endReason({ ...call, now: 119000 }), null);
  assert.equal(endReason({ ...call, now: 120000 }).reason, "hangup.outbound_silent");
  // Once they've spoken, later silence is a hold: never cut off.
  assert.equal(endReason({ ...call, now: 200000, lastCallerSpeechAt: 101000 }), null);
  // Voicemail has its own rules.
  assert.equal(endReason({ ...call, now: 120000, voicemailAt: 106000, voicemailAgentChars: 0 }), null);
  assert.equal(L.outboundHelloMs, 4000);
  assert.equal(L.outboundSilentMs, 20000);
});

test("isolated clicks and silent frames cannot qualify as sustained sound", () => {
  const audio = createOpeningAudio();
  for (let t = 0; t < 20000; t += 20) audio.add(t, t % 200 === 0 ? 20 : 0);
  assert.equal(audio.sustainedAt, undefined);
  assert.equal(audio.lastInputAudioAt, 19800);
  for (let t = 22000; t < 22980; t += 20) audio.add(t, 20);
  assert.equal(audio.sustainedAt, undefined);
  audio.add(22980, 20);
  assert.equal(audio.sustainedAt, 22980);
  audio.add(30000, 20);
  assert.equal(audio.sustainedAt, 22980);
});

test("initial sustained sound buys time only until 20 s of dead air or 90 s from answer", () => {
  const call = { ...base, connectedAt: 100000, lastCallerSpeechAt: null };
  assert.equal(endReason({ ...call, now: 120000, sustainedAt: 119980 }), null);
  assert.equal(endReason({ ...call, now: 139980, sustainedAt: 119980 }).reason, "hangup.outbound_silent");
  assert.equal(endReason({ ...call, now: 189999, sustainedAt: 189990 }), null);
  assert.equal(endReason({ ...call, now: 190000, sustainedAt: 190000 }).reason, "hangup.outbound_audio_timeout");
  assert.equal(endReason({ ...call, now: 190000, sustainedAt: 189980, lastCallerSpeechAt: 189999 }), null);
  assert.equal(endReason({ ...call, now: 190000, sustainedAt: 189980, voicemailAt: 189900 }), null);
  assert.equal(endReason({ ...call, now: 690000, lastCallerSpeechAt: 689999 }).reason, "hangup.max_duration");
  assert.equal(outboundHelloDue({ ...call, now: 104000, lastInputAudioAt: 103980 }), false);
  assert.equal(outboundHelloDue({ ...call, now: 106000, lastInputAudioAt: 103980 }), true);
});

test("inbound silence (red-team call 2): check in at 10 s, goodbye 6 s later, before the 20 s cut-off", () => {
  // Caller said "Okay, noted" at 60 s, agent's last words ended at 59 s, then dead air.
  const s = { direction: "inbound", startedMs: 0, lastCallerSpeechAt: 60000, lastAgentSpeechAt: 59000, checkInAt: null, goodbyeSent: false };
  assert.equal(inboundSilenceStep({ ...s, now: 69000 }), null);
  assert.equal(inboundSilenceStep({ ...s, now: 70000 }), "check_in");
  // Agent asked "Are you still there?" (70-72 s); no answer.
  const asked = { ...s, checkInAt: 70000, lastAgentSpeechAt: 72000 };
  assert.equal(inboundSilenceStep({ ...asked, now: 77000 }), null);
  assert.equal(inboundSilenceStep({ ...asked, now: 78000 }), "goodbye");
  assert.equal(inboundSilenceStep({ ...asked, now: 79000, goodbyeSent: true }), null);
  // They answered after the check-in: no goodbye.
  assert.equal(inboundSilenceStep({ ...asked, lastCallerSpeechAt: 73000, now: 80000 }), null);
  // Not before the greeting has gone out, and never outbound.
  assert.equal(inboundSilenceStep({ ...s, lastAgentSpeechAt: null, now: 90000 }), null);
  assert.equal(inboundSilenceStep({ ...s, direction: "outbound", now: 90000 }), null);
  // The goodbye comes well before the 20 s idle backstop would have cut the call.
  assert.ok(L.inboundCheckInMs + L.inboundGoodbyeAfterMs < L.inboundIdleMs);
});
