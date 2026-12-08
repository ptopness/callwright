// Twilio answering-machine results (outbound). Replays the Hotel Theodore call. Pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyAmd, voicemailInstruction, menuInstruction } from "../src/amd.mjs";
import { endReason } from "../src/endrules.mjs";

test("only a beep or silence after the greeting counts as voicemail", () => {
  assert.equal(classifyAmd("machine_end_beep"), "voicemail");
  assert.equal(classifyAmd("machine_end_silence"), "voicemail");
  assert.equal(classifyAmd("machine_end_other"), "maybe_menu");   // Hotel Theodore's phone menu
  assert.equal(classifyAmd("machine_start"), "maybe_menu");
  assert.equal(classifyAmd("human"), "human");
  assert.equal(classifyAmd("unknown"), "unknown");
  assert.equal(classifyAmd(undefined), "unknown");
});

test("menu instruction prefers keypad navigation when possible; both forbid spoken sound labels", () => {
  const m = menuInstruction("Please call back.");
  assert.match(m, /Use press_digit for the key that matches the call's task, then wait for the next prompt/);
  assert.match(m, /stay quiet and wait on the line for a person/);
  assert.match(m, /Only if you hear a beep or it asks you to leave a message/);
  assert.match(m, /never say sound labels/);
  assert.match(voicemailInstruction("x"), /never say sound labels/);
});

test("voicemail and menu fallback address the recipient while preserving the full request", () => {
  const draft = "I'm calling to ask whether they are open Sunday and their hours. Please call back at +15550009999.";
  for (const instruction of [voicemailInstruction(draft), menuInstruction(draft)]) {
    assert.match(instruction, /Use "you" and "your" for the recipient or their business/);
    assert.match(instruction, /Rephrase any third-person references to the recipient/);
    assert.match(instruction, /Keep references to other people as written/);
    assert.ok(instruction.includes(draft));
  }
});

const base = { direction: "outbound", connected: true, startedMs: 90000, connectedAt: 92000, goodbyeSilenceDue: false, voicemailMinChars: 40 };

test("menu: waiting quietly for the operator never ends the call", () => {
  // Menu spoke, agent stayed quiet, hold music (no transcript) for a long time.
  assert.equal(endReason({ ...base, possibleMachineAt: 100000, machineAgentChars: 0, lastCallerSpeechAt: 99000, now: 160000 }), null);
});

test("menu: an operator picks up and talks after the agent started; no hang-up on a pause", () => {
  const s = { ...base, possibleMachineAt: 100000, machineAgentChars: 120, agentSpokeAfterMachineAt: 101000,
    lastAgentSpeechAt: 110000, lastCallerSpeechAt: 112000 };
  assert.equal(endReason({ ...s, now: 125000 }), null);
});

test("no-beep greeting: message left, nobody answered, 5 s quiet -> hang up", () => {
  const s = { ...base, possibleMachineAt: 100000, machineAgentChars: 120, agentSpokeAfterMachineAt: 101000,
    lastAgentSpeechAt: 110000, lastCallerSpeechAt: 99000 };
  assert.equal(endReason({ ...s, now: 114000 }), null);
  assert.equal(endReason({ ...s, now: 115000 }).reason, "hangup.message_left_after_menu");
});
