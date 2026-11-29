// End-of-call rules and inbound message clean-up. Pure; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { endReason, DEFAULT_LIMITS as L } from "../src/endrules.mjs";
import { finalizeInboundMessage } from "../src/analyze.mjs";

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
