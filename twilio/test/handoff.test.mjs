// Warm handoff: the realtime voice keeps the caller company, Twilio speaks the
// owner's private brief, and <Say> reaches the caller only on a fallback command.
import { withHoldOpening } from "../src/brief.mjs";
import { handoffWaitLine } from "../src/handoff.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import twilio from "twilio";
import { inboundInstructions } from "../src/inbound.mjs";
import {
  conferenceTwiml, connectingLine, containsSay, fallbackSayTwiml,
  handoffIdleAnchor, handoffLineSpoken, handoffSnapshot, initialHandoffState, reduceHandoff,
  shouldAnchorActivity, hybridHoldLine,
  suppressInboundIdle, pausedForMove,
} from "../src/handoff.mjs";
import { ownerBrief, ownerScreenTwiml } from "../src/handoff-brief.mjs";
import { createHandoffRules } from "../src/handoff-rules.mjs";
import { createHandoffController } from "../src/handoff-controller.mjs";

const timing = {
  ringTimeoutMs: 45000, acceptTimeoutMs: 20000, comfortMs: 10000,
};

function drive(events, extra = {}) {
  let state = initialHandoffState({
    attemptId: "attempt-1", callSid: "CA1", principalName: "Phil", source: "screened_caller",
    realtimeAlive: true, timing, ...extra,
  });
  const commands = [];
  for (const event of events) {
    const result = reduceHandoff(state, event);
    state = result.state;
    commands.push(...result.commands);
  }
  return { state, commands };
}

for (const mode of ["short", "original"]) test("hybrid retains upfront disclosure for " + mode, () => {
  assert.equal(hybridHoldLine({ name: "Alex" }, {}, mode, { replyStarted: true }),
    "I'm an AI assistant. Could you hold for just a moment while I bring them on the line?");
  assert.match(hybridHoldLine({ name: "Alex" }, {}, mode), /I'm an AI assistant calling on behalf of Alex/);
  assert.match(hybridHoldLine({ anonymous: true, name: "Alex" }, {}, mode), /I'm an AI assistant\. Could/);
});

test("hybrid handoff respects a shortened or omitted caller identity", () => {
  const config = { principalName: "Alex", outboundName: "Alex Example", ownerObjectPronoun: "him" };
  assert.match(hybridHoldLine({ name: "Alex" }, config, "on_request"), /behalf of Alex\. Could/);
  assert.equal(hybridHoldLine({}, config, "on_request"), undefined);
  assert.equal(hybridHoldLine({ anonymous: true }, config, "on_request"), undefined);
  assert.equal(hybridHoldLine({ anonymous: true, name: "Alex" }, config, "on_request", { replyStarted: true }),
    "Could you hold for just a moment while I bring the person I'm calling for on the line?");
});

test("only a named hybrid handoff uses the approved hold request, once", () => {
  const line = "Hi, I'm calling on behalf of Alex Example. Could you hold for just a moment while I bring him on the line?";
  const start = { type: "start", now: 1, hybridOpening: line };
  const { commands } = drive([start], { source: "hybrid" });
  assert.deepEqual(commands.filter(c => c.line).map(c => c.line), [line]);
  assert.equal(drive([start]).commands[0].line, "Connecting you to Phil now.");
  assert.equal(drive([start], { source: "callback_rule" }).commands[0].line, "Connecting you to Phil now.");
  assert.ok(!drive([{ ...start, alreadySpoken: true }], { source: "hybrid" }).commands.some(c => c.line));
});

test("hybrid decline closes politely without inbound message taking", () => {
  const { state, commands } = drive([
    { type: "start", now: 1 }, { type: "owner_answered", now: 20 },
    { type: "owner_key", digit: "2", now: 40 },
  ], { source: "hybrid" });
  assert.equal(state.outcome, "declined");
  assert.match(spoken(commands), /end_call/);
  assert.doesNotMatch(spoken(commands), /offer to take a message/);
});

function spoken(commands) {
  return commands.filter((cmd) => cmd.type === "commentary").map((cmd) => cmd.content).join("\n");
}

function callerTwiml(commands) {
  return commands.filter((cmd) => cmd.type === "caller_twiml").map((cmd) => cmd.twiml);
}

test("the owner hears who is waiting and both keys as soon as they answer", () => {
  assert.equal(ownerBrief({ screening: { name: "Sam", reason: "a brake estimate" } }),
    "The caller says their name is Sam. Reason for the call: a brake estimate.");
  assert.equal(ownerBrief({ label: "Kia service", evidence: "Matched your voicemail." }), "Callwright is connecting Kia service. Matched your voicemail.");
  assert.equal(ownerBrief(), "Callwright is connecting an incoming caller.");
  const twiml = ownerScreenTwiml({ brief: ownerBrief({ label: "A & B" }), action: "https://voice.example.test/key?a=1", timeout: 10 });
  assert.match(twiml, /<Response><Gather [^>]*timeout="10"[^>]*><Say>Callwright is connecting A &amp; B\.<\/Say><Say>Press one to accept, or two to decline\.<\/Say><\/Gather><Hangup\/><\/Response>$/);
  const room = conferenceTwiml("handoff-attempt-1");
  assert.equal(containsSay(room), false);
  assert.match(room, /waitUrl=""/);
  assert.match(room, /beep="false"/);
});

test("the Dec 9 lines are commentary while the realtime session is alive", () => {
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: false },
    { type: "tick", now: 10000, quietForMs: 10000 },
    { type: "tick", now: 20000, quietForMs: 10000 },
    { type: "tick", now: 30000, quietForMs: 10000 },
    { type: "owner_answered", now: 31000 },
    { type: "owner_key", digit: "1", now: 34100 },
    { type: "bridge_ok", now: 36100 },
  ], { ruleId: "rule-1" });
  const said = spoken(commands);
  assert.match(said, new RegExp(connectingLine("Phil").replace(/[.]/g, "\\.")));
  assert.match(said, /I'm still trying to reach Phil\./);
  assert.match(said, /Thanks for your patience\./);
  assert.match(said, /One more moment, please\./);
  assert.doesNotMatch(said, /Are you still there/);
  assert.match(commands.map((cmd) => cmd.content || "").join("\n"), /Stay in conversation with the caller/);
  // The only Say the caller hears is the line that moves them to the conference.
  assert.equal(callerTwiml(commands).length, 1);
  assert.match(callerTwiml(commands)[0], /<Say>Thanks for holding\. Phil is on the line now\.<\/Say><Dial><Conference/);
  assert.equal(commands.filter((cmd) => cmd.type === "consume_rule").length, 1);
  assert.equal(state.phase, "bridged");
  const view = handoffSnapshot(state, 36100);
  assert.equal(view.status, "bridged");
  assert.equal(view.phase, "answered");
  assert.equal(view.outcome, "bridged");
  assert.equal(view.source, "screened_caller");
  assert.equal(view.resumed_message_taking, false);
  assert.equal(view.retryable, false);
  assert.equal(view.duration_seconds, 36);
});

test("a missed owner returns to message-taking in the realtime voice", () => {
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_ended", status: "no-answer", now: 20000 },
  ]);
  assert.equal(state.phase, "resumed");
  assert.equal(state.outcome, "no_answer");
  assert.match(spoken(commands), /didn't pick up/);
  assert.equal(callerTwiml(commands).length, 0);
  assert.equal(handoffSnapshot(state).resumed_message_taking, true);
  assert.equal(commands.some((cmd) => cmd.type === "hangup_owner"), true);
});

test("Say is used only when the realtime session cannot speak", () => {
  const dead = drive([
    { type: "start", now: 0, alreadySpoken: false },
    { type: "tick", now: 10000, quietForMs: 10000 },
  ], { realtimeAlive: false });
  assert.ok(callerTwiml(dead.commands).length >= 2);
  assert.ok(callerTwiml(dead.commands).every(containsSay));
  assert.ok(dead.commands.filter((cmd) => cmd.type === "caller_twiml").every((cmd) => cmd.fallback === true));
  assert.ok(callerTwiml(dead.commands).every((twiml) => /<Redirect method="POST"/.test(twiml)));
  assert.equal(dead.commands.some((cmd) => cmd.type === "commentary"), false);

  assert.match(fallbackSayTwiml("Phil & co", { conferenceName: "handoff-1" }), /Phil &amp; co/);
  const held = fallbackSayTwiml("Still here.", { holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.match(held, /<Redirect method="POST">https:\/\/voice\.example\.test\/handoff\/caller-hold<\/Redirect>/);
  assert.doesNotMatch(held, /Pause length="2"/);
});

test("an owner hangup while joining does not bridge or consume the rule", () => {
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "owner_key", digit: "1", now: 2000 },
    { type: "owner_ended", status: "completed", now: 3000 },
    { type: "bridge_ok", now: 4000 },
  ], { ruleId: "rule-1" });
  assert.equal(state.phase, "resumed");
  assert.equal(state.outcome, "declined");
  assert.match(spoken(commands), /hung up before you were connected/);
  assert.equal(commands.some((cmd) => cmd.type === "consume_rule"), false);
});

test("an owner who accepts but never joins does not hold the caller forever", () => {
  const events = [{ type: "start", now: 0 }, { type: "owner_answered", now: 1000 }, { type: "owner_key", digit: "1", now: 2000 }];
  assert.equal(drive([...events, { type: "tick", now: 9000 }]).state.phase, "bridging");
  assert.equal(drive([...events, { type: "tick", now: 10000 }]).state.outcome, "failed");
  // Once the owner is in the room, a slow caller redirect must not hang up on them.
  assert.equal(drive([...events, { type: "owner_joined", now: 9000 }, { type: "tick", now: 30000 }]).state.phase, "bridging");
});

test("a caller whose stream fails after press 1 is held for the bridge", () => {
  const events = [{ type: "start", now: 0 }, { type: "owner_answered", now: 1000 }, { type: "owner_key", digit: "1", now: 2000 }];
  const lost = { type: "caller_media_lost", now: 2500 };
  const extra = { holdUrl: "https://voice.example.test/handoff/caller-hold" };
  const held = drive([...events, lost], extra);
  assert.equal(held.state.phase, "bridging");
  assert.equal(held.commands.some((cmd) => cmd.type === "hangup_owner"), false);
  assert.match(held.commands.at(-1).twiml, /<Redirect method="POST">[^<]*caller-hold/);
  // The conference redirect is already on its way, so a hold must not follow it.
  const before = drive([...events, { type: "owner_joined", now: 2400 }], extra).commands.length;
  assert.equal(drive([...events, { type: "owner_joined", now: 2400 }, lost], extra).commands.length, before);
});

test("the owner prompt names an organization and # does not end it", () => {
  assert.equal(ownerBrief({ source: "screened_caller", screening: { name: "Dana", organization: "Acme Co.", reason: "a quote" } }),
    "The caller says their name is Dana, from Acme Co. Reason for the call: a quote.");
  assert.match(ownerScreenTwiml({ brief: "Hi.", action: "/x" }), /finishOnKey=""/);
});

test("press 1 bridges at once, press 2 declines and other digits do neither", () => {
  const start = { type: "start", now: 0, alreadySpoken: true }, answered = { type: "owner_answered", now: 1000 };
  const key = (digit) => ({ type: "owner_key", digit, now: 1100 });
  assert.equal(drive([start, answered, key("1")]).state.phase, "bridging");
  // The key can reach us before Twilio's answered callback.
  assert.equal(drive([start, key("1")]).state.phase, "bridging");
  assert.equal(drive([start, answered, key("5")]).state.phase, "screening");
  // A replayed prompt gets its own full deadline.
  const replayed = [start, answered, { ...key("5"), now: 20000 }];
  assert.equal(drive([...replayed, { type: "tick", now: 39000 }]).state.phase, "screening");
  assert.equal(drive([...replayed, { type: "tick", now: 40000 }]).state.outcome, "declined");
  for (const source of ["hybrid", "screened_caller"]) {
    const declined = drive([start, answered, key("2")], { source });
    assert.equal(declined.state.outcome, "declined");
    assert.equal(declined.commands.some((cmd) => cmd.type === "hangup_owner"), true);
  }
  assert.equal(suppressInboundIdle("ringing"), true);
  assert.equal(suppressInboundIdle("screening"), true);
  assert.equal(suppressInboundIdle("bridging"), true);
  assert.equal(suppressInboundIdle("bridged"), false);
  assert.equal(handoffLineSpoken("Thanks, Eve — connecting you to Phil now.", "Phil"), true);
  assert.equal(handoffLineSpoken("I can take a message.", "Phil"), false);
});

test("one accepted bridge consumes the whole callback rule", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "handoff-rules-"));
  const rules = createHandoffRules({ file: path.join(dir, "rules.json"), ownerNumber: "+15550001111", now: () => 1_000 });
  assert.equal(rules.arm({ targetNumber: "+15555550999", callerNumber: "+15550002222" }).status, "target_not_configured");
  assert.equal(rules.arm({ targetNumber: "+15550001111" }).status, "caller_required");
  const armed = rules.arm({
    targetNumber: "+1 (555) 000-1111",
    callerNumbers: ["+15550002222", "+15550003333"],
    label: "Eve",
    evidence: "asked to be connected",
    expiresInHours: 4,
  });
  assert.equal(armed.status, "armed");
  assert.equal(armed.caller_count, 2);
  assert.equal(rules.match("+1 555 000 2222")?.id, armed.rule_id);
  assert.equal(rules.match("+15550009999"), null);
  const listed = rules.list();
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].caller_numbers_masked, ["***2222", "***3333"]);
  assert.equal(JSON.stringify(listed).includes("5550001111"), false);
  assert.equal(rules.consume(armed.rule_id), true);
  assert.equal(rules.match("+15550002222"), null);
  assert.equal(rules.match("+15550003333"), null);
  assert.equal(rules.cancel(armed.rule_id).status, "not_found");
  rmSync(dir, { recursive: true, force: true });
});

test("the controller briefs the owner in the dial itself and bridges on press 1", async () => {
  const cases = [
    [{ direction: "inbound" }, { source: "screened_caller", screening: { name: "John", reason: "EV9 recall" } }, /name is John\. Reason for the call: EV9 recall\.<\/Say><Say>Press one/],
    [{ direction: "inbound", handoffRule: { label: "Kia", evidence: "Recall" } }, { source: "callback_rule", ruleId: "rule-1" }, /connecting Kia\. Recall\.<\/Say><Say>Press one/],
  ];
  for (const [details, options, brief] of cases) {
    const updates = [], dials = [], joins = [];
    const controller = createHandoffController({
      enabled: true, principalName: "Phil", ownerNumber: "+15550001111", fromNumber: "+15550009999",
      publicDomain: "voice.example.test", timing,
      onConnected: (call, sid) => joins.push([call.callSid, sid]),
      telephony: {
        async dial(params) { dials.push(params); return "CAowner"; },
        async update(sid, twiml) { updates.push({ sid, twiml }); },
        async hangup() {},
      },
    });
    const call = { callSid: "CAcaller", ...details };
    const attempt = controller.begin(call, options).attempt_id;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dials.length, 1);
    assert.match(dials[0].twiml, brief);
    assert.match(dials[0].twiml, new RegExp("/handoff/owner-digit\\?attempt=" + attempt));
    controller.onOwnerStatus({ CallStatus: "answered", CallSid: "CAowner" }, attempt);
    assert.equal(controller.snapshot().phase, "screening");
    // A stray key repeats the prompt instead of leaving silence.
    assert.equal(controller.onOwnerKey("7", "CAowner"), dials[0].twiml);
    const joined = controller.onOwnerKey("1", "CAowner");
    assert.match(joined, /<Say>Connecting you now\.<\/Say><Dial><Conference .*statusCallback=/);
    // Twilio repeats a request when it loses the response. Another leg gets nothing.
    assert.equal(controller.onOwnerKey("1", "CAowner"), joined);
    assert.match(controller.onOwnerKey("1", "CAother"), /<Hangup\/>/);
    assert.equal(updates.length, 0);
    const join = (CallSid, ConferenceSid = "CF123") => controller.onOwnerConferenceJoin(
      { StatusCallbackEvent: "participant-join", CallSid, ConferenceSid }, attempt);
    join("CAowner");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(updates.map(({ sid }) => sid), ["CAcaller"]);
    assert.match(updates[0].twiml, /Phil is on the line now\.<\/Say><Dial><Conference/);
    assert.equal(call.handoffBridging, true);
    assert.equal(controller.snapshot().outcome, "bridged");
    assert.equal(controller.onOwnerKey("1", "CAowner"), joined);
    assert.equal(controller.holding(), false);
    assert.deepEqual(joins, []);
    for (const room of ["wrong", "CF123", "CF123"]) join("CAcaller", room);
    assert.deepEqual(joins, [["CAcaller", "CAowner"]]);
  }
});

test("a dead realtime session falls back to Say and is marked as such", async () => {
  const updates = [];
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { return "CAowner"; },
      async update(_sid, twiml) { updates.push(twiml); },
      async hangup() {},
    },
    modelSend: () => { throw new Error("session gone"); },
    timing,
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: false });
  await new Promise((resolve) => setImmediate(resolve));
  const said = updates.find(containsSay);
  assert.match(said, /Connecting you to Phil now/);
  assert.match(said, /<Redirect method="POST">https:\/\/voice\.example\.test\/handoff\/caller-hold<\/Redirect>/);
  assert.doesNotMatch(said, /length="2"/);
});

test("a caller who leaves while the owner leg is still being dialed does not leave that phone ringing", async () => {
  let resolveDial;
  const hungup = [];
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      dial: () => new Promise((resolve) => { resolveDial = resolve; }),
      async update() {},
      async hangup(sid) { hungup.push(sid); },
    },
    modelSend: () => {},
    timing,
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  controller.onCallerLeaving();
  resolveDial("CAowner");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(hungup, ["CAowner"]);
});

test("a failed conference redirect is not recorded as bridged and does not consume the rule", async () => {
  const consumed = [];
  const call = { callSid: "CAcaller", direction: "inbound" };
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    rules: { consume(id) { consumed.push(id); } },
    telephony: {
      async dial() { return "CAowner"; },
      async update(sid) {
        if (sid === "CAcaller") {
          const error = new Error("redirect rejected");
          error.status = 400;
          throw error;
        }
      },
      async hangup() {},
    },
    modelSend: () => {},
    timing,
  });
  controller.begin(call, { source: "callback_rule", ruleId: "rule-1", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await acceptAndJoin(controller);
  assert.notEqual(call.handoffBridging, true);
  assert.equal(controller.snapshot().status, "resumed");
  assert.deepEqual(consumed, []);
});

async function acceptAndJoin(controller) {
  const attempt = controller.snapshot().attempt_id;
  controller.onOwnerStatus({ CallStatus: "answered", CallSid: "CAowner" }, attempt);
  assert.match(controller.onOwnerKey("1", "CAowner"), /Conference/);
  controller.onOwnerConferenceJoin({ StatusCallbackEvent: "participant-join", CallSid: "CAowner", ConferenceSid: "CF123" }, attempt);
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("a lost caller redirect still returns the caller to message-taking", async () => {
  const updates = [];
  const hungup = [];
  const call = { callSid: "CAcaller", direction: "inbound" };
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    getStreamSid: () => "MZcaller",
    telephony: {
      async dial() { return "CAowner"; },
      async update(sid, twiml) {
        updates.push(twiml);
        if (sid === "CAcaller" && /Conference/.test(twiml)) {
          call.streamClosed = true;
          throw new Error("response lost");
        }
      },
      async hangup(sid) { hungup.push(sid); },
    },
    modelSend: () => {},
    timing,
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await acceptAndJoin(controller);
  assert.match(updates.at(-1), /handoff_return=1/);
  assert.equal(call.closingStreamSid, "MZcaller");
  assert.equal(call.handoffStreamIntent, "bridge");
  assert.ok(hungup.includes("CAowner"));
  assert.equal(controller.snapshot().status, "resumed");
});

test("an ambiguous caller redirect is restored before the media close arrives", async () => {
  const updates = [];
  const call = { callSid: "CAcaller", direction: "inbound" };
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    getStreamSid: () => "MZcaller",
    telephony: {
      async dial() { return "CAowner"; },
      async update(sid, twiml) {
        updates.push(twiml);
        if (sid === "CAcaller" && /Conference/.test(twiml)) throw new Error("socket hang up");
      },
      async hangup(sid) { updates.push(`hangup:${sid}`); },
    },
    modelSend: () => {},
    timing,
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await acceptAndJoin(controller);
  assert.equal(call.streamClosed, undefined);
  const restoredAt = updates.findIndex((item) => typeof item === "string" && item.includes("handoff_return=1"));
  const hungupAt = updates.findIndex((item) => item === "hangup:CAowner");
  assert.ok(restoredAt >= 0 && hungupAt > restoredAt);
  assert.equal(call.closingStreamSid, "MZcaller");
  assert.equal(call.handoffStreamIntent, "bridge");
  assert.equal(controller.snapshot().status, "resumed");
});

test("a hold still in flight cannot replace the conference redirect", async () => {
  const updates = [];
  let releaseHold;
  const call = { callSid: "CAcaller", direction: "inbound" };
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { return "CAowner"; },
      async update(sid, twiml) {
        if (sid === "CAcaller" && !releaseHold) {
          await new Promise((resolve) => { releaseHold = resolve; });
        }
        updates.push({ sid, twiml });
      },
      async hangup() {},
    },
    modelSend() {},
    modelInstruct() {},
    timing,
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  controller.onOwnerStatus({ CallStatus: "answered", CallSid: "CAowner" }, controller.snapshot().attempt_id);
  controller.onCallerSessionLost();
  for (let i = 0; i < 5 && !releaseHold; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(releaseHold, "the hold update started");
  await acceptAndJoin(controller);
  assert.equal(updates.some((item) => item.sid === "CAcaller" && /Conference/.test(item.twiml)), false);
  assert.notEqual(controller.snapshot().phase, "answered");
  releaseHold();
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const callerTwiml = updates.filter((item) => item.sid === "CAcaller").map((item) => item.twiml);
  assert.match(callerTwiml.at(-1) || "", /Conference/);
  assert.match(callerTwiml.at(0) || "", /Thanks for holding|caller-hold/);
  assert.equal(controller.snapshot().phase, "answered");
});

test("a caller hangup reported for the previous attempt ends the retry", async () => {
  const hungup = [];
  let dials = 0;
  const call = { callSid: "CAcaller", direction: "inbound" };
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { dials += 1; return `CAowner${dials}`; },
      async update() {},
      async hangup(sid) { hungup.push(sid); },
    },
    modelSend() {},
    timing,
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  const first = controller.snapshot().attempt_id;
  controller.onOwnerStatus({ CallStatus: "no-answer", CallSid: "CAowner1" }, first);
  await new Promise((resolve) => setImmediate(resolve));
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(controller.snapshot().attempt_id, first);
  controller.onCallerStatus({ CallSid: "CAcaller", CallStatus: "completed" }, first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(hungup.includes("CAowner2"));
  assert.equal(controller.snapshot().phase, "message");
});

test("restoring the caller keeps the departing stream marked until its close is observed", async () => {
  const updates = [];
  let controller;
  const call = { callSid: "CAcaller", direction: "inbound" };
  controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    getStreamSid: () => "MZcaller",
    telephony: {
      async dial() { return "CAowner"; },
      async update(sid, twiml) {
        updates.push(twiml);
        if (sid === "CAcaller" && /Conference/.test(twiml)) {
          controller.onOwnerStatus({ CallStatus: "completed", CallSid: "CAowner" }, controller.snapshot().attempt_id);
        }
      },
      async hangup() {},
    },
    modelSend: () => {},
    timing,
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await acceptAndJoin(controller);
  assert.match(updates.at(-1), /handoff_return=1/);
  assert.equal(call.closingStreamSid, "MZcaller");
  assert.equal(call.handoffBridging, true);
  assert.equal(controller.snapshot().status, "resumed");
});

test("returning to the caller restarts the idle clock", () => {
  assert.equal(handoffIdleAnchor(1000, 50000), 50000);
  assert.equal(handoffIdleAnchor(60000, 50000), 60000);
  assert.equal(shouldAnchorActivity(1000, 50000), true);
  assert.equal(shouldAnchorActivity(60000, 50000), false);
});

test("a status callback from another attempt does not end this handoff", async () => {
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: { async dial() { return "CAnew"; }, async update() {}, async hangup() {} },
    modelSend: () => {},
    timing,
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  controller.onOwnerStatus({ CallStatus: "completed", CallSid: "CAold" }, "some-other-attempt");
  assert.equal(controller.snapshot().status, "in_progress");
  assert.equal(controller.snapshot().phase, "ringing");
});

test("a dial result that arrives after the bridge does not hang up the owner", async () => {
  let resolveDial;
  const hungup = [];
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      dial: () => new Promise((resolve) => { resolveDial = resolve; }),
      async update() {},
      async hangup(sid) { hungup.push(sid); },
    },
    modelSend() {},
    modelInstruct() {},
    timing,
  });
  const call = { callSid: "CAcaller", direction: "inbound" };
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  controller.onOwnerStatus({ CallStatus: "in-progress", CallSid: "CAowner" }, controller.snapshot().attempt_id);
  assert.match(controller.onOwnerKey("1", "CAowner"), /Conference/);
  controller.onOwnerConferenceJoin({
    StatusCallbackEvent: "participant-join", CallSid: "CAowner",
  }, controller.snapshot().attempt_id);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().phase, "answered");
  resolveDial("CAowner");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(hungup, []);
});

test("an ambiguous dial failure keeps the attempt until a late owner leg can be cancelled", async () => {
  const hungup = [];
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { const error = new Error("timeout"); error.status = 504; throw error; },
      async update() {},
      async hangup(sid) { hungup.push(sid); },
    },
    modelSend() {},
    timing: { ...timing, ringTimeoutMs: 1000 },
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().phase, "ringing");
  controller.tick(Date.now() + 1000, {});
  assert.equal(controller.snapshot().phase, "message");
  controller.onOwnerStatus({ CallStatus: "in-progress", CallSid: "CAlate" }, controller.snapshot().attempt_id);
  assert.deepEqual(hungup, ["CAlate"]);
});

test("a missed handoff does not dial again from the old connecting line", async () => {
  const dials = [];
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    telephony: {
      async dial() { dials.push(1); return "CAowner"; },
      async update() {},
      async hangup() {},
    },
    modelSend() {},
    timing: { ...timing, ringTimeoutMs: 1000 },
  });
  const call = { callSid: "CAcaller", direction: "inbound", agentText: "Connecting you to Phil now." };
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  controller.tick(Date.now() + 1000, {});
  controller.onAgentText(call, `${call.agentText} I'll take a message.`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dials.length, 1);
  assert.equal(controller.snapshot().phase, "message");
});

test("a definite dial rejection ends the handoff immediately", async () => {
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { const error = new Error("bad"); error.status = 400; throw error; },
      async update() {},
      async hangup() {},
    },
    modelSend() {},
    timing,
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().phase, "failed");
});

test("a caller hangup during the hold cancels the owner leg", async () => {
  const hungup = [];
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { return "CAowner"; },
      async update() {},
      async hangup(sid) { hungup.push(sid); },
    },
    modelSend: () => {},
    timing,
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  controller.onCallerStatus({ CallStatus: "completed", CallSid: "CAcaller" }, controller.snapshot().attempt_id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(hungup, ["CAowner"]);
  assert.equal(controller.snapshot().phase, "message");
});

test("a hybrid call never sends the assistant back to ask for the person it reached", () => {
  const { commands } = drive([
    { type: "start", now: 0, hybridOpening: "Could you hold for just a moment?" }, { type: "owner_answered", now: 1000 },
    { type: "owner_ended", status: "completed", now: 5000 },
  ], { source: "hybrid" });
  const messages = commands.filter(({ content }) => content);
  // One message for the hold and one for the failure. Nothing else prompts it to talk.
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /^Say exactly: "Could you hold for just a moment\?"/);
  assert.match(messages[0].content, /reached the right person.*Do not ask for them/);
  assert.match(messages[1].content, /Phil could not join the call.*Apologize.*end_call/);
  assert.doesNotMatch(messages.map(({ content }) => content).join("\n"), /what they called for|The caller/);
});

test("a dropped caller media session holds the caller and leaves the owner on the line", () => {
  const events = [{ type: "start", now: 0, alreadySpoken: true }, { type: "owner_answered", now: 1000 }, { type: "caller_media_lost", now: 2000 }];
  const holdUrl = "https://voice.example.test/handoff/caller-hold";
  const lost = drive(events, { holdUrl });
  assert.equal(lost.state.phase, "screening");
  assert.equal(lost.state.callerOffStream, true);
  assert.equal(lost.commands.some((cmd) => cmd.type === "hangup_owner"), false);
  assert.match(callerTwiml(lost.commands).join("\n"), /Thanks for holding.*caller-hold/);
  const accepted = drive([...events, { type: "owner_key", digit: "1", now: 3000 }], { holdUrl });
  assert.equal(accepted.state.phase, "bridging");
  assert.match(callerTwiml(accepted.commands).at(-1), /Conference/);
});

test("inbound prompt asks the realtime voice to connect, and stays a message-taker when handoff is off", () => {
  const on = inboundInstructions("Phil", { handoff: true });
  assert.match(on, /Connecting you to Phil now/);
  assert.match(on, /one short natural question/);
  assert.match(on, /Do not run through a checklist/);
  assert.doesNotMatch(on, /I can't put you through/);
  const off = inboundInstructions("Phil");
  assert.match(off, /Follow any per-call handoff instructions/);
  assert.doesNotMatch(off, /Connecting you to Phil now/);
});

test("press 1 tells the other person first and asks for a transcript, press 3 joins without one", async () => {
  for (const [offered, digit, transcribe] of [[true, "1", true], [true, "3", false], [false, "1", false], [false, "3", false], [true, "1", false]]) {
    const updates = [], dials = [], joins = [];
    let free = offered;
    const controller = createHandoffController({
      enabled: true, principalName: "Phil", ownerNumber: "+15550001111", fromNumber: "+15550009999",
      publicDomain: "voice.example.test", timing, canTranscribe: () => free,
      onConnected: (_call, _sid, options) => joins.push(options),
      telephony: {
        async dial(params) { dials.push(params); return "CAowner"; },
        async update(sid, twiml) { updates.push(twiml); },
        async hangup() {},
      },
    });
    const attempt = controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller" }).attempt_id;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(/Press one to accept with a transcript, two to decline, or three to accept without one\./.test(dials[0].twiml), offered);
    if (digit === "1" && !transcribe) free = false;   // another call took the transcript meanwhile
    const accepted = controller.onOwnerKey(digit, "CAowner");
    if (!offered && digit === "3") {
      assert.equal(accepted, dials[0].twiml, "a key that was not offered repeats the prompt");
      continue;
    }
    assert.match(accepted, /<Conference/);
    assert.equal(/with a transcript/.test(accepted), transcribe);
    assert.equal(controller.onOwnerKey(digit, "CAowner"), accepted);
    const join = (CallSid) => controller.onOwnerConferenceJoin({ StatusCallbackEvent: "participant-join", CallSid, ConferenceSid: "CF1" }, attempt);
    join("CAowner");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(/This call is being transcribed\.<\/Say><Dial>/.test(updates[0]), transcribe);
    assert.deepEqual(joins, []);
    join("CAcaller");
    assert.deepEqual(joins, [{ transcribe }]);
  }
});

test("a call the owner asked for connects them on pickup, asks for a key when unsure, and never joins voicemail", async () => {
  for (const [AnsweredBy, joins] of [["human", true], ["unknown", true], [undefined, true], ["machine_start", false], ["fax", false]]) {
    const dials = [], hungup = [], said = [];
    const controller = createHandoffController({
      enabled: true, principalName: "Phil", ownerNumber: "+15550001111", fromNumber: "+15550009999",
      publicDomain: "voice.example.test", timing, canTranscribe: () => true, modelSend: (_id, text) => said.push(text),
      telephony: { async dial(params) { dials.push(params); return "CAowner"; }, async update() {}, async hangup(sid) { hungup.push(sid); } },
    });
    const attempt = controller.begin({ callSid: "CAcaller", direction: "outbound", hybrid: true }, { source: "hybrid" }).attempt_id;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dials[0].twiml, undefined);
    assert.match(dials[0].url, /owner-prompt/);
    assert.equal(dials[0].machineDetection, "Enable");
    controller.onOwnerStatus({ CallStatus: "answered", CallSid: "CAowner" }, attempt);
    let answer = await controller.onOwnerPickup({ AnsweredBy, CallSid: "CAowner" });
    if (joins && AnsweredBy !== "human") {
      assert.match(answer, /<Gather[^>]*><Say>Press/, "a silent person and a slow voicemail look alike");
      assert.equal(controller.snapshot().phase, "screening");
      answer = controller.onOwnerKey("1", "CAowner");
    }
    assert.doesNotMatch(answer, /Press|<Gather/);
    assert.equal(/<Say>Connecting you now, with a transcript\.<\/Say><Dial><Conference/.test(answer), joins, AnsweredBy);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(controller.snapshot().outcome, joins ? null : "no_answer");
    assert.deepEqual(hungup, joins ? [] : ["CAowner"]);
    assert.equal(said.some((text) => /could not join the call/.test(text)), !joins);
  }
});

test("an owner who picked up hears that the call ended before they were connected", async () => {
  const ENDED = /^<Response><Say>Sorry, the call ended before I could connect you\.<\/Say><Hangup\/><\/Response>$/;
  // How far the owner had come when the other person was gone.
  for (const reached of ["ringing", "being checked", "asked for a key", "joining", "joined", "moved"]) {
    const updates = [], hungup = [];
    const controller = createHandoffController({
      enabled: true, principalName: "Phil", ownerNumber: "+15550001111", fromNumber: "+15550009999",
      publicDomain: "voice.example.test", authToken: "test-auth", timing,
      telephony: { async dial() { return "CAowner"; }, async update(sid, twiml) { updates.push([sid, twiml]); }, async hangup(sid) { hungup.push(sid); } },
    });
    const attempt = controller.begin({ callSid: "CAcaller", direction: "outbound", hybrid: true }, { source: "hybrid" }).attempt_id;
    await new Promise((resolve) => setImmediate(resolve));
    // The pickup request can come before the "answered" callback.
    if (reached === "being checked") controller.onOwnerStatus({ CallStatus: "in-progress", CallSid: "CAowner" }, attempt);
    if (reached === "asked for a key") assert.match(await controller.onOwnerPickup({ AnsweredBy: "unknown", CallSid: "CAowner" }), /<Gather/);
    if (["joining", "joined", "moved"].includes(reached)) assert.match(await controller.onOwnerPickup({ AnsweredBy: "human", CallSid: "CAowner" }), /<Conference/);
    if (["joined", "moved"].includes(reached)) controller.onOwnerConferenceJoin({ StatusCallbackEvent: "participant-join", CallSid: "CAowner", ConferenceSid: "CF1" }, attempt);
    if (reached === "moved") {
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(controller.snapshot().outcome, "bridged");
      assert.equal(updates.shift()[0], "CAcaller");
      controller.onCallerStatus({ CallSid: "CAcaller", CallStatus: "completed" }, attempt);
    } else controller.onCallerLeaving();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(controller.snapshot().outcome, "ended_before_connected", "the owner did not miss the call");
    assert.deepEqual(hungup, ["ringing", "asked for a key"].includes(reached) ? ["CAowner"] : [], reached);
    if (reached === "being checked") {
      assert.deepEqual(updates, [], "Twilio is about to ask what to do");
      let handler;
      await controller.attach({ post(path, run) { if (path === "/handoff/owner-prompt") handler = run; }, get() {} });
      controller.clear();   // the call is saved before Twilio asks
      const ask = async (AnsweredBy) => {
        const url = `https://voice.example.test/handoff/owner-prompt?attempt=${attempt}`, body = { AnsweredBy, CallSid: "CAowner" };
        let sent;
        const reply = { code() { return reply; }, type() { return reply; }, send(text) { sent = text; return reply; } };
        await handler({ query: { attempt }, body, headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature("test-auth", url, body) } }, reply);
        return sent;
      };
      assert.match(await ask("human"), ENDED);
      assert.equal(await ask("machine_start"), "<Response><Hangup/></Response>", "nothing is left on their voicemail");
      assert.equal(await ask("unknown"), "<Response><Hangup/></Response>", "it could be a slow voicemail");
    } else if (reached.startsWith("join") || reached === "moved") {
      assert.equal(updates.length, 1, reached);
      assert.equal(updates[0][0], "CAowner");
      assert.match(updates[0][1], ENDED);
    }
  }
});

test("an owner who picked up before Twilio confirmed the dial still hears that the call ended", async () => {
  const dialed = Promise.withResolvers(), hungup = [];
  const controller = createHandoffController({
    enabled: true, principalName: "Phil", ownerNumber: "+15550001111", fromNumber: "+15550009999", publicDomain: "voice.example.test", timing,
    telephony: { dial: () => dialed.promise, async update() {}, async hangup(sid) { hungup.push(sid); } },
  });
  const attempt = controller.begin({ callSid: "CAcaller", direction: "outbound", hybrid: true }, { source: "hybrid" }).attempt_id;
  controller.onOwnerStatus({ CallStatus: "in-progress", CallSid: "CAowner" }, attempt);
  controller.onCallerLeaving();
  dialed.resolve("CAowner");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(hungup, []);
  assert.match(await controller.onOwnerPickup({ AnsweredBy: "human", CallSid: "CAowner" }), /the call ended before/);
});

test("a call for the owner thanks the other person only once", () => {
  const lines = (options) => [0, 1, 2].map((i) => handoffWaitLine("Phil", i, options)).join(" ");
  assert.match(lines(), /Thanks/);
  assert.doesNotMatch(lines({ thanks: false }), /Thanks/);
});

test("the hold opening keeps the identity rule and the language of the call", () => {
  const brief = "## Mandatory opening (only when the first interactive party is human)\nAsk for the desk.\n## Next";
  const german = withHoldOpening(brief, "Could you hold?", { language: "German" });
  assert.match(german, /say this in German: "Could you hold\?"/);
  assert.match(german, /Never claim or imply that you are human/);
  assert.doesNotMatch(german, /Ask for the desk/);
  assert.match(withHoldOpening(brief, "Could you hold?", { onRequest: true }), /Do not volunteer that you are AI\. If asked/);
});

test("a voice that already asked them to hold is not told to ask again", () => {
  const start = (event) => reduceHandoff(initialHandoffState({ attemptId: "a", callSid: "CAcaller", principalName: "Phil", source: "hybrid" }),
    { type: "start", now: 0, hybridOpening: "Could you hold?", ...event }).commands;
  const [asked, ...rest] = start({ alreadySpoken: true, replyStarted: true });
  assert.equal(rest.length, 0);
  assert.equal(asked.type, "caller_instruction");
  assert.doesNotMatch(asked.content, /Say exactly/);
  assert.match(asked.content, /never to be read aloud: You have reached the right person/);
  assert.match(start({})[0].content, /^Say exactly: "Could you hold\?"/);
});

test("a voice that is still answering is left to finish before it is told to ask", () => {
  const begin = () => reduceHandoff(initialHandoffState({ attemptId: "a", callSid: "CAcaller", principalName: "Phil", source: "hybrid" }),
    { type: "start", now: 0, hybridOpening: "Could you hold?", replyStarted: true });
  const tick = (state, now, quietForMs) => reduceHandoff(state, { type: "tick", now, quietForMs });
  const { state, commands } = begin();
  assert.deepEqual(commands.map(c => c.type), ["caller_instruction"]);
  assert.doesNotMatch(commands[0].content, /Say exactly/);
  assert.deepEqual(tick(state, 900, 200).commands, [], "still talking");
  const ask = tick(state, 2500, 2000);
  assert.match(ask.commands[0].content, /^If you have not asked this person to hold yet: Say exactly: "Could you hold\?"/);
  assert.deepEqual(tick(ask.state, 5000, 2500).commands, [], "only once");
  assert.equal(tick(state, 6000, 0).commands.length, 1, "no later than the limit");
  const answered = reduceHandoff(state, { type: "owner_answered", now: 800 }).state;
  assert.equal(tick(answered, 2500, 2000).commands.length, 1, "also once the owner picked up");
  const asked = reduceHandoff(state, { type: "asked_to_hold" }).state;
  assert.deepEqual(tick(asked, 2500, 2000).commands, []);
  const undisclosed = reduceHandoff(state, { type: "asked_to_hold", undisclosed: true }).state;
  assert.match(tick(undisclosed, 2500, 2000).commands[0].content, /are an AI assistant yet: Say exactly: "I'm an AI assistant\."/);
  const both = tick({ ...state, pendingAsk: "I'm an AI assistant. Could you hold?" }, 6000, 0).commands[0].content;
  assert.match(both, /^If you have not both asked this person to hold and told them that you are an AI assistant yet: /, "a late transcript cannot hide a missing disclosure");
  const lost = tick({ ...state, realtimeAlive: false }, 2500, 2000).commands;
  assert.match(lost[0].twiml, /<Say[^>]*>Could you hold\?/);
});

test("a hold request finished after the person is confirmed is not repeated", () => {
  const hold = " Could you hold for just a moment while I bring him on the line?";
  for (const [rest, expected, disclose] of [[hold], [" How are you?", /asked this person to hold/],
    [" Könnten Sie bitte einen Moment warten?"], [hold, /told this person that you are an AI/, true],
    [" I'm an AI assistant." + hold, undefined, true]]) {
    const sent = [], silent = [];
    const call = { callSid: "CAcaller", direction: "outbound", hybrid: true, hybridOpening: "Could you hold?", agentText: "Could you hold on? Hi, I'm calling on behalf of Phil." };
    const controller = createHandoffController({
      enabled: true, principalName: "Phil", ownerNumber: "+15550001111", fromNumber: "+15550009999", publicDomain: "voice.example.test",
      telephony: { async dial() { return "CAowner"; }, async update() {}, async hangup() {} }, timing,
      modelSend: (_, content) => sent.push(content), modelInstruct: (_, content) => silent.push(content),
    });
    controller.begin(call, { source: "hybrid", replyStarted: true, reply: "Hi, I'm calling on behalf of Phil.", disclose });
    assert.equal(silent.length, 1);
    for (const word of rest.split(/(?= )/)) controller.onAgentText(call, call.agentText += word);
    controller.tick(Date.now() + 1500);
    assert.deepEqual(sent, []);
    controller.tick(Date.now() + 2500);
    assert.equal(sent.length, expected ? 1 : 0, sent.join());
    if (expected) assert.match(sent[0], expected);
    controller.clear();
  }
});

test("the other person is moved only at a pause, with a limit", () => {
  const since = 100_000;
  assert.equal(pausedForMove(since, { since }), true);
  assert.equal(pausedForMove(since + 500, { since, lastAgentAt: since }), false, "the assistant is talking");
  assert.equal(pausedForMove(since + 1000, { since, lastCallerAt: since }), false, "an answer may be coming");
  assert.equal(pausedForMove(since + 1500, { since, lastCallerAt: since }), true);
  assert.equal(pausedForMove(since + 6000, { since, lastAgentAt: since + 5900 }), true);
});
