// Warm handoff: the realtime voice speaks every caller-facing line.
// Twilio <Say> appears only on an explicit fallback command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inboundInstructions } from "../src/inbound.mjs";
import {
  HANDOFF_LINES, conferenceTwiml, connectingLine, containsSay, fallbackSayTwiml,
  handoffLineSpoken, handoffSnapshot, initialHandoffState, ownerStreamTwiml, reduceHandoff,
  screeningLine, suppressInboundIdle,
} from "../src/handoff.mjs";
import { createHandoffRules } from "../src/handoff-rules.mjs";
import { createHandoffController } from "../src/handoff-controller.mjs";

const timing = {
  ringTimeoutMs: 45000, acceptTimeoutMs: 20000, introSilenceMs: 1500, introGiveUpMs: 8000, comfortMs: 10000,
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

function spoken(commands) {
  return commands.filter((cmd) => cmd.type === "commentary").map((cmd) => cmd.content).join("\n");
}

function callerTwiml(commands) {
  return commands.filter((cmd) => cmd.type === "caller_twiml").map((cmd) => cmd.twiml);
}

test("owner stream and conference TwiML never use Twilio Say or Play", () => {
  const owner = ownerStreamTwiml({ streamUrl: "wss://voice.example.test/handoff/owner-media/attempt-1", attemptId: "attempt-1" });
  const room = conferenceTwiml("handoff-attempt-1");
  for (const twiml of [owner, room]) {
    assert.equal(containsSay(twiml), false);
    assert.doesNotMatch(twiml, /<Play[\s>]/i);
  }
  assert.match(owner, /<Connect><Stream /);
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
    { type: "dtmf", digit: "1", now: 32000 },
    { type: "agent_audio", now: 33000 },
    { type: "tick", now: 34500, quietForMs: 0 },
  ]);
  const said = spoken(commands);
  assert.match(said, new RegExp(connectingLine("Phil").replace(/[.]/g, "\\.")));
  assert.match(said, /Are you still there\?/);
  assert.match(said, /Thanks for hanging on\. Just a moment more\./);
  assert.match(said, /Press 1 to accept/);
  assert.match(said, /I have you on the line/);
  assert.equal(callerTwiml(commands).length, 1);
  assert.equal(containsSay(callerTwiml(commands)[0]), false);
  assert.equal(commands.some((cmd) => cmd.type === "caller_twiml" && cmd.fallback), false);
  assert.equal(state.phase, "bridged");
  const view = handoffSnapshot(state, 34500);
  assert.equal(view.status, "bridged");
  assert.equal(view.phase, "answered");
  assert.equal(view.outcome, "bridged");
  assert.equal(view.source, "screened_caller");
  assert.equal(view.resumed_message_taking, false);
  assert.equal(view.retryable, false);
  assert.equal(view.duration_seconds, 35);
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
  assert.equal(dead.commands.some((cmd) => cmd.type === "commentary"), false);

  // No join audio: one retry in the realtime voice, then <Say> plus the conference.
  const again = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "tick", now: 9000, quietForMs: 0 },
    { type: "tick", now: 17000, quietForMs: 0 },
  ]);
  assert.equal(again.state.phase, "bridged");
  assert.equal(containsSay(callerTwiml(again.commands).at(-1)), true);
  assert.equal(again.commands.at(-2).fallback, true);
  assert.match(callerTwiml(again.commands).at(-1), new RegExp(HANDOFF_LINES.onTheLine));
  assert.match(fallbackSayTwiml("Phil & co", { conferenceName: "handoff-1" }), /Phil &amp; co/);
});

test("press 1 is what bridges; other digits do not", () => {
  const { state } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "dtmf", digit: "2", now: 2000 },
  ]);
  assert.equal(state.phase, "screening");
  assert.equal(suppressInboundIdle("ringing"), true);
  assert.equal(suppressInboundIdle("screening"), true);
  assert.equal(suppressInboundIdle("introducing"), true);
  assert.equal(suppressInboundIdle("bridged"), false);
  assert.equal(handoffLineSpoken("Thanks, Eve — connecting you to Phil now.", "Phil"), true);
  assert.equal(handoffLineSpoken("I can take a message.", "Phil"), false);
  assert.equal(screeningLine("Phil").includes("Press 1"), true);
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

test("the controller dials and bridges without putting Say on the caller", async () => {
  const updates = [];
  const dials = [];
  const said = [];
  const telephony = {
    async dial(params) { dials.push(params); return "CAowner"; },
    async update(sid, twiml) { updates.push({ sid, twiml }); },
    async hangup(sid) { updates.push({ sid, hangup: true }); },
  };
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony,
    modelSend: (_sid, content) => said.push(content),
    timing: { ...timing, introSilenceMs: 50, introGiveUpMs: 60000 },
    schedule: (fn) => fn(),
  });
  const call = { callSid: "CAcaller", direction: "inbound" };
  const view = controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.source, "screened_caller");
  assert.equal(dials.length, 1);
  assert.equal(containsSay(dials[0].twiml), false);
  assert.match(dials[0].twiml, /wss:\/\/voice\.example\.test\/handoff\/owner-media\//);
  assert.match(said.join("\n"), /still hears your voice/);

  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  controller.onOwnerSocket(view.attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  assert.match(said.join("\n"), /Press 1 to accept/);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  assert.match(said.join("\n"), /I have you on the line/);
  const heardAt = Date.now();
  controller.onOutputAudio("AAAA", heardAt, { speech: true });
  controller.tick(heardAt + 80, { lastAgentAudioAt: heardAt, lastCallerAt: heardAt });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(call.handoffBridging, true);
  assert.ok(updates.length >= 2);
  assert.ok(updates.every((update) => !containsSay(update.twiml)));
  assert.equal(controller.snapshot().phase, "answered");
  assert.equal(controller.holding(), false);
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
  assert.ok(updates.some(containsSay));
  assert.match(updates.find(containsSay), /Connecting you to Phil now/);
});

test("inbound prompt asks the realtime voice to connect, and stays a message-taker when handoff is off", () => {
  const on = inboundInstructions("Phil", { handoff: true });
  assert.match(on, /Connecting you to Phil now/);
  assert.doesNotMatch(on, /I can't put you through/);
  const off = inboundInstructions("Phil");
  assert.match(off, /I can't put you through, but I can\s+take a message/);
  assert.doesNotMatch(off, /Connecting you to Phil now/);
});
