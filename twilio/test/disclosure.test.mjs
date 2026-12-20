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
  assert.equal(disclosureNudgeDue({ ...base, agentText: "Hi, I'm calling for Alex. Are you open today?", now: 6000, mode: "on_request" }), false);
  assert.equal(disclosureNudgeDue({ ...base, agentText: "...I'm an AI assistant.", now: 6000 }), false);           // already said
  assert.equal(disclosureNudgeDue({ ...base, nudged: true, agentText: "Hi", now: 9000 }), false);                  // once only
  assert.equal(disclosureNudgeDue({ ...base, callerSpokeAt: null, agentText: "Hi", now: 9000 }), false);           // nobody answered yet
  assert.equal(disclosureNudgeDue({ ...base, direction: "inbound", agentText: "Hi", now: 9000 }), false);          // inbound discloses on request
});

test("waits for the agent to finish its turn before judging (Hyatt Regency double disclosure)", () => {
  // Opener started at 18.6 s; its transcript (with "I'm an AI assistant") hadn't arrived at 22.9 s.
  const s = { ...base, firstAgentSpeechAt: 18600, callerSpokeAt: 17000, agentText: "" };
  assert.equal(disclosureNudgeDue({ ...s, lastAgentSpeechAt: 22800, now: 22900 }), false);   // still speaking
  assert.equal(disclosureNudgeDue({ ...s, lastAgentSpeechAt: 23500, now: 24500 }), false);   // just stopped
  // Once quiet, the transcript has caught up: no nudge if it was said...
  assert.equal(disclosureNudgeDue({ ...s, agentText: "Hi! I'm an AI assistant with a quick question", lastAgentSpeechAt: 23500, now: 25600 }), false);
  // ...and a nudge if it really is missing.
  assert.equal(disclosureNudgeDue({ ...s, agentText: "Hi! Quick question about your gym", lastAgentSpeechAt: 23500, now: 25600 }), true);
});

test("no nudge while the agent has only made sounds (JOEY Bellevue phone menu)", async () => {
  const { realWordCount } = await import("../src/disclosure.mjs");
  assert.equal(realWordCount("[beep] Mm. Eh."), 0);
  assert.equal(realWordCount("[press button] [sigh]"), 0);
  assert.equal(realWordCount("Hi! Quick question"), 3);
  const s = { ...base, firstAgentSpeechAt: 29500, callerSpokeAt: 20000, lastAgentSpeechAt: 30000, now: 34000 };
  assert.equal(disclosureNudgeDue({ ...s, agentText: "[beep] Mm." }), false);
  assert.equal(disclosureNudgeDue({ ...s, agentText: "[beep] Mm. Hi, quick question about your restaurant" }), true);
});
