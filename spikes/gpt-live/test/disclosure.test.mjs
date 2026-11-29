import { test } from "node:test";
import assert from "node:assert/strict";
import { hasDisclosed, disclosureNudgeDue } from "../src/disclosure.mjs";

test("recognises the disclosure in the agent's words", () => {
  assert.ok(hasDisclosed("Hi there! I'm calling to check whether you're open. I'm an AI assistant."));
  assert.ok(hasDisclosed("and just so you know, I'm an AI assistant calling for a customer"));
  assert.ok(hasDisclosed("This is an automated assistant"));
  // The live-test case: interrupted before the disclosure.
  assert.ok(!hasDisclosed("Hi there! I'm calling to check whether you're open next Sunday, Yeah, I do, thanks."));
});

const base = { direction: "outbound", connected: true, nudged: false, firstAgentSpeechAt: 1000, callerSpokeAt: 2000 };

test("nudges once, only when missing, after the conversation has started", () => {
  assert.equal(disclosureNudgeDue({ ...base, agentText: "Hi there! I'm calling to check", now: 3000 }), false);  // too early
  assert.equal(disclosureNudgeDue({ ...base, agentText: "Hi there! I'm calling to check", now: 6000 }), true);
  assert.equal(disclosureNudgeDue({ ...base, agentText: "...I'm an AI assistant.", now: 6000 }), false);           // already said
  assert.equal(disclosureNudgeDue({ ...base, nudged: true, agentText: "Hi", now: 9000 }), false);                  // once only
  assert.equal(disclosureNudgeDue({ ...base, callerSpokeAt: null, agentText: "Hi", now: 9000 }), false);           // nobody answered yet
  assert.equal(disclosureNudgeDue({ ...base, direction: "inbound", agentText: "Hi", now: 9000 }), false);          // inbound greets with it
});
