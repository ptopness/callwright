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
  BRIEFING_MARK, JOIN_MARK, callerMuted, conferenceTwiml, connectingLine, containsSay, fallbackSayTwiml,
  handoffIdleAnchor, handoffLineSpoken, handoffSnapshot, initialHandoffState, ownerStreamTwiml, reduceHandoff,
  shouldAnchorActivity, hybridHoldLine,
  screeningLine, suppressInboundIdle,
} from "../src/handoff.mjs";
import { PRESS_ONE, briefingInstruction, introductionInstruction, privateBriefingInstruction } from "../src/handoff-brief.mjs";
import { createHandoffRules } from "../src/handoff-rules.mjs";
import { createHandoffController } from "../src/handoff-controller.mjs";
import { openPrivateBriefing } from "../src/handoff-briefing-session.mjs";
import twilio from "twilio";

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
    { type: "dtmf", digit: "2", now: 40 },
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

test("the live model writes the briefing and the introduction", () => {
  const briefing = briefingInstruction("Phil", { label: "Kia service", evidence: "EV9 recall appointment" });
  assert.match(briefing, /Only Phil can hear you/);
  assert.match(briefing, /The caller cannot hear this/);
  assert.match(briefing, /who is holding and why/);
  assert.match(briefing, /Do not guess/);
  assert.match(briefing, /Kia service/);
  assert.match(briefing, /EV9 recall appointment/);
  assert.match(briefing, new RegExp(PRESS_ONE.replace(/[.]/g, "\\.")));
  const intro = introductionInstruction("Phil");
  assert.match(intro, /Both people can hear you now/);
  assert.match(intro, /You're connected now/);
  assert.match(intro, /Do not mention a saved note/);
  assert.doesNotMatch(intro, /John|PRIVATE-NOTE/);
  const priv = privateBriefingInstruction("Phil", { label: "Kia", evidence: "PRIVATE-NOTE" }, [{ role: "user", text: "I'm John." }]);
  assert.match(priv, /PRIVATE-NOTE/);
  assert.doesNotMatch(intro, /PRIVATE-NOTE/);
  assert.equal(screeningLine("Phil").includes("Press 1"), true);
});

test("only the private inbound briefing combines the name with earlier company and latest reason", () => {
  const transcript = [
    {role:"user", text:"Calling from Harbor Repairs."},
    {role:"assistant", text:"Could I have your name?"},
    {role:"user", text:"Sam."},
    {role:"assistant", text:"Hold please. ".repeat(350)},
    {role:"user", text:"Following up on a work request."},
  ];
  const brief = privateBriefingInstruction("Alex", null, transcript, "inbound");
  assert.match(brief, /include.*name.*company.*reason/i);
  assert.match(brief, /Harbor Repairs/);
  assert.match(brief, /Sam\./);
  assert.match(brief, /work request/);
  assert.match(brief, /Press 1 to take it/);
  const hybrid = privateBriefingInstruction("Alex", null, transcript, "outbound");
  assert.doesNotMatch(hybrid, /Combine details|work request/);
  assert.match(hybrid, /Harbor Repairs/);
});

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
  const early = drive([
    { type: "start", now: 0, alreadySpoken: false },
    { type: "tick", now: 10000, quietForMs: 10000 },
    { type: "tick", now: 20000, quietForMs: 10000 },
    { type: "tick", now: 30000, quietForMs: 10000 },
    { type: "owner_picked_up", now: 30500 },
    { type: "owner_answered", now: 31000 },
    { type: "dtmf", digit: "1", now: 32000 },
    { type: "agent_audio", now: 33000 },
    { type: "tick", now: 34500, quietForMs: 0 },
  ]);
  assert.equal(early.state.phase, "screening");
  assert.equal(early.state.privateBriefing, true);
  assert.equal(callerMuted(early.state), false);
  assert.equal(early.commands.some((cmd) => cmd.type === "private_briefing"), true);
  assert.equal(callerTwiml(early.commands).length, 0);
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: false },
    { type: "tick", now: 10000, quietForMs: 10000 },
    { type: "tick", now: 20000, quietForMs: 10000 },
    { type: "tick", now: 30000, quietForMs: 10000 },
    { type: "owner_answered", now: 31000 },
    { type: "briefing_line", now: 32000 },
    { type: "agent_audio", now: 32400 },
    { type: "tick", now: 33000, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 34000 },
    { type: "dtmf", digit: "1", now: 34100 },
    { type: "join_line", now: 34800 },
    { type: "agent_audio", now: 35000 },
    { type: "tick", now: 35600, quietForMs: 0 },
    { type: "playback_ack", name: JOIN_MARK, source: "caller", now: 36000 },
    { type: "playback_ack", name: JOIN_MARK, source: "owner", now: 36050 },
    { type: "bridge_ok", now: 36100 },
  ], { ruleId: "rule-1" });
  const said = spoken(commands);
  assert.match(said, new RegExp(connectingLine("Phil").replace(/[.]/g, "\\.")));
  assert.match(said, /I'm still trying to reach Phil\./);
  assert.match(said, /Thanks for your patience\./);
  assert.match(said, /One more moment, please\./);
  assert.doesNotMatch(said, /Are you still there/);
  assert.match(commands.map((cmd) => cmd.content || "").join("\n"), /Stay in conversation with the caller/);
  assert.match(said, /Both people can hear you now/);
  assert.equal(commands.some((cmd) => cmd.type === "private_briefing"), true);
  assert.doesNotMatch(said, /John from Kia/);
  assert.equal(callerMuted(state), false);
  assert.equal(containsSay(callerTwiml(commands)[0] || ""), false);
  assert.equal(commands.filter((cmd) => cmd.type === "consume_rule").length, 1);
  assert.equal(commands.at(-1).type, "consume_rule");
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

  // No join line: one retry in the realtime voice, then <Say> plus the conference.
  // The conference is only requested here; bridged waits for bridge_ok.
  const intro = "Phil, I have a caller. Phil is on the line now.";
  const again = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 500, briefing: "Hi Phil, a caller is holding. Press 1 to take it.", introduction: intro },
    { type: "playback_ack", name: BRIEFING_MARK, now: 800 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "tick", now: 9000, quietForMs: 0 },
    { type: "tick", now: 17000, quietForMs: 0 },
  ]);
  // Briefing mark was not armed, so the ack does not finish it. Arm it, then accept.
  const armed = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 500, briefing: "Hi Phil, a caller is holding. Press 1 to take it.", introduction: intro },
    { type: "briefing_line", now: 600 },
    { type: "agent_audio", now: 700 },
    { type: "tick", now: 1200, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 1300 },
    { type: "dtmf", digit: "1", now: 1400 },
    { type: "tick", now: 9400, quietForMs: 0 },
    { type: "tick", now: 17400, quietForMs: 0 },
  ]);
  assert.equal(armed.state.phase, "bridging");
  assert.equal(containsSay(callerTwiml(armed.commands).at(-1)), true);
  assert.equal(armed.commands.at(-1).fallback, true);
  assert.match(callerTwiml(armed.commands).at(-1), /the caller is on the line now/);
  assert.equal(again.state.phase, "screening");
  assert.equal(again.commands.some((cmd) => cmd.type === "consume_rule"), false);
  const committed = reduceHandoff(armed.state, { type: "bridge_ok", now: 17500 });
  assert.equal(committed.state.phase, "bridged");
  assert.match(fallbackSayTwiml("Phil & co", { conferenceName: "handoff-1" }), /Phil &amp; co/);
  const held = fallbackSayTwiml("Still here.", { holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.match(held, /<Redirect method="POST">https:\/\/voice\.example\.test\/handoff\/caller-hold<\/Redirect>/);
  assert.doesNotMatch(held, /Pause length="2"/);
});

test("an owner hangup during the introduction does not bridge or consume the rule", () => {
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000, briefing: "Hi Phil, a caller is holding. Press 1 to take it.", introduction: "Phil, I have a caller. Phil is on the line now." },
    { type: "briefing_line", now: 1100 },
    { type: "agent_audio", now: 1200 },
    { type: "tick", now: 1700, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 1800 },
    { type: "dtmf", digit: "1", now: 2000 },
    { type: "owner_ended", status: "completed", now: 3000 },
    { type: "playback_ack", name: JOIN_MARK, now: 4000 },
    { type: "tick", now: 20000, quietForMs: 0 },
  ], { ruleId: "rule-1" });
  assert.equal(state.phase, "resumed");
  assert.equal(state.outcome, "declined");
  assert.match(spoken(commands), /hung up before you were connected/);
  assert.equal(commands.some((cmd) => cmd.bridge), false);
  assert.equal(commands.some((cmd) => cmd.type === "consume_rule"), false);
});

test("press 1 is what bridges; other digits do not", () => {
  const pickedUp = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_picked_up", now: 1000 },
  ]);
  assert.equal(pickedUp.state.phase, "ringing");
  assert.equal(spoken(pickedUp.commands).includes("Press 1"), false);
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
  const marks = [];
  const briefings = [];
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
    modelInstruct: (_sid, content) => said.push(content),
    sendPlaybackMark: (name) => { marks.push(name); return true; },
    getTranscript: () => [{ role: "user", text: "I'm John from Kia service. I'm calling about scheduling your EV9 recall appointment." }],
    openBriefing: ({ instruction, onTranscript, onAudio }) => {
      briefings.push(instruction);
      onTranscript?.(`John from Kia service is holding. ${PRESS_ONE}`);
      onAudio?.(Buffer.alloc(160, 0x00).toString("base64"));
      return { close() {} };
    },
    timing: { ...timing, markQuietMs: 50, introGiveUpMs: 60000, markAckTimeoutMs: 60000 },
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

  controller.onOwnerStatus({ CallStatus: "answered", CallSid: "CAowner" });
  assert.equal(said.join("\n").includes("Press 1"), false);

  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  controller.onOwnerSocket(view.attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  const briefing = said.join("\n");
  assert.match(briefing, /Stay in conversation with the caller/);
  assert.match(briefings[0] || "", /The caller cannot hear this/);
  assert.match(briefings[0] || "", /John from Kia service/);
  assert.match(briefings[0] || "", /Press 1 to take it/);
  assert.equal(briefing.includes("Both people can hear you now"), false);
  assert.equal(controller.mutesCaller(), false);
  controller.onAgentText(call, briefing);
  const briefAt = Date.now();
  controller.onOutputAudio("AAAA", briefAt, { speech: true });
  controller.tick(briefAt + 80, {});
  socket.emit("message", Buffer.from(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: BRIEFING_MARK } })));
  assert.equal(controller.mutesCaller(), false);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  controller.tick(Date.now() + 80, {});
  assert.match(said.join("\n"), /Both people can hear you now/);
  call.agentText = "John, Phil is on the line now. You're connected now.";
  controller.onAgentText(call, call.agentText);
  const heardAt = Date.now();
  controller.onOutputAudio("CCCC", heardAt, { speech: true });
  controller.tick(heardAt + 80, {});
  assert.deepEqual(marks, [`${JOIN_MARK}#1`]);
  controller.onPlaybackAck(JOIN_MARK);
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(call.handoffBridging, true);
  socket.emit("message", Buffer.from(JSON.stringify({
    event: "mark", streamSid: "MZ1", mark: { name: `${JOIN_MARK}:${controller.snapshot().attempt_id}:1` },
  })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(call.handoffBridging, true);
  assert.ok(updates.filter((update) => update.twiml).length >= 2);
  assert.ok(updates.filter((update) => update.twiml).every((update) => !containsSay(update.twiml)));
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
    sendPlaybackMark: () => true,
    openBriefing: ({ onTranscript, onAudio }) => {
      onTranscript?.(`John from Kia is holding. ${PRESS_ONE}`);
      onAudio?.(Buffer.alloc(160, 0x00).toString("base64"));
      return { close() {} };
    },
    timing: { ...timing, markQuietMs: 10, introGiveUpMs: 60000 },
  });
  controller.begin(call, { source: "callback_rule", ruleId: "rule-1", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  call.handoffRule = { label: "Kia service", evidence: "EV9 recall" };
  controller.onOwnerSocket(controller.snapshot().attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  controller.onAgentText(call, `John from Kia is holding. ${PRESS_ONE}`);
  const briefAt = Date.now();
  controller.onOutputAudio("AAAA", briefAt, { speech: true });
  controller.tick(briefAt + 50, {});
  socket.emit("message", Buffer.from(JSON.stringify({ event: "mark", mark: { name: BRIEFING_MARK } })));
  socket.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  controller.tick(Date.now() + 80, {});
  call.agentText = "John, Phil is on the line now. You're connected now.";
  controller.onAgentText(call, call.agentText);
  const at = Date.now();
  controller.onOutputAudio("BBBB", at, { speech: true });
  controller.tick(at + 50, {});
  controller.onPlaybackAck(JOIN_MARK);
  socket.emit("message", Buffer.from(JSON.stringify({
    event: "mark", streamSid: "MZ1", mark: { name: `${JOIN_MARK}:${controller.snapshot().attempt_id}:1` },
  })));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(call.handoffBridging, true);
  assert.equal(controller.snapshot().status, "resumed");
  assert.deepEqual(consumed, []);
});

async function introduceBothSides(controller, call) {
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  call.handoffRule = { label: "Kia service", evidence: "EV9 recall" };
  controller.onOwnerSocket(controller.snapshot().attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  controller.onAgentText(call, `John from Kia is holding. ${PRESS_ONE}`);
  const briefAt = Date.now();
  controller.onOutputAudio("AAAA", briefAt, { speech: true });
  controller.tick(briefAt + 50, {});
  socket.emit("message", Buffer.from(JSON.stringify({ event: "mark", mark: { name: BRIEFING_MARK } })));
  socket.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  controller.tick(Date.now() + 80, {});
  call.agentText = "John, Phil is on the line now. You're connected now.";
  controller.onAgentText(call, call.agentText);
  const at = Date.now();
  controller.onOutputAudio("BBBB", at, { speech: true });
  controller.tick(at + 50, {});
  controller.onPlaybackAck(JOIN_MARK);
  socket.emit("message", Buffer.from(JSON.stringify({
    event: "mark", streamSid: "MZ1", mark: { name: `${JOIN_MARK}:${controller.snapshot().attempt_id}:1` },
  })));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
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
    sendPlaybackMark: () => true,
    openBriefing: ({ onTranscript, onAudio }) => {
      onTranscript?.(`John from Kia is holding. ${PRESS_ONE}`);
      onAudio?.(Buffer.alloc(160, 0x00).toString("base64"));
      return { close() {} };
    },
    timing: { ...timing, markQuietMs: 10, introGiveUpMs: 60000 },
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await introduceBothSides(controller, call);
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
    sendPlaybackMark: () => true,
    openBriefing: ({ onTranscript, onAudio }) => {
      onTranscript?.(`John from Kia is holding. ${PRESS_ONE}`);
      onAudio?.(Buffer.alloc(160, 0x00).toString("base64"));
      return { close() {} };
    },
    timing: { ...timing, markQuietMs: 10, introGiveUpMs: 60000 },
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await introduceBothSides(controller, call);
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
    sendPlaybackMark: () => true,
    openBriefing: ({ onTranscript, onAudio }) => {
      onTranscript?.(`John is holding. ${PRESS_ONE}`);
      onAudio?.(Buffer.alloc(160, 0x80).toString("base64"));
      return { close() {} };
    },
    timing: { ...timing, markQuietMs: 10, introGiveUpMs: 60000 },
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  controller.onOwnerSocket(controller.snapshot().attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  controller.tick(Date.now() + 50, {});
  socket.emit("message", Buffer.from(JSON.stringify({ event: "mark", mark: { name: BRIEFING_MARK } })));
  controller.onCallerSessionLost();
  for (let i = 0; i < 5 && !releaseHold; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(releaseHold, "the hold update started");
  socket.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  await new Promise((resolve) => setImmediate(resolve));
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
    sendPlaybackMark: () => true,
    openBriefing: ({ onTranscript, onAudio }) => {
      onTranscript?.(`John from Kia is holding. ${PRESS_ONE}`);
      onAudio?.(Buffer.alloc(160, 0x00).toString("base64"));
      return { close() {} };
    },
    timing: { ...timing, markQuietMs: 10, introGiveUpMs: 60000 },
  });
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  await introduceBothSides(controller, call);
  assert.match(updates.at(-1), /handoff_return=1/);
  assert.equal(call.closingStreamSid, "MZcaller");
  assert.equal(call.handoffBridging, true);
  assert.equal(controller.snapshot().status, "resumed");
});

test("a missing introduction still hits the fallback deadline", () => {
  const { state } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300 },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "join_line", now: 1100 },
    { type: "tick", now: 9000, quietForMs: 0 },
    { type: "tick", now: 17000, quietForMs: 0 },
  ]);
  assert.equal(state.phase, "bridging");
});

test("returning to the caller restarts the idle clock", () => {
  assert.equal(handoffIdleAnchor(1000, 50000), 50000);
  assert.equal(handoffIdleAnchor(60000, 50000), 60000);
  assert.equal(shouldAnchorActivity(1000, 50000), true);
  assert.equal(shouldAnchorActivity(60000, 50000), false);
});

test("an older owner socket cannot press 1 on a newer handoff", async () => {
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: { async dial() { return "CAowner"; }, async update() {}, async hangup() {} },
    modelSend: () => {},
    openBriefing: () => ({ close() {} }),
    timing,
  });
  const first = controller.begin({ callSid: "CAone", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  const old = new EventEmitter();
  old.readyState = 1;
  old.close = () => {};
  old.send = () => {};
  controller.onOwnerSocket(first.attempt_id, old);
  old.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1", callSid: "CAowner" } })));
  controller.begin({ callSid: "CAtwo", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  old.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  assert.equal(controller.snapshot().call_id, "CAtwo");
  assert.equal(controller.snapshot().phase, "ringing");
});

test("the owner media socket requires Twilio's signature", () => {
  const token = "test-auth-token";
  const attemptId = "attempt-1";
  const url = `wss://voice.example.test/handoff/owner-media/${attemptId}`;
  const signature = twilio.getExpectedTwilioSignature(token, url, {});
  const controller = createHandoffController({
    enabled: true,
    authToken: token,
    publicDomain: "voice.example.test",
  });
  assert.equal(controller.ownerSocketRequestValid(signature, attemptId), true);
  assert.equal(controller.ownerSocketRequestValid("not-a-signature", attemptId), false);
});

test("caller speech during the briefing does not arm the press-1 mark", () => {
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "briefing_line", now: 1100 },
    { type: "agent_audio", now: 2000, source: "caller" },
    { type: "tick", now: 3000, quietForMs: 0 },
  ]);
  assert.equal(state.briefingAudioAt, null);
  assert.equal(commands.some((cmd) => cmd.type === "send_mark"), false);
});

test("speech already in flight is not treated as the introduction", () => {
  const early = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300 },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "agent_audio", now: 1100 },
    { type: "tick", now: 2000, quietForMs: 0 },
  ]);
  assert.equal(early.state.phase, "introducing");
  assert.equal(early.commands.some((cmd) => cmd.name === JOIN_MARK), false);
  const ready = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300 },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "join_line", now: 1200 },
    { type: "agent_audio", now: 1300 },
    { type: "tick", now: 1800, quietForMs: 0 },
  ]);
  assert.equal(ready.commands.some((cmd) => cmd.name === JOIN_MARK), true);
});

test("a Gather digit joins even if the fallback flag was missed", () => {
  const { state, commands } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "gather_accept", now: 2000 },
  ]);
  assert.equal(state.phase, "bridging");
  assert.match(commands.find((cmd) => cmd.type === "owner_twiml")?.twiml || "", /Conference/);
});

test("fallback screening joins on press 1 without waiting for a playback mark", () => {
  const held = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "dtmf", digit: "1", now: 2000 },
    { type: "tick", now: 30000, quietForMs: 0 },
  ], { realtimeAlive: false, holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.equal(held.state.fallbackScreen, true);
  assert.equal(held.state.phase, "bridging");
  assert.equal(held.commands.some((cmd) => cmd.type === "owner_screen_fallback"), true);
  const bridged = held.commands.filter((cmd) => cmd.bridge);
  assert.equal(bridged.length, 2);
  assert.match(bridged[0].twiml, /Conference/);
  assert.match(bridged[0].twiml, /Phil, the caller is on the line now/);
  assert.doesNotMatch(bridged[0].twiml, /PRIVATE/);

  const failed = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "screen_fallback", now: 1500, holdCaller: false },
    { type: "dtmf", digit: "1", now: 2000 },
  ], { holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.equal(failed.state.phase, "bridging");
  assert.equal(callerMuted(failed.state), false);
});

test("a failed owner briefing offers press 1 and joins on that digit", async () => {
  const updates = [];
  const joins = [];
  const controller = createHandoffController({
    onConnected: (call, sid) => joins.push([call.callSid, sid]),
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: {
      async dial() { return "CAowner"; },
      async update(sid, twiml) { updates.push({ sid, twiml }); },
      async hangup() {},
    },
    modelSend: () => {},
    modelInstruct: () => {},
    openBriefing: ({ onFailure }) => {
      onFailure();
      return { close() {} };
    },
    timing,
  });
  const call = { callSid: "CAcaller", direction: "inbound", handoffRule: { label: "Kia", evidence: "PRIVATE-NOTE" } };
  controller.begin(call, { source: "callback_rule", ruleId: "rule-1", alreadySpoken: true });
  await new Promise((resolve) => setImmediate(resolve));
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  controller.onOwnerSocket(controller.snapshot().attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  const owner = updates.filter((update) => update.sid === "CAowner").map((update) => update.twiml).join("\n");
  assert.match(owner, /A caller is holding/);
  assert.match(owner, /Press 1 to take it/);
  assert.doesNotMatch(owner, /PRIVATE-NOTE/);
  assert.equal(updates.some((update) => update.sid === "CAcaller"), false);
  assert.equal(controller.snapshot().phase, "screening");
  assert.equal(controller.mutesCaller(), false);
  const joined = controller.acceptFromGather();
  assert.match(joined, /<Conference /);
  assert.match(joined, /statusCallback=/);
  assert.match(joined, /Phil, the caller is on the line now/);
  assert.doesNotMatch(joined, /PRIVATE-NOTE/);
  assert.equal(updates.filter((update) => update.sid === "CAowner" && /Conference/.test(update.twiml)).length, 0);
  assert.equal(controller.snapshot().phase, "bridging");
  controller.onOwnerConferenceJoin({
    StatusCallbackEvent: "participant-join",
    CallSid: "CAowner",
    ConferenceSid: "CF123",
  }, controller.snapshot().attempt_id);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.some((update) => update.sid === "CAcaller" && /Conference/.test(update.twiml)), true);
  assert.equal(updates.filter((update) => update.sid === "CAowner" && /Conference/.test(update.twiml)).length, 0);
  assert.equal(controller.snapshot().phase, "answered");
  assert.deepEqual(joins, []);
  for (const sid of ["wrong", "CF123", "CF123"]) controller.onOwnerConferenceJoin({
    StatusCallbackEvent: "participant-join", CallSid: "CAcaller", ConferenceSid: sid,
  }, controller.snapshot().attempt_id);
  assert.deepEqual(joins, [["CAcaller", "CAowner"]]);
});

test("a dead realtime session asks the owner to press 1", () => {
  const { commands } = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
  ], { realtimeAlive: false });
  assert.equal(commands.some((cmd) => cmd.type === "owner_screen_fallback"), true);
  assert.equal(commands.some((cmd) => cmd.type === "caller_twiml"), false);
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
    openBriefing: () => ({ close() {} }),
    timing,
  });
  controller.begin({ callSid: "CAcaller", direction: "inbound" }, { source: "screened_caller", alreadySpoken: true });
  controller.onOwnerStatus({ CallStatus: "completed", CallSid: "CAold" }, "some-other-attempt");
  assert.equal(controller.snapshot().status, "in_progress");
  assert.equal(controller.snapshot().phase, "ringing");
});

test("speech that finishes before its transcript still arms the playback mark", () => {
  const briefing = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "agent_audio", now: 200, source: "briefing" },
    { type: "briefing_line", now: 500 },
    { type: "tick", now: 1000, quietForMs: 0 },
  ]);
  assert.equal(briefing.commands.some((cmd) => cmd.name === BRIEFING_MARK), true);

  const intro = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300, source: "briefing" },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "intro_open", now: 1500 },
    { type: "agent_audio", now: 1600 },
    { type: "join_line", now: 1700 },
    { type: "tick", now: 2200, quietForMs: 0 },
  ]);
  assert.equal(intro.commands.some((cmd) => cmd.name === JOIN_MARK), true);
});

test("an in-flight on the line phrase is not the introduction", () => {
  const marks = [];
  let briefing = null;
  const speech = Buffer.alloc(160, 0x80).toString("base64");
  const controller = createHandoffController({
    enabled: true,
    principalName: "Phil",
    ownerNumber: "+15550001111",
    fromNumber: "+15550009999",
    publicDomain: "voice.example.test",
    telephony: { async dial() { return "CAowner"; }, async update() {}, async hangup() {} },
    modelSend: () => {},
    modelInstruct: () => {},
    sendPlaybackMark: (name) => { marks.push(name); return true; },
    openBriefing: (handlers) => { briefing = handlers; return { close() {} }; },
    timing: { ...timing, markQuietMs: 50, introGiveUpMs: 60000, markAckTimeoutMs: 60000 },
  });
  const call = { callSid: "CAcaller", direction: "inbound", agentText: "I'm still on the line with you" };
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  controller.onOwnerSocket(controller.snapshot().attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  briefing.onTranscript(`A caller is holding. ${PRESS_ONE}`);
  briefing.onAudio(speech);
  const briefAt = Date.now();
  controller.tick(briefAt + 80, {});
  socket.emit("message", Buffer.from(JSON.stringify({ event: "mark", streamSid: "MZ1", mark: { name: BRIEFING_MARK } })));
  socket.emit("message", Buffer.from(JSON.stringify({ event: "dtmf", dtmf: { digit: "1" } })));
  controller.onAgentText(call, call.agentText);
  controller.onOutputAudio(speech, Date.now(), { speech: true });
  controller.tick(Date.now() + 80, {});
  controller.onAgentText(call, call.agentText);
  controller.tick(Date.now() + 200, {});
  assert.deepEqual(marks, []);
  call.agentText += " John, Phil is on the line about brakes.";
  controller.onAgentText(call, call.agentText);
  const paused = Date.now();
  controller.onOutputAudio(speech, paused, { speech: true });
  controller.tick(paused + 500, {});
  assert.deepEqual(marks, []);
  call.agentText += " You're connected now.";
  controller.onAgentText(call, call.agentText);
  const at = Date.now();
  controller.onOutputAudio(speech, at, { speech: true });
  controller.tick(at + 80, {});
  assert.deepEqual(marks, [`${JOIN_MARK}#1`]);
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
    openBriefing: ({ onFailure }) => { onFailure(); return { close() {} }; },
    timing,
  });
  const call = { callSid: "CAcaller", direction: "inbound" };
  controller.begin(call, { source: "screened_caller", alreadySpoken: true });
  controller.onOwnerStatus({ CallStatus: "in-progress", CallSid: "CAowner" }, controller.snapshot().attempt_id);
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.close = () => {};
  socket.send = () => {};
  controller.onOwnerSocket(controller.snapshot().attempt_id, socket);
  socket.emit("message", Buffer.from(JSON.stringify({ event: "start", start: { streamSid: "MZ1" } })));
  const joined = controller.acceptFromGather();
  assert.match(joined || "", /Conference/);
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

test("a dropped owner briefing reports one failure and an intentional close does not", () => {
  const failures = [];
  let socket;
  const session = openPrivateBriefing({
    apiKey: "test",
    model: "gpt-live-1",
    instruction: "brief",
    onFailure: () => failures.push("fail"),
    socketFactory: () => {
      socket = new EventEmitter();
      socket.send = () => {};
      socket.close = () => socket.emit("close");
      return socket;
    },
  });
  socket.emit("open");
  socket.emit("error", new Error("reset"));
  assert.deepEqual(failures, ["fail"]);
  session.close();
  const quiet = [];
  let other;
  const closed = openPrivateBriefing({
    apiKey: "test",
    model: "gpt-live-1",
    instruction: "brief",
    onFailure: () => quiet.push("fail"),
    socketFactory: () => {
      other = new EventEmitter();
      other.send = () => {};
      other.close = () => other.emit("close");
      return other;
    },
  });
  other.emit("open");
  closed.close();
  assert.deepEqual(quiet, []);
});

test("the conference waits until both sides have heard the introduction", () => {
  const events = [
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300, source: "briefing" },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "join_line", now: 1200 },
    { type: "agent_audio", now: 1300 },
    { type: "tick", now: 1800, quietForMs: 0 },
  ];
  const marked = drive(events);
  const joinMarks = marked.commands.filter((cmd) => cmd.name === JOIN_MARK);
  assert.deepEqual(joinMarks.map((cmd) => cmd.target), ["caller", "owner"]);
  const callerOnly = reduceHandoff(marked.state, { type: "playback_ack", name: JOIN_MARK, source: "caller", now: 1900 });
  assert.equal(callerOnly.state.phase, "introducing");
  assert.equal(callerOnly.commands.some((cmd) => cmd.bridge), false);
  const ownerOnly = reduceHandoff(marked.state, { type: "playback_ack", name: JOIN_MARK, source: "owner", now: 1900 });
  assert.equal(ownerOnly.state.phase, "introducing");
  const both = reduceHandoff(callerOnly.state, { type: "playback_ack", name: JOIN_MARK, source: "owner", now: 2000 });
  assert.equal(both.state.phase, "bridging");
  assert.equal(both.state.joinPlayed, true);
  assert.equal(both.commands.filter((cmd) => cmd.bridge).length, 2);
});

test("a dropped caller media session during screening holds and leaves the owner on the line", () => {
  const lost = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "caller_media_lost", now: 2000 },
  ], { holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.equal(lost.state.phase, "screening");
  assert.equal(lost.state.callerOffStream, true);
  assert.equal(lost.commands.some((cmd) => cmd.type === "hangup_owner"), false);
  assert.equal(lost.commands.some((cmd) => cmd.type === "owner_screen_fallback"), true);
  assert.match(callerTwiml(lost.commands).join("\n"), /Thanks for holding/);
  const briefing = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 1000 },
    { type: "caller_media_lost", keepBriefing: true, now: 2000 },
  ], { holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.equal(briefing.state.phase, "screening");
  assert.equal(briefing.commands.some((cmd) => cmd.type === "hangup_owner"), false);
  assert.equal(briefing.commands.some((cmd) => cmd.type === "owner_screen_fallback"), false);
  assert.match(callerTwiml(briefing.commands).join("\n"), /caller-hold/);
  const duringIntro = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300, source: "briefing" },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "caller_media_lost", now: 1500 },
  ]);
  assert.equal(duringIntro.state.phase, "bridging");
  assert.equal(duringIntro.commands.some((cmd) => cmd.type === "hangup_owner"), false);
  assert.match(duringIntro.commands.filter((cmd) => cmd.bridge).map((cmd) => cmd.twiml).join("\n"), /the caller is on the line now/);
});

test("a dead caller session joins on press 1 without repeating the introduction", () => {
  const accepted = drive([
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "caller_media_lost", keepBriefing: true, now: 200 },
    { type: "dtmf", digit: "1", now: 300 },
    { type: "briefing_line", now: 400 },
    { type: "agent_audio", now: 500, source: "briefing" },
    { type: "tick", now: 1000, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 1100 },
  ], { holdUrl: "https://voice.example.test/handoff/caller-hold" });
  assert.equal(accepted.state.phase, "bridging");
  const joined = accepted.commands.filter((cmd) => cmd.bridge);
  assert.equal(joined.length, 2);
  assert.match(joined[0].twiml, /Conference/);
  assert.match(joined[0].twiml, /the caller is on the line now/);
  assert.equal(joined.filter((cmd) => /the caller is on the line now/.test(cmd.twiml)).length, 2);
  assert.doesNotMatch(joined.map((cmd) => cmd.twiml).join("\n"), /caller-hold/);
});

test("introduction audio after a pause replaces the join marks", () => {
  const events = [
    { type: "start", now: 0, alreadySpoken: true },
    { type: "owner_answered", now: 100 },
    { type: "briefing_line", now: 200 },
    { type: "agent_audio", now: 300, source: "briefing" },
    { type: "tick", now: 800, quietForMs: 0 },
    { type: "playback_ack", name: BRIEFING_MARK, now: 900 },
    { type: "dtmf", digit: "1", now: 1000 },
    { type: "join_line", now: 1200 },
    { type: "agent_audio", now: 1300 },
    { type: "tick", now: 1800, quietForMs: 0 },
  ];
  const marked = drive(events);
  assert.equal(marked.state.joinMarkGeneration, 1);
  assert.equal(marked.state.markSent, true);
  const resumed = reduceHandoff(marked.state, { type: "agent_audio", now: 1900 });
  assert.equal(resumed.state.markSent, false);
  assert.equal(resumed.state.callerJoinAck, false);
  const staleWhileOpen = reduceHandoff(resumed.state, { type: "playback_ack", name: JOIN_MARK, generation: 1, source: "caller", now: 1950 });
  assert.equal(staleWhileOpen.state.phase, "introducing");
  const remarked = reduceHandoff(resumed.state, { type: "tick", now: 2400, quietForMs: 0 });
  assert.equal(remarked.state.joinMarkGeneration, 2);
  assert.equal(remarked.commands.some((cmd) => cmd.name === JOIN_MARK && cmd.generation === 2), true);
  const oldCaller = reduceHandoff(remarked.state, { type: "playback_ack", name: JOIN_MARK, generation: 1, source: "caller", now: 2500 });
  const oldOwner = reduceHandoff(oldCaller.state, { type: "playback_ack", name: JOIN_MARK, generation: 1, source: "owner", now: 2600 });
  assert.equal(oldOwner.state.phase, "introducing");
  const caller = reduceHandoff(remarked.state, { type: "playback_ack", name: JOIN_MARK, generation: 2, source: "caller", now: 2500 });
  const both = reduceHandoff(caller.state, { type: "playback_ack", name: JOIN_MARK, generation: 2, source: "owner", now: 2600 });
  assert.equal(both.state.phase, "bridging");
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

test("an accepted handoff is not declined while the briefing finishes, and never hangs forever", () => {
  const pending = {
    ...initialHandoffState({ attemptId: "a", callSid: "CA1", principalName: "Phil", source: "screened_caller", realtimeAlive: true, timing }),
    phase: "screening", startedAt: 0, screeningStartedAt: 1000, acceptPending: true,
  };
  const waiting = reduceHandoff(pending, { type: "tick", now: 21100 });
  assert.equal(waiting.state.phase, "screening");
  assert.equal(waiting.state.outcome, pending.outcome);
  const later = reduceHandoff(waiting.state, { type: "tick", now: 60000 });
  assert.equal(later.state.phase, "introducing");
  assert.notEqual(later.state.outcome, "declined");
  const undecided = reduceHandoff({ ...pending, acceptPending: false }, { type: "tick", now: 21100 });
  assert.equal(undecided.state.outcome, "declined");
});
