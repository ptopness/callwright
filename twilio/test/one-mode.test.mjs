// Inquiry on the silent engine: finish on a recorded answer, talk to a person.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as drain } from "node:timers/promises";
import { createMenuInspection, recordedInquiryAnalysis } from "../src/menu-inspection.mjs";
import { interpretationRequest } from "../src/ivr-v2/interpretation.mjs";
import { toOutcome } from "../src/mcp.mjs";

const wait = { scene: "menu", transition: "unclear", action: "wait", key: "", route: "", offer: 0,
  access: "none", progress: "missing", answer: "", evidence: 0 };
const press = (key, offer, transition = "initial") => ({ ...wait, action: "press", access: "public", key, route: "records", offer, transition });
const person = { ...wait, scene: "person" };
const voicemail = { ...wait, scene: "voicemail" };
const answer = { ...wait, scene: "recording", progress: "complete", answer: "Open 9 to 5.", evidence: 1 };

// `reads` answers each check in turn. The last one repeats.
function setup(t, reads, extra = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const events = [], inputs = [], digits = [], said = [], messages = [];
  const call = { callSid: "fake", connectedAt: 1, ...extra.call };
  const state = { active: true };
  const socket = { readyState: 1, OPEN: 1, send(frame, cb) { digits.push(JSON.parse(frame).dtmf.digits); cb(); } };
  const provider = { getWebSocket: () => socket, modelSend: (_, payload) => said.push(payload.content) };
  const menu = createMenuInspection({
    call, mode: "inquiry", stateful: true, silentIvrV2: true, objective: "When is the office open?",
    isActive: () => state.active, onDecision: (evt, d) => events.push({ evt, ...d }), onTone() {},
    onVoicemail: () => { messages.push(Date.now()); state.active = false; },
    decide: async input => { inputs.push(input); return reads[Math.min(inputs.length, reads.length) - 1]; }, ...extra,
  });
  const h = {
    menu, events, inputs, digits, said, messages, state, call, ended: null,
    hear(text) { menu.audio(Date.now()); menu.transcript(Date.now(), provider, "stream", text); },
    // The same half-second poll as the live server.
    async run(ms) {
      for (let at = 0; at < ms && !h.ended; at += 500) {
        t.mock.timers.setTime(Date.now() + 500);
        h.ended = menu.tick(Date.now());
        await drain();
      }
      return h.ended;
    },
  };
  return h;
}

test("a recorded answer finishes the call without a word being spoken", async t => {
  const h = setup(t, [answer]);
  h.hear("We are open nine to five.");
  await h.run(1000);
  h.hear(" Every weekday.");
  assert.equal(await h.run(3000), "hangup.phone_menu_inquiry_complete");
  assert.equal(h.menu.answered, false);
  assert.equal(h.menu.speechAllowed, false);
  assert.deepEqual(h.said, []);
  h.state.active = false;
  assert.equal((await h.menu.finishNavigation()).answer, "Open 9 to 5.");
});

test("a person after a menu is confirmed by a second check, then the voice starts", async t => {
  const h = setup(t, [press("1", 1), person]);
  h.hear("For records press 1.");
  await h.run(1000);
  assert.deepEqual(h.digits, ["1"]);
  h.menu.playback(1, Date.now());
  h.hear(" Records, this is Sam.");
  const greeted = Date.now();
  await h.run(500);
  assert.equal(h.events.at(-1).reason, "stop_unconfirmed");
  assert.equal(h.menu.speechAllowed, false);
  await h.run(1500);
  assert.equal(h.menu.speechAllowed, true);
  assert.equal(h.menu.continueConversation, true);
  assert.equal(h.ended, null);
  assert.ok(Date.now() - greeted <= 2000);
  assert.equal(h.said.length, 1);
  assert.match(h.said[0], /continue the original call objective/);
  assert.equal(h.events.filter(e => e.evt === "phone_menu.human_answered").length, 1);
  // The menu engine is finished. The conversation cannot press keys or be ended by it.
  const checks = h.inputs.length;
  h.hear(" Press 2.");
  await h.run(5000);
  assert.equal(h.inputs.length, checks);
  assert.deepEqual(h.digits, ["1"]);
});

test("navigate still hangs up on a person without speaking", async t => {
  const h = setup(t, [person], { mode: "navigate", onVoicemail: undefined });
  h.hear("Front desk, hello?");
  assert.equal(await h.run(8000), "hangup.menu_inspection_stopped");
  assert.deepEqual(h.said, []);
});

test("one mistaken person check does not start the voice over a recording", async t => {
  const h = setup(t, [person, answer]);
  h.hear("Hello and welcome.");
  await h.run(500);
  h.hear(" We are open nine to five.");
  await h.run(1000);
  h.hear(" Every weekday.");
  assert.equal(await h.run(3000), "hangup.phone_menu_inquiry_complete");
  assert.deepEqual(h.said, []);
});

test("an answer found twice ends the call even as a person picks up", async t => {
  const both = { ...answer, scene: "person" };
  const h = setup(t, [press("1", 1), both]);
  h.hear("For hours press 1.");
  await h.run(1000);
  h.menu.playback(1, Date.now());
  h.hear(" We are open nine to five. Hello?");
  assert.equal(await h.run(5000), "hangup.phone_menu_inquiry_complete");
  assert.deepEqual(h.said, []);
});

test("one answer check is not enough to ignore a person", async t => {
  const h = setup(t, [press("1", 1), { ...answer, scene: "person" }, person]);
  h.hear("For hours press 1.");
  await h.run(1000);
  h.menu.playback(1, Date.now());
  h.hear(" Hello?");
  assert.equal(await h.run(3000), null);
  assert.equal(h.menu.speechAllowed, true);
});

test("the carrier's own verdict replaces the second check on a direct pickup", async t => {
  for (const [answeredBy, checks] of [["human", 1], [undefined, 2]]) {
    const h = setup(t, [person], { call: { answeredBy } });
    h.hear("Hello?");
    await h.run(4000);
    assert.equal(h.menu.speechAllowed, true);
    assert.equal(h.inputs.length, checks);
    t.mock.timers.reset();
  }
});

test("a silent line that the carrier calls human can still get a hello", t => {
  const h = setup(t, [wait]);
  assert.equal(h.menu.authorizeSilentHuman(), true);
  const heard = setup2(t);
  assert.equal(heard.menu.authorizeSilentHuman(), false);
  function setup2() {
    t.mock.timers.reset();
    const next = setup(t, [wait]);
    next.hear("Welcome.");
    return next;
  }
});

test("voicemail gets a message only once the carrier says it is recording", async t => {
  const h = setup(t, [voicemail]);
  h.hear("Leave a message after the tone.");
  await h.run(4000);
  assert.deepEqual(h.messages, []);
  assert.equal(h.menu.speechAllowed, false);
  h.menu.markRecordingReady("machine_end_beep");
  assert.equal(h.messages.length, 1);
  assert.equal(h.menu.speechAllowed, true);
  assert.equal(h.menu.answered, true);
});

test("voicemail without that signal ends silently, and hang_up ends at once", async t => {
  const h = setup(t, [voicemail]);
  h.hear("Leave a message after the tone.");
  assert.equal(await h.run(15000), "hangup.phone_menu_inquiry_voicemail");
  assert.deepEqual(h.messages, []);
  t.mock.timers.reset();
  const declined = setup(t, [voicemail], { hangUpOnVoicemail: true });
  declined.hear("Leave a message after the tone.");
  await declined.run(4000);
  assert.equal(declined.messages.length, 1);
});

test("a recording signal from before a key does not count for a later voicemail", async t => {
  const h = setup(t, [press("1", 1), voicemail]);
  h.hear("For records press 1.");
  h.menu.markRecordingReady("machine_end_silence");
  await h.run(1000);
  h.menu.playback(1, Date.now());
  h.hear(" Leave a message.");
  await h.run(4000);
  assert.deepEqual(h.messages, []);
});

test("a wrong-number test says only that and hangs up", async t => {
  const h = setup(t, [person], { wrongNumber: true, option: "Parts", onVoicemail: undefined });
  h.hear("Parts, hello?");
  await h.run(4000);
  assert.match(h.said[0], /Say exactly: Sorry, wrong number/);
  assert.equal(h.menu.continueConversation, false);
  assert.equal(await h.run(9000), "hangup.phone_menu_inquiry_human");
});

test("a booking or message call never finishes on a recording", async t => {
  const h = setup(t, [answer], { recordedAnswers: false });
  h.hear("We are open nine to five.");
  await h.run(1000);
  h.hear(" Every weekday.");
  assert.equal(await h.run(5000), null);
  h.state.active = false;
  assert.equal((await h.menu.finishNavigation()).answer, undefined);
  assert.ok(h.inputs.every(i => !["final", "reread"].includes(i.silentNavigation.phase)));
});

test("key 0 can reach a front desk in an inquiry but never in a silent call", async t => {
  for (const [mode, digits] of [["inquiry", ["0"]], ["navigate", []]]) {
    const h = setup(t, [press("0", 1)], { mode });
    h.hear("For the front desk press 0.");
    await h.run(1000);
    assert.deepEqual(h.digits, digits);
    t.mock.timers.reset();
  }
});

test("it stops at five minutes, and an approved destination limits the route", async t => {
  const h = setup(t, [wait], { option: "Parts", silentObjective: { goal: "Is it open?", caller_constraints: ["No payments."] } });
  h.hear("Please hold.");
  assert.equal(await h.run(299000), null);
  assert.equal(await h.run(2000), "hangup.phone_menu_inquiry_timeout");
  const { goal } = h.inputs[0].silentNavigation;
  assert.equal(goal.goal, "Is it open?");
  assert.deepEqual(goal.caller_constraints, ["No payments.", 'In a phone menu, only choose the option for "Parts".']);
});

test("only an inquiry may choose staff, an operator or any other key", () => {
  const ask = pickup => interpretationRequest({ phase: "live", goal: "Hours?", segments: [{ id: 1, text: "Hi" }], tones: [], pickup }).input[0].content;
  assert.match(ask(false), /Never select staff or employee access, account services, emergency, operator, generic assistance or voicemail/);
  assert.match(ask(false), /single digit 1 through 9/);
  assert.match(ask(false), /Never infer a key\. /);
  assert.match(ask(true), /last resort/);
  assert.match(ask(true), /single digit 0 through 9/);
  assert.match(ask(true), /any other key/);
});

const heard = [{ evt: "phone_menu.answer", source: "navigation_v2", answer: "Open 9 to 5.", verified: true, playbackConfirmed: true }];
const scored = (status, successful) => ({ outcome: { status, successful, reason: "r" }, goals: [{ key: "a" }],
  call_successful: successful, custom_analysis_data: { status, call_summary: "s", unmet_items: "" } });

test("goal scoring can hold back a recorded answer but never deletes it", () => {
  for (const [second, status, successful] of [
    [scored("info_gathered", true), "completed", true],
    [scored("partial", false), "partial", false],
    [scored("failed", false), "answered_unverified", null],
    [{ goals: [], error: "down" }, "completed", true],
    [undefined, "completed", true],
  ]) {
    const result = recordedInquiryAnalysis(heard, second);
    assert.equal(result.outcome.status, status);
    assert.equal(result.outcome.successful, successful);
    assert.equal(result.outcome.source, "menu_inspection");
    assert.equal(result.custom_analysis_data.recorded_answer, "Open 9 to 5.");
    assert.equal(result.custom_analysis_data.status, status);
  }
  const closed = [{ evt: "phone_menu.office_closed", message: "Call Monday." }];
  assert.equal(recordedInquiryAnalysis(closed, scored("failed", false)).outcome.status, "closed");
  assert.equal(recordedInquiryAnalysis(closed, scored("info_gathered", true)).outcome.status, "info_gathered");
});

test("the outcome shows every inquiry key and why Callwright hung up", () => {
  const result = toOutcome({ callSid: "CAx", direction: "outbound", events: [
    { evt: "phone_menu.tone_queued", tone: 1, digit: "5" }, { evt: "phone_menu.playback_mark", tone: 1, afterMs: 9 },
    { evt: "phone_menu.tone_queued", tone: 2, digit: "0" }, { evt: "hangup.phone_menu_inquiry_timeout" }, { evt: "hangup.armed" },
  ], analysis: { outcome: { source: "menu_inspection" } } });
  assert.deepEqual(result.navigation_digits.map(d => d.digit), ["5", "0"]);
  assert.equal(result.end_reason, "phone_menu_inquiry_timeout");
  assert.equal(toOutcome({ callSid: "CAy", direction: "outbound", events: [] }).end_reason, undefined);
});
