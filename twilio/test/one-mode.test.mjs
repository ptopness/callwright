// Inquiry on the silent engine: finish on a recorded answer, talk to a person.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as drain } from "node:timers/promises";
import { createMenuInspection, menuObjectives, recordedInquiryAnalysis } from "../src/menu-inspection.mjs";
import { interpretationRequest } from "../src/ivr-v2/interpretation.mjs";
import { navigation } from "../src/ivr-v2/controller.mjs";
import { planCallGoals } from "../src/goals.mjs";
import { canFinishOnRecording, readback } from "../src/brief.mjs";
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
  const events = [], inputs = [], digits = [], said = [], messages = [], permissions = [];
  const call = { callSid: "fake", connectedAt: 1, ...extra.call };
  const state = { active: true };
  const socket = { readyState: 1, OPEN: 1, send(frame, cb) { digits.push(JSON.parse(frame).dtmf.digits); cb(); } };
  const provider = { getWebSocket: () => socket, modelSend: (_, payload) => said.push(payload.content) };
  const menu = createMenuInspection({
    call, mode: "inquiry", stateful: true, silentIvrV2: true, objective: "When is the office open?",
    isActive: () => state.active, onDecision: (evt, d) => events.push({ evt, ...d }), onTone() {},
    onVoicemail: () => { messages.push(Date.now()); state.active = false; },
    decide: async input => {
      if (input.silentNavigation.phase === "permission") {
        permissions.push(input.silentNavigation);
        if (extra.allowed === "fail") throw Error("unavailable");
        return { allowed: extra.allowed ?? true };
      }
      inputs.push(input);
      const read = reads[Math.min(inputs.length, reads.length) - 1];
      if (read === "fail") throw Error("unavailable");
      return read;
    }, ...extra,
  });
  const h = {
    menu, events, inputs, digits, said, messages, permissions, state, call, ended: null,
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

test("no message is left when the caller ruled it out or that check fails", async t => {
  const silentObjective = { goal: "Is it open?", caller_constraints: ["Do not leave voicemail."] };
  for (const [allowed, checks] of [[false, 1], ["fail", 2]]) {
    const h = setup(t, [voicemail], { allowed, silentObjective });
    h.hear("Leave a message after the tone.");
    await h.run(2500);
    h.menu.markRecordingReady("machine_end_beep");
    assert.equal(await h.run(12000), "hangup.phone_menu_inquiry_voicemail");
    assert.deepEqual([h.messages, h.said], [[], []]);
    assert.ok(allowed === false ? h.permissions.length === checks : h.permissions.length >= checks);
    assert.deepEqual(h.permissions[0].goal, silentObjective);
    t.mock.timers.reset();
  }
  const { input, schema } = interpretationRequest({ phase: "permission", goal: silentObjective, segments: [], tones: [] });
  assert.deepEqual(JSON.parse(input[1].content), silentObjective);
  assert.deepEqual(Object.keys(schema.properties), ["allowed"]);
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

test("voicemail and then a person needs a second person check before the voice starts", async t => {
  for (const opening of [true, false]) {
    const h = setup(t, [...(opening ? [] : [press("1", 1)]), voicemail, person, person]);
    h.hear("For records press 1.");
    await h.run(1000);
    if (!opening) {
      h.menu.playback(1, Date.now());
      h.hear(" Records.");
      await h.run(500);
    }
    h.hear(" Hello?");
    await h.run(500);
    assert.equal(h.menu.speechAllowed, false);
    assert.deepEqual(h.said, []);
    assert.equal(await h.run(4000), null);
    assert.equal(h.menu.speechAllowed, true);
    assert.equal(h.inputs.length, opening ? 3 : 4);
    t.mock.timers.reset();
  }
});

test("one person check that is never confirmed ends the call without speaking", async t => {
  for (const reads of [[person, "fail"], [press("1", 1), person, "fail"]]) {
    const h = setup(t, reads);
    h.hear("For records press 1.");
    await h.run(1000);
    if (reads.length === 3) { h.menu.playback(1, Date.now()); h.hear(" Records?"); }
    assert.equal(await h.run(8000), "hangup.phone_menu_inquiry_stopped");
    assert.deepEqual(h.said, []);
    assert.equal(h.menu.answered, false);
    t.mock.timers.reset();
  }
  // The same when the request budget runs out before a second look.
  const state = navigation("Hours?", { requestLimit: 2, confirmStop: true, pickup: true });
  state.hear("Hello?", 1);
  state.resolve(state.request(600).id, person, 700);
  assert.equal(state.request(9000), null);
  assert.deepEqual([state.ended, state.answered], ["person", false]);
});

test("a person or a new menu can still take over while a voicemail waits to record", async t => {
  const h = setup(t, [voicemail, voicemail, person]);
  h.hear("Leave a message after the tone.");
  await h.run(5000);
  assert.equal(h.events.findLast(e => e.reason).reason, "opening_voicemail");
  const checks = h.inputs.length;
  assert.equal(checks, 2, "nothing is read again without new words");
  h.hear(" Hello, this is Sam.");
  // A late signal cannot release a message until the new words are read.
  h.menu.markRecordingReady("machine_end_silence");
  assert.deepEqual(h.messages, []);
  assert.equal(await h.run(10000), null);
  assert.deepEqual(h.messages, []);
  assert.match(h.said.at(-1), /live person/);
  assert.equal(h.menu.speechAllowed, true);
  t.mock.timers.reset();
  const next = setup(t, [voicemail, voicemail, press("2", 2), wait]);
  next.hear("Leave a message after the tone.");
  await next.run(4000);
  next.hear(" Or press 2 for parts.");
  assert.equal(await next.run(12000), null);
  assert.deepEqual(next.digits, ["2"]);
});

test("speech still being transcribed holds the voicemail message, but a beep does not for long", async t => {
  const h = setup(t, [voicemail, voicemail, person]);
  h.hear("Leave a message after the tone.");
  await h.run(4000);
  h.menu.audio(Date.now());
  h.menu.transcript(Date.now(), { getWebSocket: () => null }, "stream", " ");
  h.menu.markRecordingReady("machine_end_silence");
  await h.run(1000);
  assert.deepEqual(h.messages, []);
  h.hear(" Hello, this is Sam.");
  assert.equal(await h.run(10000), null);
  assert.deepEqual(h.messages, []);
  assert.match(h.said.at(-1), /live person/);
  t.mock.timers.reset();

  const beep = setup(t, [voicemail]);
  beep.hear("Leave a message after the tone.");
  await beep.run(4000);
  beep.menu.audio(Date.now());
  beep.menu.markRecordingReady("machine_end_beep");
  assert.deepEqual(beep.messages, []);
  await beep.run(2000);
  assert.equal(beep.messages.length, 1);
  t.mock.timers.reset();

  // A line that never goes quiet cannot hold the message forever.
  const hum = setup(t, [voicemail]);
  hum.hear("Leave a message after the tone.");
  await hum.run(4000);
  const from = Date.now();
  hum.menu.audio(from);
  hum.menu.markRecordingReady("machine_end_beep");
  while (!hum.messages.length && Date.now() - from < 9000) {
    hum.menu.audio(Date.now());
    await hum.run(500);
  }
  assert.equal(hum.messages[0] - from, 5000);
});

test("a voicemail greeting that gives the answer late finishes the call instead of leaving a message", async t => {
  const answered = { ...answer, scene: "voicemail" };
  // The answer can come on the second check, or after voicemail was confirmed.
  for (const before of [1, 2]) {
    const h = setup(t, [...Array(before).fill(voicemail), answered]);
    h.hear("You have reached the records office.");
    await h.run(before === 1 ? 1000 : 4000);
    assert.equal(h.inputs.length, before);
    h.hear(" We are open nine to five. Leave a message.");
    await h.run(1000);
    h.menu.markRecordingReady("machine_end_beep");
    assert.equal(await h.run(8000), "hangup.phone_menu_inquiry_complete");
    assert.deepEqual(h.messages, []);
    t.mock.timers.reset();
  }
  // An answer the next check takes back still leaves a message.
  const h = setup(t, [voicemail, answered, voicemail]);
  h.hear("You have reached the records office.");
  await h.run(1000);
  h.hear(" Leave a message.");
  h.menu.markRecordingReady("machine_end_beep");
  assert.equal(await h.run(6000), null);
  assert.equal(h.messages.length, 1);
});

test("a muted reply finishes before the voicemail message starts", async t => {
  const h = setup(t, [voicemail]);
  h.hear("Leave a message after the tone.");
  await h.run(4000);
  h.menu.agentAudio(true);
  h.menu.markRecordingReady("machine_end_beep");
  assert.deepEqual(h.messages, []);
  assert.equal(h.menu.speechAllowed, false);
  assert.match(h.said.at(-1), /Stop speaking immediately/);
  await h.run(500);
  assert.deepEqual(h.messages, []);
  await h.run(500);
  assert.equal(h.messages.length, 1);
  assert.equal(h.said.length, 1);
  assert.equal(h.menu.speechAllowed, true);
});

test("words that arrive during the second person check are read before the voice starts", async t => {
  for (const [third, digits, speaks] of [[press("2", 3, "new"), ["1", "2"], false], [person, ["1"], true]]) {
    let release;
    const slow = new Promise(resolve => { release = resolve; });
    const h = setup(t, [press("1", 1), person, slow, third]);
    h.hear("For records press 1.");
    await h.run(1000);
    h.menu.playback(1, Date.now());
    h.hear(" Hello, records.");
    await h.run(1500);
    assert.equal(h.inputs.length, 3);
    h.hear(" For copies, press 2.");
    release(person);
    await drain();
    assert.equal(h.menu.speechAllowed, false);
    assert.equal(h.events.at(-1).reason, "stop_unconfirmed");
    await h.run(1000);
    assert.deepEqual(h.digits, digits);
    assert.equal(h.menu.speechAllowed, speaks);
    t.mock.timers.reset();
  }
});

test("someone who keeps talking is answered even after a first answer is retracted", () => {
  const state = navigation("Hours?", { confirmStop: true, pickup: true });
  const reads = [{ ...person, progress: "complete", answer: "Nine to five.", evidence: 1 }, person, person];
  let at = 0;
  for (const read of reads) {
    assert.equal(state.ended, undefined);
    // They never leave the pause that would settle it sooner.
    state.hear(" Hello?", at += 500);
    const q = state.request(at + 700, { quiet: true });
    state.hear(" Anyone there?", at += 800);
    state.resolve(q.id, read, at += 100);
  }
  assert.deepEqual([state.ended, state.answered], ["person", true]);
});

test("a muted reply finishes before a person is spoken to, within three seconds", async t => {
  for (const runsOn of [false, true]) {
    const h = setup(t, [press("1", 1), person]);
    h.hear("For records press 1.");
    await h.run(1000);
    h.menu.playback(1, Date.now());
    h.hear(" Records, hello?");
    await h.run(500);
    h.menu.agentAudio(true);
    const started = Date.now();
    while (!h.menu.speechAllowed && Date.now() - started < 6000) {
      await h.run(500);
      if (runsOn && !h.menu.speechAllowed) h.menu.agentAudio(true);
    }
    assert.equal(h.ended, null);
    assert.equal(h.menu.speechAllowed, true);
    assert.match(h.said.at(-1), /live person/);
    if (runsOn) {
      assert.match(h.said[0], /Stop speaking immediately/);
      const waited = Date.now() - started;
      assert.ok(waited >= 3000 && waited <= 4000, String(waited));
    }
    t.mock.timers.reset();
  }
});

test("someone who keeps talking on a direct pickup is answered after three checks", async t => {
  const h = setup(t, [person]);
  for (let i = 0; i < 10 && !h.menu.speechAllowed; i++) {
    h.hear(" Can you hear me?");
    await h.run(1000);
  }
  assert.equal(h.menu.speechAllowed, true);
  assert.equal(h.inputs.length, 3);
  assert.equal(h.ended, null);
});

// Heard on a real call on 2026-12-29: 5 was pressed before "medical records" came up.
const clinic = [" To schedule an appointment, please press 3. For Rx refills, please press 4.",
  " For clinical and post-op questions, please press 5.", " For surgery scheduling, please press 6."];
const possible = (key, offer) => ({ ...press(key, offer), match: "possible" });

test("a choice that only might fit waits for the rest of the menu", async t => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const h = setup(t, [possible("5", 2), slow, { ...press("9", 4), match: "clear" }]);
  h.hear(clinic[0]);
  h.hear(clinic[1]);
  await h.run(500);
  // The first check answered at once, before any pause.
  assert.equal(h.events.at(-1).reason, "better_choice_possible");
  h.hear(clinic[2]);
  await h.run(1000);
  h.hear(" For medical records, please press 9.");
  release(possible("5", 2));
  await drain();
  assert.deepEqual(h.digits, []);
  await h.run(3000);
  assert.deepEqual(h.digits, ["9"]);
});

test("that choice is still pressed soon after a menu that plays once", async t => {
  for (const noise of [false, true]) {
    const h = setup(t, [possible("5", 2)]);
    clinic.forEach(text => h.hear(text));
    const from = Date.now();
    while (!h.digits.length && Date.now() - from < 9000) {
      await h.run(500);
      if (noise) h.menu.audio(Date.now());
    }
    assert.deepEqual(h.digits, ["5"]);
    assert.ok(Date.now() - from <= (noise ? 5000 : 2000), `took ${Date.now() - from} ms`);
    t.mock.timers.reset();
  }
});

test("a menu that loops without a pause is settled by a long repeat, in any language", async t => {
  const loop = [" Pour un rendez-vous, appuyez sur 3.", " Pour une question, appuyez sur 5.", " Pour la facturation, appuyez sur 6."];
  const h = setup(t, [possible("5", 2)]);
  // New words come faster than each check, so there is never any quiet.
  for (let i = 0; i < 20 && !h.digits.length; i++) {
    h.hear(loop[i % 3]);
    await h.run(500);
    h.menu.audio(Date.now());
    if (i < 6) assert.deepEqual(h.digits, []);
  }
  assert.deepEqual(h.digits, ["5"]);
});

test("a new option after a long repeat is still read first", async t => {
  const loop = "To schedule an appointment, press 3. For Rx refills, press 4. For clinical and post-op questions, press 5. For surgery scheduling, press 6. ";
  // The second one begins with words from elsewhere in the menu.
  for (const [intro, added, rest] of [["", " For medical records, press 9.", ""], ["For medical records, have your chart ready. ", " For medical records", ", press 9."]]) {
    let release;
    const slow = new Promise(resolve => { release = resolve; });
    const h = setup(t, [slow, { ...press("9", rest ? 3 : 2), match: "clear" }]);
    h.hear(intro + loop + loop);
    await h.run(500);
    h.hear(added);
    release(possible("5", 1));
    await drain();
    assert.deepEqual(h.digits, []);
    if (rest) h.hear(rest);
    await h.run(1000);
    assert.deepEqual(h.digits, ["9"]);
    t.mock.timers.reset();
  }
});
test("a new option that begins like an earlier one is not the menu starting over", async t => {
  const start = "If you would like to speak with someone about prescriptions, press ";
  const cases = [["4.", possible("4", 1)], ["any other key.", press("2", 1)]];
  // Words the check has not read wait too, even if the menu starts over after them.
  for (const [[key, choice], added] of cases.flatMap(c => ["", " medical records, press 9. " + start].map(more => [c, more]))) {
    const text = start + key;
    let release;
    const slow = new Promise(resolve => { release = resolve; });
    const h = setup(t, [slow, { ...press("9", added ? 2 : 3), match: "clear" }]);
    h.hear(text);
    await h.run(500);
    h.hear(" If you would like to speak with someone about" + added);
    release(choice);
    await drain();
    assert.deepEqual(h.digits, []);
    if (!added) h.hear(" medical records, press 9.");
    await h.run(3000);
    assert.deepEqual(h.digits, ["9"]);
    t.mock.timers.reset();
  }
});

test("a clear choice is pressed while the menu is still playing", async t => {
  const h = setup(t, [{ ...press("5", 2), match: "clear" }]);
  clinic.forEach(text => h.hear(text));
  await h.run(500);
  assert.deepEqual(h.digits, ["5"]);
  const schema = pickup => interpretationRequest({ phase: "live", goal: "Hours?", segments: [{ id: 1, text: "Hi" }], tones: [], pickup }).schema.properties.match;
  assert.deepEqual(schema(true).enum, ["clear", "possible", "none"]);
  assert.equal(schema(false), undefined);
});

test("an unannounced digit waits until no later option can claim it", async t => {
  const start = "For reservations press 1. For the front desk press any other key.";
  const implied = { ...press("2", 1), route: "front desk" };
  // A newer option arrives during the check and takes the digit. A number that is
  // not a key, such as a floor, does not count as announcing it.
  for (const intro of ["", "We are on floor two, suite 2. "]) {
    let release;
    const slow = new Promise(resolve => { release = resolve; });
    const h = setup(t, [slow, { ...implied, key: "3", offer: 2 }]);
    h.hear(intro + start);
    await h.run(1000);
    h.hear(" For billing press 2.");
    release(implied);
    await drain();
    assert.deepEqual(h.digits, []);
    await h.run(3000);
    assert.deepEqual(h.digits, ["3"]);
    t.mock.timers.reset();
  }
  // Sound without words yet also waits, then the same words are read again.
  const sound = setup(t, [implied]);
  sound.hear(start);
  await sound.run(500);
  sound.menu.audio(Date.now() + 500);
  await sound.run(500);
  assert.deepEqual(sound.digits, []);
  await sound.run(2000);
  assert.deepEqual(sound.digits, ["2"]);
  t.mock.timers.reset();
  // It keeps looking, however many checks a sound holds back.
  const state = navigation("Hours?", { confirmStop: true, pickup: true });
  state.hear(start, 1);
  let at = 600;
  for (let i = 0; i < 3; i++) {
    const read = state.request(at, { quiet: true });
    assert.ok(read, "read " + (i + 1));
    state.audio(at + 1000);
    assert.equal(state.resolve(read.id, implied, at + 1100), null);
    at += 1800;
  }
  assert.deepEqual(state.resolve(state.request(at, { quiet: true }).id, implied, at + 1000), { id: 1, key: "2" });
  // An announced digit never waits.
  for (const [text, read, newer] of [[start, press("1", 1), " For billing press 2."],
    ["For parts press two.", press("2", 1), " For sales press 4."]]) {
    let done;
    const pending = new Promise(resolve => { done = resolve; });
    const again = setup(t, [pending, wait]);
    again.hear(text);
    await again.run(1000);
    again.hear(newer);
    done(read);
    await drain();
    assert.deepEqual(again.digits, [read.key]);
    t.mock.timers.reset();
  }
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
  // The model is told to keep going, instead of waiting on what it heard.
  const system = interpretationRequest(h.inputs[0].silentNavigation).input[0].content;
  assert.match(system, /No recording can finish this call/);
  assert.match(system, /Progress: always missing/);
  assert.doesNotMatch(system, /If complete, wait|Prefer an option whose recording/);
});

test("only calls that a recording can satisfy may finish on one, and the preview says so", () => {
  const request = { summary: "Ask the hours.", opening_ask: "When are you open?" };
  const preferred = { date: "2030-01-02", time: "10:00" };
  const base = { target: { business_name: "Parts", phone_number: "+15555550199" }, principal: { name: "Dana Example" } };
  const before = process.env.CALLWRIGHT_SILENT_IVR_V2;
  process.env.CALLWRIGHT_SILENT_IVR_V2 = "1";
  try {
    for (const [allowed, call_type, more, details] of [
      [true, "general_inquiry", {}],
      [true, "general_inquiry", { preferred }],
      [false, "haircut", { preferred }],
      [false, "haircut", { preferred, goal_type: "booking" }],
      [false, "general_inquiry", { goal_type: "message" }],
      [true, "general_inquiry", {}, { phone_menu_exit: "wrong_number" }],
      [false, "haircut", { preferred }, { phone_menu_exit: "wrong_number" }],
    ]) {
      const job = { ...base, call_type, request: { ...request, ...more }, scenario_details: { phone_menu_mode: "inquiry", ...details } };
      assert.equal(canFinishOnRecording(job, planCallGoals(job)), allowed);
      assert.equal(/finish if a recording/.test(readback(job).join("\n")), allowed);
    }
  } finally {
    if (before === undefined) delete process.env.CALLWRIGHT_SILENT_IVR_V2;
    else process.env.CALLWRIGHT_SILENT_IVR_V2 = before;
  }
});

test("an inquiry has to cover every scored goal, while navigate keeps its objective", () => {
  const job = { constraints: ["No payments."], must_confirm: ["The address."], request: {
    summary: "Ask about Saturday.", opening_ask: "Are you open Saturday?", success_when: [
      { key: "open", criterion: "Say if it is open.", capture: "boolean" },
      { key: "until", criterion: "Get the closing time.", capture: "time", when: { goal: "open", equals: true } }] } };
  const plain = menuObjectives(job);
  assert.equal(plain.silentObjective.goal, "Ask about Saturday.\nAre you open Saturday?");
  const full = menuObjectives(job, planCallGoals(job));
  assert.equal(full.objective, plain.objective);
  assert.deepEqual(full.silentObjective.caller_constraints, ["No payments."]);
  assert.match(full.silentObjective.goal, /open: Say if it is open.*\n- until: If open is yes, Get the closing time.*\n- must_confirm_1: The address\.$/s);
  assert.doesNotMatch(full.silentObjective.goal, /payments/);
  // Nothing to add when the summary is the only goal.
  const simple = { request: { summary: "Hours?", opening_ask: "Hours?" } };
  assert.deepEqual(menuObjectives(simple, planCallGoals(simple)), menuObjectives(simple));
  const legacy = { request: { summary: "Hours?", preferred: {} }, must_confirm: ["Holiday hours."] };
  assert.match(menuObjectives(legacy, planCallGoals(legacy)).silentObjective, /- Holiday hours\.$/);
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
  const reason = (...names) => toOutcome({ callSid: "CAy", direction: "outbound", events: names.map(evt => ({ evt })) }).end_reason;
  assert.equal(reason(), undefined);
  assert.equal(reason("tool.end_call", "hangup.end_call", "hangup.armed"), "end_call");
  assert.equal(reason("hangup.requested", "hangup.request_failed"), undefined);
  assert.equal(reason("hangup.requested", "hangup.request_failed", "hangup.goodbye_silence"), "goodbye_silence");
});
