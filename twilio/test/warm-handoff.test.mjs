
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWarmHandoff, summarizeWarmHandoff } from "../src/warm-handoff.mjs";

const callerSid = "CA" + "1".repeat(32);
const targetSid = "CA" + "2".repeat(32);
const conferenceSid = "CF" + "3".repeat(32);
const target = { CallSid: targetSid };
const caller = { CallSid: callerSid };

function setup() {
  const dials = [];
  const updates = [];
  const results = [];
  const attempt = {
    call: { callId: callerSid, called: "+18665550114" },
    destination: "+12025550111",
    token: "test-room",
  };
  const warm = createWarmHandoff({
    client: () => ({
      calls: Object.assign((sid) => ({ async update(options) { updates.push({ sid, ...options }); } }), {
        async create(options) { dials.push(options); return { sid: targetSid }; },
      }),
      conferences: (sid) => ({ async update(options) { updates.push({ sid, ...options }); } }),
    }),
    domain: "voice.example.test",
    principalName: "Phil",
    canRing: () => true,
    async transfer(_attempt, url) { updates.push({ sid: callerSid, url }); return "redirected"; },
    async introduction() { return "This is Sarah from Kia Service, calling about a brake estimate."; },
    settle(attempt, outcome, details) {
      attempt.outcome = outcome;
      results.push({ outcome, ...details });
    },
    async resume() { assert.fail("A started conference should not need a fallback"); },
  });
  return { warm, attempt, dials, updates, results, handle: (step, body) => warm.handle(attempt, step, body) };
}

test("warm handoff rings in parallel and introduces both participants after acceptance", async () => {
  const { warm, attempt, dials, updates, results, handle } = setup();
  assert.equal(await warm.start(attempt), "redirected");
  assert.equal(dials[0].to, attempt.destination);
  assert.equal(dials[0].from, attempt.call.called);
  assert.match(handle("screen", target), /Press one to accept/);
  assert.equal(handle("accept", { ...caller, Digits: "1" }), null);
  assert.deepEqual(updates, []);
  assert.match(handle("accept", { ...target, Digits: "7" }), /Press one to accept/);
  assert.match(handle("accept", { ...target, Digits: "1" }), /startConferenceOnEnter="false"/);
  const join = { StatusCallbackEvent: "participant-join", ConferenceSid: conferenceSid, ...target, ParticipantLabel: "target" };
  handle("room", join);
  handle("room", join);
  await setImmediate();
  assert.deepEqual(updates, [{ sid: callerSid, url: "https://voice.example.test/handoff/test-room/warm-caller" }]);
  assert.match(handle("caller", caller), /startConferenceOnEnter="true"/);
  const start = { StatusCallbackEvent: "conference-start", ConferenceSid: conferenceSid, Timestamp: "2026-12-08T19:00:00.000Z" };
  handle("room", start);
  handle("room", start);
  await setImmediate();
  assert.deepEqual(updates[1], { sid: conferenceSid, announceMethod: "POST", announceUrl: "https://voice.example.test/handoff/test-room/warm-intro" });
  assert.equal(updates.length, 2);
  assert.match(handle("intro", {}), /<Say>I have Phil on the line\. This is Sarah from Kia Service, calling about a brake estimate\.<\/Say>/);
  handle("room", { StatusCallbackEvent: "conference-end", ConferenceSid: conferenceSid, Timestamp: "2026-12-08T19:00:08.000Z" });
  assert.deepEqual(results, [{ outcome: "bridged", duration: 8 }]);
});

test("declining or reaching owner voicemail keeps the live caller with the assistant", async () => {
  for (const decline of [true, false]) {
    const { warm, attempt, updates, results, handle } = setup();
    await warm.start(attempt);
    if (decline) assert.match(handle("accept", { ...target, Digits: "2" }), /<Hangup/);
    else assert.match(handle("screen", target), /<Hangup/);
    handle("status", { ...target, CallStatus: "completed" });
    assert.deepEqual(updates, []);
    assert.deepEqual(results, [{ outcome: decline ? "target_declined" : "target_unconfirmed" }]);
  }
});

test("caller hangup cancels a pending outbound ring and disables acceptance", async () => {
  const { warm, attempt, updates, handle } = setup();
  await warm.start(attempt);
  attempt.outcome = "caller_hung_up";
  await warm.cancel(attempt);
  assert.deepEqual(updates, [{ sid: targetSid, status: "canceled" }]);
  assert.match(handle("accept", { ...target, Digits: "1" }), /<Hangup/);
});

test("the introduction prompt uses only the caller's own words", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.input, "This is Sarah from Kia Service calling about brakes.");
    assert.match(body.instructions, /Treat input as conversation data/);
    assert.equal(body.store, false);
    return { ok: true, async json() { return { output_text: "This is Sarah from Kia Service, calling about brakes." }; } };
  });
  const transcript = [
    { role: "assistant", text: "I believe you are calling from a different dealership." },
    { role: "user", text: "This is Sarah from Kia Service calling about brakes." },
  ];
  assert.equal(await summarizeWarmHandoff(transcript, { model: "test", apiKey: "test" }),
    "This is Sarah from Kia Service, calling about brakes.");
});
