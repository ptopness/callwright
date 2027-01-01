import assert from "node:assert/strict";
import test from "node:test";
import { createMenuInspection, inspectionAwareAnalysis, menuInspectionOutcome } from "../src/menu-inspection.mjs";
import { menu, option, replayedMenu } from "./fixtures/fireline.mjs";
import { forecast, objective, returningMenu, tucson } from "./fixtures/tucson.mjs";
import { decideMenu } from "../src/menu-decision.mjs";
import { seattle, returnedMenu, parking, concierge, hotels, objective as hotelGoal } from "./fixtures/hotels.mjs";
import { first, second, hours, goal, retest, general, generalGoal, spokenMenu, libraryAnswer, recordedPass, capturedRecording, sharedServiceMenu } from "./fixtures/longmont.mjs";

import { staff, anyOtherKey, noKeyEntered, transferFailed, coolantGoal } from "./fixtures/any-other-key.mjs";
import { hyatt, pickup, followUp, operatorTransfer, operatorMenu } from "./fixtures/hyatt.mjs";

for (const continuous of [true, false]) test("Hyatt operator is a direct hybrid route before the first key, continuous=" + continuous, async () => {
  const transcript = operatorTransfer + operatorMenu;
  for (const hybrid of [false, true]) {
    let body;
    await decideMenu({ hybrid, mode: "auto", continuous, afterKeypress: false, transcript,
      beforeSpeech: followUp, objective: "Connect me with a human at the front desk." }, {
      model: "test", fetchImpl: async (_, opts) => {
        body = JSON.parse(opts.body);
        return { ok: true, json: () => ({ output_text: '{"action":"wait"}' }) };
      },
    });
    const policy = body.input[0].content;
    assert.equal(JSON.parse(body.input[1].content).current_incoming_transcript, transcript);
    assert.equal(policy.includes("Do not select operator"), !hybrid);
    if (hybrid) {
      assert.match(policy, /operator.*direct route/);
      assert.match(policy, /new keypad menu.*transfer/i);
      assert.match(policy, /newSubmenu true.*voice.*keypad/i);
      assert.match(policy, /destination.*contiguous/i);
      assert.doesNotMatch(policy, /Hyatt|press zero/i);
    }
  }
});

test("a mixed menu that offers the digit again after we spoke gets the key", async t => {
  const quote = "For the operator press zero.";
  const mixed = "You can speak or use the keypad. " + quote;
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: x => x.transcript === quote
      ? { action: "press", quote, destination: "operator", keys: "0", inputMode: "keypad", newSubmenu: true }
      : { action: "wait", inputMode: "both" } });
  r.hear("Whom would you like?");
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.hear(mixed, 3000);
  await r.tick(5000);
  r.menu.agentAudio(false);
  r.hear(quote, 6000);
  await r.tick(8000);
  assert.deepEqual(r.frames, ["0"]);
  assert.ok(r.requests.at(-1).beforeSpeech.endsWith(mixed));
});

for (const newSubmenu of [true, false]) test("Hyatt voice, hold, keypad and overlapping speech, newSubmenu=" + newSubmenu, async t => {
  const quote = "For all other inquiries, press zero to be transferred to the hotel operator";
  const answer = Promise.withResolvers();
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: x => x.transcript.includes(quote) ? answer.promise : { action: "wait", inputMode: "voice" } });
  r.hear(followUp);
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.hear(operatorTransfer, 4500);
  await r.tick(6500);
  r.hear(operatorMenu, 40000);
  await r.tick(42000);
  assert.equal(r.requests.at(-1).beforeSpeech, followUp);
  r.menu.agentAudio(false); // "Hotel operator, please" before the decision arrives.
  answer.resolve({ action: "press", keys: "0", quote, destination: "hotel operator", inputMode: "keypad", newSubmenu });
  await r.tick(42500);
  assert.deepEqual(r.frames, newSubmenu ? ["0"] : []);
  // Nothing answered our words, so the menu is still waiting for a key.
  await r.tick(46500);
  await r.tick(47000);
  assert.deepEqual(r.frames, ["0"]);
});

for (const [name, human, hybrid] of [["bot only", false, true], ["synthetic pickup", true, true], ["ordinary", true, false]]) {
  test("Grand Hyatt " + name, async t => {
    let rings = 0;
    const call = { callSid: "hotel", connectedAt: 1 };
    if (hybrid) call.onHuman = () => rings++;
    const r = replay(t, { call, mode: "auto", decide: ({ transcript }) => {
      if (transcript.endsWith(pickup)) return { action: "human", quote: pickup, livePerson: true };
      // Even an exact quotation of the automated invitation isn't enough.
      return { action: "human", quote: transcript.trim(), livePerson: false };
    } });
    let clock = 1;
    for (const [role, text] of hyatt) {
      if (role === "assistant") r.menu.agentAudio(false);
      else { r.hear(text, clock); await r.tick(clock += 2100); }
      assert.equal(rings, 0);
    }
    if (human) {
      r.hear(pickup, clock);
      await r.tick(clock += 2100);
      r.hear(pickup, clock);
      await r.tick(clock += 2100);
    }
    assert.equal(rings, human && hybrid ? 1 : 0);
    assert.deepEqual(r.frames, []);
  });
}

for (const inputMode of ["voice", "both"]) test("Grand Hyatt hybrid can answer the follow-up after " + inputMode + " routing", async t => {
  const opening = hyatt[0][1].trim() + " today";
  const followUp = "I'm happy to answer questions about parking, our restaurant or any other amenity and policy. Before I connect you, is there anything I can help you with";
  const keypad = "For room service, press four.";
  const call = { connectedAt: 1, callSid: "hotel", onHuman: assert.fail };
  const r = replay(t, { mode: "auto", call, allowVoicemail: true, decide: ({ transcript }) =>
    transcript === opening ? { action: "menu", quote: opening, inputMode } :
    transcript === keypad ? { action: "menu", quote: keypad, inputMode: "keypad" } : { action: "wait" } });
  r.hear(opening);
  await r.tick(2000);
  assert.equal(r.menu.onMachine, false);
  r.menu.agentAudio(false);
  r.menu.audio(4000);
  r.hear(followUp, 4200);
  assert.equal(r.menu.onMachine, false, "the follow-up must not mute the reply while classification runs");
  await r.tick(6000);
  assert.equal(r.menu.onMachine, false, "wait is not a command to silence an ongoing conversation");
  r.hear(keypad, 6600);
  await r.tick(8800);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.frames, []);
});

test("hybrid voice continuation stays audible across streaming menu then settled wait", async t => {
  const quote = "How can I help?";
  const next = "Before I connect you, is there anything I can help you with?";
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: x => x.transcript === quote ? { action: "menu", quote, inputMode: "voice" } :
      x.transcript.includes(quote) ? { action: "menu", quote: next, inputMode: "both" } : { action: "wait" } });
  r.hear(quote);
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.menu.audio(8300);
  r.hear(next, 8500);
  await r.tick(8900);
  assert.equal(r.requests.filter(x => !x.humanOnly).length, 2);
  assert.equal(r.requests.filter(x => x.humanOnly).length, 1);
  assert.equal(r.menu.onMachine, false);
  await r.tick(10500);
  assert.equal(r.events.at(-1).reason, "wait");
  assert.equal(r.menu.onMachine, false);
});

for (const repeat of [false, true]) test("hybrid speech during keypad classification, repeat=" + repeat, async t => {
  const quote = "For the pool, press four.";
  const intro = "For recreation, press or say one." + (repeat ? " " + quote : "");
  const next = Promise.withResolvers();
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: x => x.transcript === intro ? { action: "menu", quote: intro, inputMode: "both" } : next.promise });
  r.hear(intro);
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.hear("Welcome to recreation. " + quote, 3000);
  await r.tick(5000);
  r.menu.agentAudio(false);
  next.resolve({ action: "press", keys: "4", quote, destination: "pool", inputMode: "keypad", newSubmenu: true });
  await r.tick(5100);
  assert.deepEqual(r.frames, ["4"]);
  assert.equal(r.requests.at(-1).beforeSpeech, intro);
});

test("Grand Hyatt hybrid reply can precede the settled voice classification", async t => {
  const quote = "How may I assist you today?";
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: () => ({ action: "menu", quote, inputMode: "voice" }) });
  r.hear(quote);
  r.menu.agentAudio(false);
  await r.tick(2000);
  r.hear("Before I connect you, is there anything I can help you with?", 3000);
  assert.equal(r.menu.onMachine, false);
});

// Costco member services, 2026-12-27. The reply was cut off at the first
// prompt and nothing was heard again until an employee answered.
const costco = [
  "Hello, I am Costco's AI virtual assistant, not a live agent. I can help you with membership renewals and more. Tell me, how can I help you",
  "I am sorry, I did not catch that. I can help you with membership renewals and more. So, how can I help you today",
  "Do you have a membership with Costco",
];

for (const hybrid of [true, false]) test("Costco: one voice prompt misread as a keypad menu does not silence any answer, hybrid=" + hybrid, async t => {
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "costco", ...(hybrid && { onHuman: assert.fail }) },
    decide: x => x.humanOnly ? { action: "wait" }
      : { action: "menu", quote: x.transcript.trim(), inputMode: x.transcript.includes("Hello") ? "keypad" : "voice" } });
  for (const [i, prompt] of costco.entries()) {
    r.hear(prompt, 1 + i * 9000);
    await r.tick(2000 + i * 9000);
    assert.equal(r.menu.speechAllowed, true, prompt);
    // Until the misread is corrected, a goodbye does not end the call either.
    assert.equal(r.menu.onMachine, i === 0, prompt);
    r.menu.agentAudio(false);
  }
  assert.deepEqual(r.frames, []);
});

test("Costco: a prompt with an unclear input mode never mutes a call that must reach a person", async t => {
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "costco", onHuman: assert.fail },
    decide: x => x.humanOnly ? { action: "wait" } : x.transcript.includes("press one") ? operator
      : { action: "menu", quote: x.transcript.trim(), inputMode: "unknown" } });
  let ms = 1;
  for (const prompt of costco) {
    r.hear(prompt, ms);
    r.menu.agentAudio(false);
    await r.tick(ms + 2000);
    assert.equal(r.menu.onMachine, false, prompt);
    ms += 7000;
  }
  r.hear(longMenu[0], ms);
  await r.tick(ms + 2000);
  assert.equal(r.menu.onMachine, true, "a clear keypad menu is a machine");
});

test("an unclear check does not end a spoken exchange already under way", async t => {
  const next = "Are you a member with us";
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "costco", onHuman: assert.fail },
    decide: x => x.humanOnly ? { action: "wait" }
      : { action: "menu", quote: x.transcript.trim(), inputMode: x.transcript.includes(next) ? "unknown" : "voice" } });
  r.hear("How can I help you?");
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.hear(next, 5000);
  r.menu.agentAudio(false);
  await r.tick(7000);
  assert.ok(r.requests.some(x => !x.humanOnly && x.transcript.includes(next)), "the unclear check ran");
  assert.equal(r.menu.onMachine, false);
});

const longMenu = ["For hotel information and valet, press one.", " For dining, press two.", " For billing, press three.",
  " For lost and found, press four.", " For reservations, press six.", " For the hotel operator, press nine."];

// More of the menu always arrives while a check is running.
async function hearMenu(t, result, call) {
  let answer;
  const r = replay(t, { mode: "auto", call, decide: () => new Promise(resolve => { answer = () => resolve(result); }) });
  let ms = 1;
  for (const text of longMenu) {
    r.hear(text, ms);
    answer?.();
    r.menu.audio(ms);
    await r.tick(ms + 400);
    await r.tick(ms += 3000);
  }
  return { ...r, answer: () => answer() };
}
const operator = { action: "press", keys: "1", quote: longMenu[0], destination: "hotel information", inputMode: "keypad" };

test("Fairmont: a keypad menu that outruns every check is still known to be a machine", async t => {
  for (const result of [operator, { action: "menu", quote: longMenu[0], inputMode: "keypad" }]) {
    const r = await hearMenu(t, result);
    assert.ok(r.events.some(e => e.reason === "stale"), "a check was outrun");
    assert.equal(r.menu.onMachine, true);
    t.mock.timers.reset();
  }
});

test("a person who answers after an outrun keypad menu still gets a reply", async t => {
  const result = { ...operator };
  const r = await hearMenu(t, result);
  assert.equal(r.menu.onMachine, true);
  Object.assign(result, { action: "human", quote: "Front desk, this is Dana.", livePerson: true });
  r.hear(" Front desk, this is Dana.", 20000);
  for (let ms = 21000; ms < 30000; ms += 500) { await r.tick(ms); r.answer(); }
  assert.equal(r.menu.onMachine, false);
  assert.ok(r.events.some(e => e.action === "human"));
});

test("a keypad menu after a speech menu and a long hold is still a machine when it outruns its checks", async t => {
  let answer;
  const r = replay(t, { mode: "auto", decide: x => x.transcript.includes("press one")
    ? new Promise(resolve => { answer = () => resolve(operator); }) : { action: "menu", quote: "How can I help?", inputMode: "voice" } });
  r.hear("How can I help?");
  await r.tick(2000);
  assert.equal(r.menu.onMachine, false);
  r.hear(longMenu[0], 40000);
  assert.equal(r.menu.onMachine, false);
  await r.tick(42000);
  r.hear(longMenu[1], 42100);
  answer();
  await r.tick(42200);
  assert.equal(r.menu.onMachine, true);
});

test("an outdated keypad check never cuts off a reply that is already playing", async t => {
  const first = longMenu[0];
  const pending = Promise.withResolvers();
  const r = replay(t, { mode: "auto", decide: x => x.transcript === first ? pending.promise
    : { action: "human", quote: "Front desk, hello?" } });
  r.hear(first);
  await r.tick(2000);
  r.hear(" Front desk, hello?", 2100);
  r.menu.agentAudio(false);
  pending.resolve(operator);
  await r.tick(2200);
  assert.equal(r.menu.speechAllowed, true);
  await r.tick(4000);
  assert.equal(r.menu.speechAllowed, true);
  assert.equal(r.menu.onMachine, false);
});

test("a menu that outruns its checks stays answerable by voice when it takes speech or is unclear", async t => {
  for (const inputMode of ["voice", "both", "unknown", undefined]) {
    const r = await hearMenu(t, { action: "menu", quote: longMenu[0], inputMode });
    assert.equal(r.menu.onMachine, false);
    t.mock.timers.reset();
  }
});

test("hybrid voice replies stop at voicemail", async t => {
  const quote = "What can I help you with?";
  const r = replay(t, { mode: "auto", allowVoicemail: true,
    call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: () => ({ action: "menu", quote, inputMode: "voice" }) });
  r.hear(quote);
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.menu.markRecordingReady("machine_end_beep");
  assert.equal(r.menu.onMachine, true);
});

for (const timing of ["earlier", "during", "pending", "muted"]) test("Hyatt pickup counts only audible speech during the greeting: " + timing, async t => {
  const decision = Promise.withResolvers();
  const pickups = [];
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: info => pickups.push(info) },
    decide: () => decision.promise });
  r.hear("Please wait for the next available agent, or press ");
  r.menu.agentAudio(false);
  r.hear("Front desk, good", 900);
  if (timing === "during") r.menu.agentAudio(false);
  r.hear(" afternoon", 1100);
  await r.tick(2900);
  if (timing === "pending" || timing === "muted") r.menu.agentAudio(timing === "muted");
  if (timing === "during") r.hear(" ".repeat(20), 2950); // whitespace doesn't invalidate the pending decision
  assert.equal(pickups.length, 0);
  decision.resolve({ action: "human", livePerson: true, quote: "Front desk, good afternoon" });
  await r.tick(3000);
  await r.tick(3900);
  assert.deepEqual(pickups, [{ replyStarted: timing === "during" || timing === "pending", greeting: "Front desk, good afternoon", reply: "" }]);
});

test("hybrid pickup after a muted menu leaves the opening to the handoff", async t => {
  let rings = 0;
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: () => rings++ },
    decide: ({ transcript }) => transcript.endsWith(pickup) ? { action: "human", livePerson: true, quote: pickup } :
      { action: "menu", quote: "Press one for the front desk." } });
  r.hear("Press one for the front desk.");
  await r.tick(2000);
  r.hear(pickup, 2500);
  t.mock.timers.setTime(4400);
  r.menu.agentAudio(true);
  await r.tick(4500);
  assert.equal(rings, 0);
  assert.equal(r.menu.onMachine, true);
  r.menu.agentAudio(true);
  await r.tick(5300);
  assert.equal(rings, 1);
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.speech.length, 1);
  assert.match(r.speech[0], /Stop the muted draft/);
});

test("hybrid ignores a greeting decision overtaken by a voicemail beep", async t => {
  const decision = Promise.withResolvers();
  let rings = 0;
  const r = replay(t, { mode: "auto", allowVoicemail: true, call: {
    connectedAt: 1, callSid: "hotel", onHuman: () => rings++,
  }, decide: () => decision.promise });
  r.hear(pickup);
  await r.tick(2000);
  r.menu.markRecordingReady("machine_end_beep");
  decision.resolve({ action: "human", quote: pickup, livePerson: true });
  await r.tick(2100);
  assert.equal(rings, 0);
});

test("hybrid passes previous bot answers as context without extending evidence", async t => {
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "hotel", onHuman: assert.fail },
    decide: () => ({ action: "wait" }) });
  r.hear("Gym hours.");
  await r.tick(2000);
  r.hear("Can I help?", 3000);
  await r.tick(5000);
  assert.equal(r.requests.at(-1).transcript, "Can I help?");
  assert.match(r.requests.at(-1).handoffContext, /Gym hours/);
});

const confirmedPickup = { action: "human", livePerson: true, quote: pickup };

function hybridReplay(t, decide, options = {}) {
  const rings = [];
  const call = { connectedAt: 1, callSid: "hotel", onHuman: info => rings.push(info) };
  return { ...replay(t, { mode: "auto", allowVoicemail: true, call, decide, ...options }), call, rings };
}

test("early hybrid pickup follows hold after 250 ms quiet, without muting or repeating the greeting", async t => {
  const early = Promise.withResolvers();
  const r = hybridReplay(t, x => x.humanOnly ? early.promise : { action: "wait" });
  r.hear("Please hold.");
  await r.tick(2000);
  r.hear(pickup, 3000);
  r.menu.audio(3100);
  await r.tick(3349);
  assert.equal(r.requests.length, 1);
  await r.tick(3350);
  assert.equal(r.requests.at(-1).humanOnly, true);
  assert.equal(r.requests.at(-1).transcript, pickup);
  assert.equal(r.menu.onMachine, false);
  r.menu.agentAudio(false);
  early.resolve(confirmedPickup);
  await r.tick(3500);
  await r.tick(5500);
  assert.deepEqual(r.rings, [{ replyStarted: true, greeting: pickup, reply: "" }]);
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.frames, []);
  assert.equal(r.events.some(e => e.source === "early_pickup" && e.reason === "human"), true);
});

test("early hybrid pickup runs one check at a time and skips superseded fragments", async t => {
  const early = Promise.withResolvers();
  const r = hybridReplay(t, () => r.requests.length === 1 ? early.promise : confirmedPickup);
  r.hear("One moment.");
  await r.tick(300);
  r.hear(" Please hold.", 400);
  await r.tick(700);
  r.hear(pickup, 800);
  await r.tick(1100);
  assert.equal(r.requests.length, 1);
  early.resolve({ ...confirmedPickup, quote: "One moment." });
  await r.tick(1200);
  await r.tick(1300);
  assert.equal(r.requests.length, 2);
  assert.ok(r.requests.every(x => x.humanOnly));
  assert.ok(r.requests[1].transcript.endsWith(pickup));
  assert.equal(r.rings.length, 1);
});

for (const race of ["fallback", "early", "keypad", "voicemail"]) test("early hybrid pickup versus " + race, async t => {
  const early = Promise.withResolvers(), full = Promise.withResolvers();
  let release;
  const r = hybridReplay(t, x => x.humanOnly ? early.promise : full.promise, { sendDone: cb => { release = cb; } });
  const text = "For reception press one. " + pickup;
  const key = { action: "press", keys: "1", quote: "For reception press one.", destination: "reception", inputMode: "keypad" };
  r.hear(text);
  await r.tick(300);
  await r.tick(2000);
  assert.deepEqual(r.requests.map(x => !!x.humanOnly), [true, false]);
  if (race === "early") {
    early.resolve(confirmedPickup);
    await r.tick(2100);
    full.resolve(key);
  } else {
    full.resolve(race === "fallback" ? confirmedPickup : race === "keypad" ? key : { action: "voicemail", quote: pickup });
    await r.tick(2100);
    early.resolve(confirmedPickup);
  }
  await r.tick(2200);
  assert.deepEqual(r.frames, race === "keypad" ? ["1"] : []);
  assert.equal(r.rings.length, ["fallback", "early"].includes(race) ? 1 : 0);
  release?.();
});

for (const change of ["audio", "voicemail continuation", "beep", "disconnect", "transfer"]) test("early hybrid pickup expires on " + change, async t => {
  const early = Promise.withResolvers();
  const r = hybridReplay(t, () => early.promise, { information: true });
  r.hear("Hello?");
  await r.tick(300);
  assert.equal(r.requests[0]?.humanOnly, true);
  if (change === "audio") r.menu.audio(400);
  if (change === "voicemail continuation") r.hear(" Sorry I missed you.", 400);
  if (change === "beep") r.menu.markRecordingReady("machine_end_beep");
  if (change === "disconnect") r.deactivate();
  if (change === "transfer") assert.equal(r.menu.transfer("confirmed"), "listen");
  early.resolve({ ...confirmedPickup, quote: "Hello?" });
  await r.tick(500);
  assert.deepEqual(r.rings, []);
});

test("early hybrid pickup cannot act on ungrounded, nonhuman or non-pickup responses or suppress fallback", async t => {
  const invalid = [{ ...confirmedPickup, quote: "Other" }, { ...confirmedPickup, livePerson: false },
    { action: "press", keys: "1", quote: pickup }, { action: "voicemail", quote: pickup }, { action: "wait" }, null];
  const r = hybridReplay(t, x => {
    if (!x.humanOnly) return confirmedPickup;
    const result = invalid.shift();
    if (!result) throw Error("classifier offline");
    return result;
  });
  for (let n = 1; n <= 6; n++) {
    r.hear(pickup, n * 500);
    await r.tick(n * 500 + 300);
    await r.tick(n * 500 + 400);
    assert.equal(r.requests.filter(x => x.humanOnly).length, n);
    assert.equal(r.rings.length, 0);
  }
  assert.deepEqual(r.frames, []);
  assert.equal(r.menu.onMachine, false);
  await r.tick(5000);
  assert.equal(r.rings.length, 1);
});

for (const result of ["pickup", "error", "new audio"]) test("early hybrid pickup shares the post-key check: " + result, async t => {
  const early = Promise.withResolvers();
  let checks = 0;
  const r = hybridReplay(t, x => {
    if (x.humanOnly) return ++checks === 1 ? early.promise : confirmedPickup;
    return x.afterKeypress ? { action: "incomplete" } : kiaChoice;
  });
  r.hear(kiaMenu);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["3"]);
  r.hear(pickup, 2100);
  await r.tick(2400);
  assert.equal(checks, 0, "wait for the playback mark");
  r.call.playedTone = 1;
  await r.tick(2500);
  assert.equal(checks, 1);
  await r.tick(4000);
  assert.equal(checks, 1, "no second human-only request while the first is pending");
  if (result === "new audio") r.menu.audio(4100);
  if (result === "error") early.reject(Error("offline"));
  else early.resolve(confirmedPickup);
  await r.tick(4200);
  assert.equal(checks, result === "error" ? 2 : 1);
  assert.equal(r.rings.length, result === "new audio" ? 0 : 1);
});

for (const music of [true, false]) test("a hybrid call holds for two hours of repeating announcements, then rings, music " + music, async t => {
  const menuPrompt = "For membership, press one. For orders, press two.";
  const hold = " Thank you for holding. Your call is important to us. Please stay on the line and the next agent will be with you.";
  const r = hybridReplay(t, x => x.transcript.includes(pickup) ? confirmedPickup
    : x.transcript.includes(menuPrompt) ? { action: "menu", quote: menuPrompt } : { action: "wait" });
  r.hear(menuPrompt);
  await r.tick(2000);
  let now = 2000;
  for (let n = 1; n <= 240; n++) {
    for (let step = 0; step < 60; step++) {
      now += 500;
      if (music) r.menu.audio(now);
      if (step === 20) r.hear(hold, now);
      assert.equal(await r.tick(now), null);
    }
  }
  assert.ok(r.requests.length > 120 && r.requests.length < 1000, String(r.requests.length));
  assert.deepEqual(r.rings, []);
  r.hear(" " + pickup, now + 500);
  for (let i = 1; i <= 16; i++) await r.tick(now + 500 + i * 500);
  assert.equal(r.rings.length, 1);
});

test("a hybrid call still rings after four hours of announcements 2.5 s apart", async t => {
  const r = hybridReplay(t, x => x.transcript.includes(pickup) ? confirmedPickup : { action: "wait" });
  const total = 4 * 3600 / 2.5;
  for (let n = 1; n <= total; n++) {
    r.hear("Hold.", n * 2500);
    await r.tick(n * 2500 + 300);
    await r.tick(n * 2500 + 2000);
  }
  assert.equal(r.requests.filter(x => x.humanOnly).length, 2000);
  assert.equal(r.requests.length, 2000 + total);
  assert.deepEqual(r.rings, []);
  const end = (total + 1) * 2500;
  r.hear(pickup, end);
  await r.tick(end + 2000);
  await r.tick(end + 4000);
  assert.equal(r.rings.length, 1);
});

test("early hybrid pickup does not run on ordinary calls", async t => {
  const r = replay(t, { mode: "auto", decide: () => confirmedPickup });
  r.hear(pickup);
  await r.tick(300);
  assert.deepEqual(r.requests, []);
  await r.tick(2000);
  assert.equal(r.requests.length, 1);
  assert.ok(!r.requests[0].humanOnly);
});

// Hyatt Regency Paris Etoile, 2026-12-31: a person answered while the voice was muted after a
// keypress, waited, said "Allo" twice and hung up 14.3 s after the key. No check ever ran.
const parisMenu = "Hello and welcome to Hyatt Regency Paris Étoile. For any concierge request press 3. For any other request press 4.";
const parisGreeting = "Hello Hyatt Regency Paris Étoile ici, bonjour, comment puis-je vous aider";
async function pressedInParis(t, humanOnly, { onHuman, ...options } = {}) {
  const call = { connectedAt: 1, callSid: "paris", ...(onHuman && { onHuman }) };
  const r = replay(t, { mode: "auto", call, information: true, allowVoicemail: true, ...options, decide: x => x.humanOnly ? humanOnly(x)
    : x.transcript.includes("press 4") ? { action: "press", keys: "4", quote: "For any other request press 4.", destination: "any other request", inputMode: "keypad", route: "direct" }
      : { action: "wait" } });
  r.hear(parisMenu);
  await r.tick(2000);
  await r.tick(2100);
  assert.deepEqual(r.frames, ["4"]);
  call.playedTone = 1;
  assert.equal(r.menu.onMachine, true);
  return r;
}

for (const noisy of [false, true]) test("a person who answers during the mute after a keypress is answered, noisy=" + noisy, async t => {
  const r = await pressedInParis(t, x => ({ action: "human", quote: x.transcript.trim() }));
  noise(t, r, 8000, 8900);
  r.hear(parisGreeting, 9000);
  // The voice model replied, but nobody could hear it.
  for (let ms = 9100; ms <= 10600; ms += 100) {
    if (noisy) { t.mock.timers.setTime(ms); r.menu.audio(ms); }
    if (ms % 500 === 0) await r.tick(ms);
  }
  assert.equal(r.menu.answered, true);
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.speech.filter(x => /live person answered after a menu/.test(x)).length, 1);
  assert.equal(r.events.filter(e => e.source === "early_pickup" && e.reason === "human").length, 1);
  assert.deepEqual(r.frames, ["4"]);
});

for (const noisy of [false, true]) test("a call that must reach a person rings the owner during the mute after a keypress, noisy=" + noisy, async t => {
  const rings = [];
  const r = await pressedInParis(t, x => ({ action: "human", livePerson: true, quote: x.transcript.trim() }), { onHuman: info => rings.push(info) });
  if (noisy) noise(t, r, 8000, 8900);
  r.hear(parisGreeting, 9000);
  for (let ms = 9100; ms <= 10600; ms += 100) {
    if (noisy) noise(t, r, ms, ms);
    if (ms % 500 === 0) await r.tick(ms);
  }
  assert.deepEqual(rings, [{ replyStarted: false, greeting: parisGreeting, reply: "" }]);
  assert.equal(r.menu.onMachine, false);
});

test("a recording after a keypress stays muted and keeps its own menu check", async t => {
  const r = await pressedInParis(t, () => ({ action: "wait" }));
  r.hear("Please hold while we connect you.", 5000);
  await r.tick(5500);
  assert.equal(r.requests.at(-1).humanOnly, true);
  assert.equal(r.menu.onMachine, true);
  await r.tick(7000);
  assert.ok(!r.requests.at(-1).humanOnly);
  assert.equal(r.menu.answered, false);
  assert.equal(r.menu.onMachine, true);
});

for (const change of ["more words", "earlier quote", "failed check"]) test("no reply after a keypress on " + change, async t => {
  const check = Promise.withResolvers();
  const r = await pressedInParis(t, () => check.promise);
  r.hear("Bonjour.", 5000);
  await r.tick(5500);
  if (change === "more words") r.hear(" Tapez 1 pour les chambres.", 5600);
  if (change === "failed check") check.reject(Error("classifier offline"));
  else check.resolve({ action: "human", quote: change === "earlier quote" ? "Bonj" : "Bonjour." });
  await r.tick(5700);
  assert.equal(r.menu.answered, false);
  assert.equal(r.menu.onMachine, true);
});

const noise = (t, r, from, to) => { for (let ms = from; ms <= to; ms += 100) { t.mock.timers.setTime(ms); r.menu.audio(ms); } };

test("a greeting from before a transfer never completes it", async t => {
  const check = Promise.withResolvers();
  const r = await pressedInParis(t, () => check.promise);
  r.hear(parisGreeting, 5000);
  await r.tick(5500);
  assert.equal(r.requests.at(-1).humanOnly, true);
  r.menu.transfer("request");
  assert.equal(r.menu.transfer("confirmed"), "listen");
  check.resolve({ action: "human", quote: parisGreeting });
  await r.tick(5600);
  assert.equal(r.menu.answered, false);
  assert.equal(r.menu.onMachine, true);
  assert.ok(!r.events.some(e => e.evt === "inquiry.transfer_completed"));
});

test("a person who cuts into the menu after a keypress is answered on a noisy line", async t => {
  const greeting = "Bonjour, comment puis-je vous aider ?";
  const r = await pressedInParis(t, x => x.transcript.includes(greeting) ? { action: "human", quote: greeting } : { action: "wait" });
  const recording = "Thank you for calling the front desk. For room service press 6. For the spa and the fitness centre press 7. ";
  r.menu.audio(4900);
  r.hear(recording, 5000);
  await r.tick(5100);
  noise(t, r, 5200, 7000);
  r.hear(greeting, 7100);
  for (let ms = 7200; ms <= 9000; ms += 100) { noise(t, r, ms, ms); if (ms % 500 === 0) await r.tick(ms); }
  assert.equal(r.menu.answered, true);
  assert.equal(r.menu.onMachine, false);
});

test("a failed person check is tried again, at most twice for the same words", async t => {
  let checks = 0, broken = true;
  const r = await pressedInParis(t, x => { checks++; if (broken) throw Error("classifier offline"); return { action: "human", quote: x.transcript.trim() }; });
  const wait = async (from, to) => { for (let ms = from; ms <= to; ms += 100) { noise(t, r, ms, ms); if (ms % 500 === 0) await r.tick(ms); } };
  noise(t, r, 4800, 4900);
  r.hear("Allô ?", 5000);
  await wait(5100, 10000);
  assert.equal(checks, 3);
  assert.equal(r.menu.onMachine, true);
  broken = false;
  r.hear(" Allô ?", 10100);
  await wait(10200, 11500);
  assert.equal(checks, 4);
  assert.equal(r.menu.onMachine, false);
});

for (const resumed of ["a recording", "a noise"]) test("sound that starts during the person check is looked at again: " + resumed, async t => {
  const first = Promise.withResolvers();
  let checks = 0;
  const r = await pressedInParis(t, x => ++checks === 1 ? first.promise
    : x.transcript.includes("Tapez") ? { action: "wait" } : { action: "human", quote: x.transcript.trim() });
  r.menu.audio(4900);
  r.hear("Bonjour.", 5000);
  await r.tick(5500);
  noise(t, r, 5800, 5900);
  first.resolve({ action: "human", quote: "Bonjour." });
  await r.tick(6000);
  assert.equal(r.menu.answered, false);
  if (resumed === "a recording") r.hear(" Tapez 1 pour les chambres.", 6200);
  await r.tick(6500);
  await r.tick(7000);
  await r.tick(7500);
  assert.equal(r.menu.answered, resumed === "a noise");
});

test("sound that resumes after half a second discards the greeting before it", async t => {
  const check = Promise.withResolvers();
  const r = await pressedInParis(t, x => x.transcript.includes("Tapez") ? { action: "wait" } : check.promise);
  r.menu.audio(4950);
  r.hear("Bonjour.", 5000);
  await r.tick(5300);
  assert.equal(r.requests.at(-1).humanOnly, true);
  noise(t, r, 5500, 5600);
  check.resolve({ action: "human", quote: "Bonjour." });
  await r.tick(5700);
  r.hear(" Tapez 1 pour les chambres.", 6000);
  await r.tick(6500);
  assert.equal(r.menu.answered, false);
  assert.equal(r.menu.onMachine, true);
});

test("speech that has no words yet delays the person check, but endless noise does not stop it", async t => {
  const r = await pressedInParis(t, x => ({ action: "human", quote: x.transcript.trim() }));
  r.menu.audio(4950);
  r.hear("Bonjour.", 5000);
  const before = r.requests.length;
  const wait = async (from, to) => { for (let ms = from; ms <= to; ms += 100) { noise(t, r, ms, ms); if (ms % 500 === 0) await r.tick(ms); } };
  await wait(5700, 8000);
  assert.equal(r.requests.length, before);
  await wait(8100, 8500);
  assert.equal(r.menu.answered, true);
});

test("a person is still found when both the fast and the ordinary check fail once", async t => {
  const call = { connectedAt: 1, callSid: "paris" };
  let fails = 0;
  const r = replay(t, { mode: "auto", call, information: true, decide: x => {
    if (x.transcript.includes("press 4")) return { action: "press", keys: "4", quote: "For any other request press 4.", destination: "any other request", inputMode: "keypad", route: "direct" };
    if (++fails <= 2) throw Error("classifier offline");
    return { action: "human", quote: x.transcript.trim() };
  } });
  r.hear(parisMenu);
  await r.tick(2000);
  await r.tick(2100);
  call.playedTone = 1;
  r.hear(parisGreeting, 5000);
  for (let ms = 5500; ms <= 8000; ms += 500) await r.tick(ms);
  assert.equal(fails, 3);
  assert.equal(r.menu.answered, true);
  assert.equal(r.menu.onMachine, false);
});

test("a retry left over from before a transfer never completes it", async t => {
  let fails = 0;
  const r = await pressedInParis(t, x => { throw Error("classifier offline " + ++fails); });
  r.hear("Allô ?", 5000);
  await r.tick(5500);
  assert.equal(fails, 1);
  r.menu.transfer("request");
  assert.equal(r.menu.transfer("confirmed"), "listen");
  for (let ms = 6500; ms <= 9000; ms += 500) await r.tick(ms);
  assert.equal(fails, 1);
  assert.equal(r.menu.answered, false);
});

test("sound that resumes after a short gap waits for its words before the person check", async t => {
  const r = await pressedInParis(t, x => x.transcript.includes("Tapez") ? { action: "wait" } : { action: "human", quote: x.transcript.trim() });
  r.menu.audio(4950);
  r.hear("Bonjour.", 5000);
  const before = r.requests.length;
  noise(t, r, 5350, 5750);
  await r.tick(6000);
  assert.equal(r.requests.length, before);
  r.hear(" Tapez 1 pour les chambres.", 6100);
  await r.tick(6500);
  assert.equal(r.menu.answered, false);
  assert.equal(r.menu.onMachine, true);
});

// Hyatt Regency Hesperia Madrid, 2026-12-31: a receptionist said "Hola" twice and heard half a question.
const madridGreeting = "Hyatt Regency, le atiende Raquel, ¿en qué le puedo ayudar";

for (const again of ["with words", "without words", "not at all"]) {
  test("the voice is free after a keypress, and the person gets the full opening: greets again " + again, async t => {
    const check = Promise.withResolvers();
    const r = await pressedInParis(t, () => check.promise);
    r.menu.audio(8900);
    r.hear(madridGreeting, 9000);
    await r.tick(9300);
    assert.equal(r.menu.speechAllowed, true);
    r.menu.agentAudio(false);
    if (again !== "not at all") noise(t, r, 9900, 10000);
    if (again === "with words") r.hear(" ¿Hola", 10050);
    t.mock.timers.setTime(10200);
    check.resolve({ action: "human", quote: madridGreeting });
    for (let ms = 10200; ms <= 11300; ms += 100) await r.tick(ms);
    assert.equal(r.menu.answered, true);
    assert.equal(r.menu.speechAllowed, true);
    assert.equal(r.speech.filter(x => /has not included your full opening/.test(x)).length, 1);
  });
}

test("a person who answers directly is not told to hear the opening twice", async t => {
  const quote = "Front desk, how can I help?";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "human", quote }) });
  r.hear(quote);
  r.menu.agentAudio(false);
  await r.tick(2000);
  assert.equal(r.menu.answered, true);
  assert.deepEqual(r.speech, []);
});

test("a menu that acts on our words gets no key meant for the menu before it", async t => {
  const mixed = "For the pool, press or say four.", next = "Pool. For opening times, press one.";
  const r = replay(t, { mode: "auto", decide: x => x.transcript.includes("opening times")
    ? { action: "press", keys: "1", quote: "For opening times, press one.", destination: "opening times", inputMode: "keypad" }
    : { action: "press", keys: "4", quote: mixed, destination: "pool", inputMode: "both" } });
  r.hear(mixed);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false); // "Pool, please."
  await r.tick(2000);
  assert.deepEqual(r.frames, []);
  r.menu.audio(4900);
  r.hear(next, 5000);
  await r.tick(7000);
  await r.tick(12000);
  assert.deepEqual(r.frames, ["1"]);
});

for (const answeredBy of ["machine_end_silence", "machine_end_beep"]) test("a recording signal on a menu holds the voice until the menu is recognized: " + answeredBy, async t => {
  const quote = "For office hours, press two.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: () => ({ action: "menu", quote, inputMode: "keypad" }) });
  r.hear(quote);
  r.menu.markRecordingReady(answeredBy);
  assert.equal(r.menu.speechAllowed, false);
  await r.tick(2000);
  // After a beep it could still be a mailbox with options.
  assert.equal(r.menu.speechAllowed, answeredBy === "machine_end_silence");
});

test("a menu that starts sounding again keeps the held key waiting for its words", async t => {
  const mixed = "For the pool, press or say four.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "4", quote: mixed, destination: "pool", inputMode: "both" }) });
  r.hear(mixed);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  await r.tick(2000);
  for (let ms = 5000; ms <= 6500; ms += 100) { t.mock.timers.setTime(ms); r.menu.audio(ms); if (ms % 500 === 0) await r.tick(ms); }
  assert.deepEqual(r.frames, []);
});

for (const order of ["person", "hangup", "voicemail"]) test("a held key is dropped once the call moves on: " + order, async t => {
  const mixed = "For the pool, press or say four.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, information: true, decide: x => /Dana/.test(x.transcript)
    ? { action: "human", quote: "This is Dana." } : /tone/.test(x.transcript) ? { action: "voicemail", quote: "Leave a message after the tone." }
      : { action: "press", keys: "4", quote: mixed, destination: "pool", inputMode: "both", route: "direct" } });
  r.hear(mixed);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  await r.tick(2000);
  if (order === "person") r.hear("This is Dana.", 3000);
  if (order === "voicemail") r.hear("Leave a message after the tone.", 3000);
  if (order === "hangup") r.deactivate();
  for (let ms = 3500; ms <= 12000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, []);
});

test("a muted reply still playing is stopped before the person is answered", async t => {
  const check = Promise.withResolvers();
  const r = await pressedInParis(t, () => check.promise);
  r.hear(parisGreeting, 9000);
  await r.tick(9500);
  t.mock.timers.setTime(9600);
  r.menu.agentAudio(true);
  check.resolve({ action: "human", quote: parisGreeting });
  await r.tick(9700);
  assert.equal(r.menu.onMachine, true);
  await r.tick(10500);
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.speech.filter(x => /live person answered after a menu/.test(x)).length, 1);
});

// Simulated verifier for timing tests. Safety tests supply their own classification.
function classified(choice, destination = choice.quote?.split(/[ ,]/u)[0]) {
  return { ...choice, action: "public_information", destination };
}

function replay(t, { call = { connectedAt: 1, callSid: "this-call" }, objective, decide, verify, sendDone = cb => cb(), information = false, mode = "inspect", destination, pin, sequence, phoneNumber, wrongNumber, allowVoicemail = false, hangUpOnVoicemail, maxRequests } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const frames = [];
  const requests = [];
  const checks = [];
  const speech = [];
  const events = [];
  const socket = { OPEN: 1, readyState: 1, send(frame, cb) { frames.push(JSON.parse(frame).dtmf.digits); sendDone(cb); } };
  const provider = { getWebSocket: () => socket, modelSend: (_id, event) => speech.push(event.content),
    twilioSend: (_id, frame) => events.push({ evt: "sent", ...frame }) };
  let active = true;
  let proposed;
  const menu = createMenuInspection({
    call, isActive: () => active, information, objective, mode, pin, phoneNumber, sequence, wrongNumber, hangUpOnVoicemail, maxRequests,
    async decide(input) {
      // Existing timing replays simulate agreement unless testing a veto.
      if (input.verifyRoute) {
        checks.push(input);
        return verify ? verify(input) : classified(proposed);
      }
      requests.push(input);
      if (input.destinationOnly && destination) return { action: destination, quote: input.transcript.slice(-60) };
      return proposed = await decide(input); },
    onVoicemail: allowVoicemail ? () => speech.push("confirmed voicemail") : undefined,
    onDraft: () => speech.push("generate privately"),
    onTone() { events.push({ evt: "tone" }); }, onDecision: (evt, details) => events.push({ evt, ...details }),
  });
  return {
    menu, frames, requests, checks, speech, events, provider, socket,
    deactivate() { active = false; },
    hear(text, now = Date.now()) { t.mock.timers.setTime(now); menu.transcript(now, provider, "stream", text); },
    async tick(now) {
      t.mock.timers.setTime(now);
      const reason = menu.tick(now);
      await new Promise(setImmediate);
      return reason ?? menu.tick(now);
    },
  };
}

const mixedPool = "For the pool, press or say four.";
const poolPress = { action: "press", keys: "4", quote: mixedPool, destination: "pool", inputMode: "both" };

test("a key waiting after speech holds back a stuck-call hang-up, but not for long", async t => {
  const r = replay(t, { mode: "auto", decide: () => poolPress });
  r.hear(mixedPool);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  await r.tick(2000);
  assert.ok(r.menu.pressing);
  for (let ms = 2500; ms <= 12500; ms += 500) { t.mock.timers.setTime(ms); r.menu.audio(ms); } // Endless noise.
  assert.deepEqual(r.frames, []);
  assert.ok(!r.menu.pressing);
});

test("a voice that never pauses holds a key back for ten seconds at most", async t => {
  const r = replay(t, { mode: "auto", decide: () => poolPress });
  r.hear(mixedPool);
  for (let ms = 1500; ms <= 11000; ms += 500) {
    t.mock.timers.setTime(ms);
    r.menu.agentAudio(false);
    await r.tick(ms);
  }
  assert.deepEqual(r.frames, []);
  t.mock.timers.setTime(11600);
  r.menu.agentAudio(false);
  await r.tick(11600);
  assert.deepEqual(r.frames, ["4"]);
});

test("sound without words restarts the full wait for a held key", async t => {
  const r = replay(t, { mode: "auto", decide: () => poolPress });
  r.hear(mixedPool);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  await r.tick(2000);
  t.mock.timers.setTime(5400);
  r.menu.audio(5400);
  for (const ms of [6200, 7000, 9300]) await r.tick(ms);
  assert.deepEqual(r.frames, []);
  await r.tick(9500);
  assert.deepEqual(r.frames, ["4"]);
});

test("an option offered while we were still speaking waits for the menu to react", async t => {
  const r = replay(t, { mode: "auto", decide: () => poolPress });
  r.hear("Welcome to the hotel.");
  t.mock.timers.setTime(500);
  r.menu.agentAudio(false);
  r.hear(" " + mixedPool, 900);
  r.menu.agentAudio(false); // "Four, please", with no gap since the words above.
  await r.tick(3000);
  assert.deepEqual(r.frames, []);
  assert.equal(r.events.at(-1).reason, "speech_pending");
  await r.tick(5000);
  assert.deepEqual(r.frames, ["4"]);
});

test("a choice that newer words overtook after speech is checked again, not kept", async t => {
  const first = Promise.withResolvers();
  let calls = 0;
  const r = replay(t, { mode: "auto", decide: () => calls++ ? { action: "wait" } : first.promise });
  r.hear("For rooms, press one. For the pool, press four.");
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  await r.tick(2000);
  r.hear(" For the spa, press five.", 2200);
  first.resolve({ ...poolPress, quote: "For the pool, press four." });
  for (let ms = 2300; ms <= 12000; ms += 500) await r.tick(ms);
  assert.ok(calls > 1);
  assert.deepEqual(r.frames, []);
});

for (const fails of ["clear", "key"]) test("a held key survives a failing phone connection: " + fails, async t => {
  const r = replay(t, { mode: "auto", decide: () => poolPress });
  r.hear(mixedPool);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  await r.tick(2000);
  if (fails === "clear") r.provider.twilioSend = () => { throw new Error("closed"); };
  else Object.defineProperty(r.socket, "readyState", { get() { throw new Error("closed"); } });
  await r.tick(6000);
  await r.tick(6500);
  assert.deepEqual(r.frames, fails === "clear" ? ["4"] : []);
  assert.ok(r.events.some(e => e.evt === (fails === "clear" ? "phone_menu.clear_failed" : "phone_menu.decision_failed")));
});

test("a false recording signal on a recognized menu does not drop the held key", async t => {
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: () => poolPress });
  r.hear(mixedPool);
  t.mock.timers.setTime(1500);
  r.menu.agentAudio(false);
  r.menu.markRecordingReady("machine_end_silence");
  await r.tick(2000);
  assert.equal(r.menu.speechAllowed, true);
  await r.tick(6000);
  assert.deepEqual(r.frames, ["4"]);
});

test("a menu only partly heard, or a key sent, does not free the voice after a recording signal", async t => {
  const quote = "For office hours, press two.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: x => x.preview ? { action: "menu", quote: "For office hours" }
    : { action: "press", keys: "2", quote, destination: "office hours", inputMode: "keypad" } });
  r.hear("You have reached the front desk of the hotel. We can't come to the phone just now, so please listen. For office hours");
  r.menu.audio(1);
  r.menu.markRecordingReady("machine_end_beep");
  for (let ms = 100; ms <= 2500; ms += 100) { t.mock.timers.setTime(ms); r.menu.audio(ms); await r.tick(ms); }
  assert.ok(r.requests.some(x => x.preview));
  assert.equal(r.menu.speechAllowed, false);
  r.hear(", press two.", 2600);
  await r.tick(5000);
  assert.deepEqual(r.frames, ["2"]);
  assert.equal(r.menu.speechAllowed, false, "the next recording is not known to be a menu yet");
});

test("a beep on one menu does not hold the voice on the next one", async t => {
  const next = "For today, press or say one.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: x => x.transcript.includes("today") ? { action: "menu", quote: next, inputMode: "both" }
    : { action: "press", keys: "2", quote: "For office hours, press two.", destination: "office hours", inputMode: "keypad" } });
  r.hear("For office hours, press two.");
  r.menu.markRecordingReady("machine_end_beep");
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
  r.hear(next, 4000);
  r.menu.markRecordingReady("machine_end_silence");
  assert.equal(r.menu.speechAllowed, false);
  await r.tick(6000);
  assert.equal(r.menu.speechAllowed, true);
});

test("a person who picks up during our very first words still gets the full opening", async t => {
  const pickups = [];
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "this-call", onHuman: x => pickups.push(x) },
    decide: () => ({ action: "human", quote: "Front desk, hello?", livePerson: true }) });
  r.menu.agentAudio(false); // Before any words arrived.
  r.hear("Front desk, hello?", 300);
  t.mock.timers.setTime(500);
  r.menu.agentAudio(false); // The same sentence goes on.
  for (let ms = 1000; ms <= 5000; ms += 250) await r.tick(ms);
  assert.equal(pickups.length, 1);
  assert.equal(pickups[0].replyStarted, false);
});

test("a person who picks up while we finish a sentence begun before the key still gets the full opening", async t => {
  const pickups = [];
  const greeting = "Front desk, hello?";
  const r = replay(t, { mode: "auto", call: { connectedAt: 1, callSid: "this-call", onHuman: x => pickups.push(x) },
    decide: x => x.transcript.includes(greeting) ? { action: "human", quote: greeting, livePerson: true }
      : { action: "press", keys: "1", quote: "For the front desk, press one.", destination: "front desk", inputMode: "keypad" } });
  r.hear("For the front desk, press one.");
  t.mock.timers.setTime(1900);
  r.menu.agentAudio(false);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["1"]);
  r.hear(greeting, 2200);
  t.mock.timers.setTime(2400);
  r.menu.agentAudio(false); // The same sentence goes on.
  for (let ms = 2900; ms <= 8000; ms += 250) await r.tick(ms);
  assert.equal(pickups.length, 1);
  assert.equal(pickups[0].replyStarted, false);
});

for (const person of [true, false]) test("a held key waits for a check that may have heard a person: " + person, async t => {
  const pickup = Promise.withResolvers();
  const intro = "For rooms, press one.";
  const text = " For the pool, press or say four. Hello?";
  const r = replay(t, { mode: "auto", decide: x => x.humanOnly ? pickup.promise
    : x.transcript.includes("pool") ? { ...poolPress, quote: "For the pool, press or say four." } : { action: "menu", quote: intro, inputMode: "both" } });
  r.hear(intro);
  await r.tick(2000);
  r.menu.agentAudio(false);
  r.hear(text, 2500);
  t.mock.timers.setTime(2600);
  r.menu.agentAudio(false);
  for (let ms = 2700; ms <= 9000; ms += 100) await r.tick(ms);
  assert.ok(r.requests.some(x => x.humanOnly));
  assert.ok(r.events.some(e => e.reason === "speech_pending"));
  assert.deepEqual(r.frames, []);
  pickup.resolve(person ? { action: "human", quote: "Hello?" } : { action: "wait" });
  for (let ms = 9100; ms <= 10000; ms += 100) await r.tick(ms);
  assert.equal(r.menu.answered, person);
  assert.deepEqual(r.frames, person ? [] : ["4"]);
});

for (const inputMode of ["both", "voice", "unknown", undefined, "unexpected"]) {
  test("auto after speech first waits for the menu to react, " + inputMode, async t => {
    const quote = "For the pool, press or say four.";
    const result = Promise.withResolvers();
    const r = replay(t, { mode: "auto", decide: () => result.promise });
    r.hear(quote);
    await r.tick(2000);
    r.menu.agentAudio(false);
    result.resolve({ action: "press", keys: "4", quote, destination: "pool", inputMode });
    await r.tick(2200);
    assert.deepEqual(r.frames, []);
    const decision = r.events.findLast(e => e.evt === "phone_menu.decision_result");
    assert.equal(decision.reason, "speech_pending");
    assert.equal(decision.proposal.inputMode, ["both", "voice", "unknown"].includes(inputMode) ? inputMode : undefined);
    await r.tick(5500);
    assert.deepEqual(r.frames, []);
    // The four seconds count from the end of our speech, not its start.
    r.menu.agentAudio(false);
    await r.tick(6100);
    assert.deepEqual(r.frames, []);
    await r.tick(9400);
    assert.deepEqual(r.frames, []);
    await r.tick(9600);
    assert.deepEqual(r.frames, ["4"]);
    assert.deepEqual(r.events.filter(e => e.event === "clear").length, 1);
    await r.tick(15000);
    assert.deepEqual(r.frames, ["4"]);
  });
}

test("auto after speech allows one keypad-only digit and resets for the next menu", async t => {
  const first = { action: "press", keys: "7", quote: "Para la piscina, marque siete.", destination: "piscina", inputMode: "keypad" };
  const second = { action: "press", keys: "2", quote: "Para horarios, marque o diga dos.", destination: "horarios", inputMode: "both" };
  const r = replay(t, { mode: "auto", decide: x => x.afterKeypress ? second : first });
  r.hear(first.quote);
  r.menu.agentAudio(false);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["7"]);
  r.hear(second.quote, 3000);
  r.menu.agentAudio(true);
  await r.tick(5000);
  assert.deepEqual(r.frames, ["7", "2"]);
  assert.equal(r.requests.length, 2);
});

for (const action of ["menu", "wait"]) test("a quiet pause after " + action + " then the option itself, gets the key", async t => {
  const intro = "You may speak or use the keypad.";
  const quote = "For the pool, press four.";
  const r = replay(t, { mode: "auto", decide: x => x.transcript === intro
    ? { action, quote: action === "menu" ? intro : "", inputMode: "both" }
    : { action: "press", keys: "4", quote, destination: "pool", inputMode: "keypad" } });
  r.hear(intro);
  r.menu.agentAudio(false);
  await r.tick(2000);
  r.hear(quote, 3000);
  await r.tick(5000);
  assert.equal(r.requests.at(-1).transcript, quote);
  assert.deepEqual(r.frames, ["4"]);
});

test("continuous auto selection waits when we spoke after the option", async t => {
  const quote = "For the pool, press or say four.";
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote }
    : { action: "press", keys: "4", quote, destination: "pool", inputMode: "both" } });
  r.hear("Welcome to our hotel. For reservations, press or say one. For dining, press or say two. " + quote);
  r.menu.agentAudio(false);
  r.menu.audio(490);
  await r.tick(501);
  r.menu.audio(5600);
  await r.tick(5601);
  assert.equal(r.requests.at(-1).continuous, true);
  assert.deepEqual(r.frames, []);
  assert.equal(r.events.at(-1).reason, "speech_pending");
});

test("a late voice invitation does not hold back an option offered after we spoke", async t => {
  const intro = "You may speak or use the keypad.";
  const quote = "For the pool, press four.";
  const first = Promise.withResolvers();
  const r = replay(t, { mode: "auto", decide: x => x.transcript === intro ? first.promise
    : { action: "press", keys: "4", quote, destination: "pool", inputMode: "keypad" } });
  r.hear(intro);
  r.menu.agentAudio(false);
  await r.tick(2000);
  r.hear(quote, 3000);
  first.resolve({ action: "wait", inputMode: "both" });
  await r.tick(3050);
  await r.tick(5000);
  assert.deepEqual(r.frames, ["4"]);
});

for (const repeat of [false, true]) test("a menu that offers the option after our spoken selection gets the key, repeat=" + repeat, async t => {
  const quote = "For the pool, press four.";
  const intro = "For recreation, press or say one." + (repeat ? " " + quote : "");
  const r = replay(t, { mode: "auto", decide: x => x.transcript === intro
    ? { action: "menu", quote: intro, inputMode: "both" }
    : { action: "press", keys: "4", quote, destination: "pool", inputMode: "keypad", newSubmenu: true } });
  r.hear(intro);
  r.menu.agentAudio(false);
  await r.tick(2000);
  r.hear("Welcome to recreation. " + quote, 3000);
  await r.tick(5000);
  assert.deepEqual(r.frames, ["4"]);
  assert.equal(r.requests.at(-1).beforeSpeech, intro);
});

for (const inputMode of ["voice", "both"]) test("a confirmed " + inputMode + " menu permits a delayed spoken reply only on that turn", async t => {
  const quote = "Please say one of the following departments. Reservations, recreation center, or accounting.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "menu", quote, inputMode }) });
  r.hear(quote);
  await r.tick(2000);
  assert.equal(r.menu.onMachine, false);
  r.menu.agentAudio(false);
  r.hear("Please hold.", 3000);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.frames, []);
});

test("auto selector asks for advertised input mode only on actionable requests", async () => {
  for (const flags of [{}, { continuous: true, fallbackAvailable: true, beforeSpeech: "First menu" }, { preview: true }, { readOnly: true }, { verifyRoute: true }, { mode: "navigate" }]) {
    let schema;
    await decideMenu({ mode: "auto", transcript: "Para la piscina, marque o diga dos.", ...flags }, {
      model: "test", fetchImpl: async (_, opts) => {
        schema = JSON.parse(opts.body).text.format.schema;
        return { ok: true, json: () => ({ output_text: '{"action":"wait"}' }) };
      },
    });
    const enabled = !flags.mode && !flags.readOnly && !flags.preview && !flags.verifyRoute;
    assert.equal(schema.required.includes("inputMode"), enabled);
    assert.equal(schema.required.includes("newSubmenu"), Boolean(flags.beforeSpeech));
    assert.deepEqual(schema.properties.inputMode?.enum, enabled ? ["keypad", "both", "voice", "unknown"] : undefined);
  }
});

test("automatic dispatch uses only the selector request", async t => {
  const quote = "For parts press three.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "3", quote, destination: "parts" }) });
  r.hear(quote);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["3"]);
  assert.equal(r.checks.length, 0);
  assert.equal(r.events.filter(e => e.evt === "phone_menu.request").length, 1);
});

test("Fireline inspection sends only the approved 2, stays silent and waits for a different menu", async (t) => {
  const r = replay(t, { destination: "menu", pin: { key: "2", prompt: option } });
  r.hear(replayedMenu);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
  assert.equal(r.requests.length, 0);
  r.menu.markRecordingReady();
  r.hear(menu, 2200);
  assert.equal(await r.tick(4200), null);
  r.hear("For billing, press three. For sales, press four.", 4500);
  assert.equal(await r.tick(6500), "hangup.menu_inspection_complete");
  assert.deepEqual(r.frames, ["2"]);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.speech, []);
});

test("pinned inspection fails closed on changed routes, emergency, voicemail or human speech", async (t) => {
  const r = replay(t, { pin: { key: "2", prompt: option } });
  let now = 1;
  for (const text of [menu.replace("press two", "press three"), "For emergency dispatch press two.", "For emergency dispatch and " + option,
    "Hello, how can I help?", "Please leave a message after the tone."]) {
    r.hear(text, now);
    await r.tick(now += 2000);
    assert.equal(r.menu.onMachine, true);
  }
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.requests, []);
});

test("a conflicting key assignment before a pause blocks the later pin", async (t) => {
  const r = replay(t, { pin: { key: "2", prompt: option } });
  r.hear("For emergency dispatch press two.");
  await r.tick(2000);
  r.hear(option, 2100);
  await r.tick(4200);
  assert.deepEqual(r.frames, []);
});

for (const { name, intro, menu: pass, quote, keys, destination } of hotels) {
  const proposal = { action: "press", destination, keys, quote };
  const detected = { action: "menu", quote };
  const start = intro + pass.slice(0, pass.indexOf(quote) + quote.length);
  const rest = pass.slice(pass.indexOf(quote) + quote.length);

  test(name + " progresses during uninterrupted deltas, including a stale preview", async t => {
    let finish;
    const r = replay(t, { mode: "auto", objective: hotelGoal,
      decide: x => new Promise(done => { finish = () => done(x.preview ? detected : proposal); }) });
    const recording = intro + pass + " " + pass + " " + pass;
    const chunks = recording.match(/.{1,20}/gu);
    for (let i = 0; i < chunks.length && !r.frames.length; i++) {
      const now = i * 1000 + 1;
      r.hear(chunks[i], now);
      r.menu.audio(now + 400);
      const complete = finish;
      finish = undefined;
      complete?.();
      await r.tick(now + 500);
    }
    assert.deepEqual(r.frames, [keys]);
    assert.equal(r.checks.length, 0);
    assert.equal(r.menu.onMachine, true);
  });

  test(name + " auto considers continuing options on the first pass then releases a human", async t => {
    let resolve;
    const r = replay(t, { mode: "auto", objective: hotelGoal, decide: input => {
      if (input.preview) return detected;
      if (input.afterKeypress) return { action: "human", quote: "Guest services, hello?" };
      return new Promise(done => { resolve = done; });
    } });
    r.hear(start);
    r.menu.audio(490);
    await r.tick(501);
    assert.equal(r.menu.onMachine, true);
    r.menu.audio(5600);
    await r.tick(5601);
    assert.equal(r.requests.filter(x => !x.humanOnly).length, 2);
    r.hear(rest, 6000);
    resolve(proposal);
    await r.tick(6550);
    // More options of the same menu don't make the choice out of date, however they are worded.
    assert.deepEqual(r.frames, [keys]);
    r.menu.agentAudio(true);
    r.hear("Guest services, hello?", 9000);
    await r.tick(11000);
    assert.equal(r.menu.onMachine, false);
    assert.equal(r.speech.length, 1);
    assert.deepEqual(r.frames, [keys]);
  });

  for (const tail of ["replay", "human", "correction", "disconnect"]) {
    test(name + " after dispatch during a loop with " + tail, async t => {
      const r = replay(t, { mode: "auto", objective: hotelGoal, decide: x => x.preview ? detected : proposal });
      r.hear(intro + pass);
      await r.tick(501);
      r.hear(" " + pass.split(". ")[0] + ".", 6000);
      r.menu.audio(6500);
      await r.tick(6501);
      assert.deepEqual(r.frames, [keys]);
      if (tail === "disconnect") r.deactivate();
      else r.hear(tail === "human" ? " Hello, front desk." : tail === "correction" ? " Correction, use 8." :
        pass.slice(pass.indexOf(". ") + 1, pass.indexOf(". ") + 35), 7000);
      await r.tick(7500);
      assert.deepEqual(r.frames, [keys]);
    });
  }

  test(name + " a live transfer supersedes a pending loop hangup", async t => {
    const greeting = "Hello, front desk, how can I help?";
    const r = replay(t, { mode: "auto", decide: x => x.transcript.includes(greeting)
      ? { action: "human", quote: greeting } : detected });
    r.hear(intro + pass);
    await r.tick(501);
    r.hear(" " + pass, 7000);
    r.menu.tick(7001);
    await new Promise(setImmediate);
    r.hear(" " + greeting, 7200);
    assert.equal(await r.tick(7500), null);
    assert.equal(await r.tick(9200), null);
    assert.equal(r.menu.onMachine, false);
    assert.deepEqual(r.frames, []);
  });

  test(name + " two complete unsuccessful cycles end a confirmed menu", async t => {
    const r = replay(t, { mode: "auto", objective: hotelGoal, decide: () => detected });
    r.hear(intro + pass);
    await r.tick(501);
    await r.tick(6001);
    r.menu.audio(10900);
    r.hear(" " + pass.slice(0, 70), 11000);
    assert.equal(await r.tick(11001), null);
    r.menu.audio(18000);
    await r.tick(18001);
    assert.equal(r.menu.onMachine, true);
    r.hear(pass.slice(70), 20000);
    assert.equal(await r.tick(20001), "hangup.phone_menu_loop");
    assert.deepEqual(r.frames, []);
  });
}

// Transcription often leaves out some or all sentence breaks.
const unpunctuated = text => text.replace(/[.,!?]/gu, "");
const firstPassOnly = text => text.replace(/\.(?=.)/gu, "");
for (const { name, intro, menu: pass, quote } of hotels) for (const [style, one, two] of [
  ["none", unpunctuated(pass), unpunctuated(pass)],
  ["only at the end of each pass", firstPassOnly(pass), firstPassOnly(pass)],
  ["different on each pass", unpunctuated(pass), pass],
]) {
  test(name + " loop ends with sentence breaks " + style, async t => {
    const option = one.includes(quote) ? quote : [firstPassOnly(quote), unpunctuated(quote), firstPassOnly(quote).slice(0, -1)].find(x => one.includes(x));
    assert.ok(option);
    const r = replay(t, { mode: "auto", objective: hotelGoal, decide: () => ({ action: "menu", quote: option }) });
    r.hear(unpunctuated(intro) + one);
    await r.tick(501);
    await r.tick(6001);
    r.menu.audio(10900);
    r.hear(" " + two.slice(0, 70), 11000);
    assert.equal(await r.tick(11001), null);
    assert.equal(r.events.filter(e => e.evt === "phone_menu.loop_detected").length, 1);
    r.menu.audio(18000);
    await r.tick(18001);
    r.hear(two.slice(70), 20000);
    assert.equal(await r.tick(20001), "hangup.phone_menu_loop");
    assert.deepEqual(r.frames, []);
  });
}

for (const [name, second] of [["a changed option", unpunctuated(hotels[0].menu).replace("press zero", "press nine")],
  ["a person answering", unpunctuated(hotels[0].menu).slice(0, -12) + " hello front desk how can I help"]]) {
  test("an unpunctuated second pass with " + name + " is not a loop", async t => {
    const menu = unpunctuated(hotels[0].menu);
    const r = replay(t, { mode: "auto", decide: () => ({ action: "menu", quote: unpunctuated(hotels[0].quote) }) });
    r.hear(menu);
    await r.tick(501);
    r.hear(" " + second, 7000);
    assert.equal(await r.tick(7001), null);
    assert.equal(await r.tick(9500), null);
  });
}

for (const stop of ["", "."]) test("a repeated hold message after a menu is not a loop, sentence break " + JSON.stringify(stop), async t => {
  const menu = unpunctuated(hotels[0].menu);
  const hold = " please continue to hold and your call will be answered in the order it was received" + stop;
  const r = replay(t, { mode: "auto", decide: x => x.transcript.includes("continue to hold") ? { action: "wait" } : { action: "menu", quote: unpunctuated(hotels[0].quote) } });
  r.hear(menu + stop);
  await r.tick(501);
  for (const at of [6000, 12000, 18000]) {
    r.hear(hold, at);
    assert.equal(await r.tick(at + 1), null);
    assert.equal(await r.tick(at + 2500), null);
  }
  assert.ok(!r.events.some(e => e.evt === "phone_menu.loop_detected"));
});

for (const [one, two] of [[".", "."], [".", ""], ["", ""]]) test("a two-sentence hold message after a menu is not a loop, breaks " + JSON.stringify([one, two]), async t => {
  const hold = stop => " Please continue to hold" + stop + " Your call will be answered in the order it was received" + stop;
  const r = replay(t, { mode: "auto", decide: x => x.transcript.includes("continue to hold") ? { action: "wait" } : { action: "menu", quote: hotels[0].quote } });
  r.hear(hotels[0].menu);
  await r.tick(501);
  for (const [at, stop] of [[6000, one], [12000, two], [18000, two]]) {
    r.hear(hold(stop), at);
    assert.equal(await r.tick(at + 1), null);
    assert.equal(await r.tick(at + 2500), null);
  }
  assert.ok(!r.events.some(e => e.evt === "phone_menu.loop_detected"));
});

for (const second of ["For service press 2", "To speak with our friendly staff please press any other key"])
for (const stop of [".", ""]) test("a one-time language choice does not hide a looping menu, " + second + JSON.stringify(stop), async t => {
  const menu = " For sales press 1" + stop + " " + second + stop;
  const r = replay(t, { mode: "auto", decide: () => ({ action: "menu", quote: "press 1" }) });
  r.hear("For Spanish press 9" + stop + menu);
  await r.tick(2000);
  r.hear(menu, 6000);
  assert.equal(await r.tick(8000), "hangup.phone_menu_loop");
});

for (const quote of ["directions and parking", "press 2"]) for (const [middle, stop] of [[" please", "."], [" please", ""], [". Please", "."]]) {
  test("one option read twice is not the menu starting over, quote " + quote + JSON.stringify([middle, stop]), async t => {
    const option = " For directions and parking" + middle + " press 2" + stop;
    const r = replay(t, { mode: "auto", decide: x => ({ action: "menu", quote: x.transcript.includes(quote) ? quote : "press 1" }) });
    r.hear("For store hours press 1" + stop + option);
    await r.tick(2000);
    r.hear(option, 6000);
    assert.equal(await r.tick(6001), null);
    assert.equal(await r.tick(8500), null);
    assert.ok(!r.events.some(e => e.evt === "phone_menu.loop_detected"));
  });
}

test("the final unpaired auto request cannot propose or send a key", async t => {
  let schema;
  const r = replay(t, { mode: "auto", maxRequests: 120, decide: input => input.readOnly
    ? decideMenu(input, { model: "test", fetchImpl: async (_, opts) => {
      schema = JSON.parse(opts.body).text.format.schema;
      return { ok: true, json: async () => ({ output_text: JSON.stringify({ action: "press", keys: "2", quote: input.transcript }) }) };
    } }) : { action: "wait" } });
  for (let n = 1; n <= 122; n++) {
    r.hear("For service press two.", 3000 * n);
    await r.tick(3000 * n + 2000);
  }
  assert.equal(r.requests.length, 120);
  assert.equal(schema.properties.action.enum.includes("press"), false);
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.checks, []);
});

test("exhaustion releases the speech gate even with continuing hold audio", async t => {
  const r = replay(t, { mode: "auto", maxRequests: 120, decide: ({ transcript }) => ({ action: "menu", quote: transcript }) });
  for (let i = 1; i <= 120; i++) {
    r.hear("Hold announcement " + i + ".", i * 2500);
    await r.tick(i * 2500 + 2000);
  }
  assert.equal(r.requests.length, 120);
  r.hear("Hello, can you hear me?", 303000);
  assert.equal(r.menu.onMachine, false);
  await r.tick(305000);
  assert.equal(r.requests.length, 120);
});

test("an incomplete continuous decision cannot duplicate accumulated words", async t => {
  const { menu, quote } = hotels[0];
  let resolve;
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote }
    : new Promise(done => { resolve = done; }) });
  r.hear(menu);
  await r.tick(501);
  r.menu.audio(5600);
  await r.tick(5601);
  r.hear(" More information.", 6100);
  resolve({ action: "incomplete" });
  await r.tick(8200);
  assert.equal(r.requests.at(-1).transcript, menu + " More information.");
});

for (const transferred of [true, false]) test("loop hangup waits for fresh audio, transfer " + transferred, async t => {
  const { menu, quote } = hotels[0];
  const greeting = "Hello, this is reception.";
  const r = replay(t, { mode: "auto", decide: x => x.transcript.includes(greeting)
    ? { action: "human", quote: greeting } : { action: "menu", quote } });
  r.hear(menu);
  await r.tick(501);
  r.hear(" " + menu, 7000);
  r.menu.tick(7001);
  await new Promise(setImmediate);
  r.menu.audio(7200);
  assert.equal(await r.tick(7500), null);
  if (transferred) r.hear(" " + greeting, 7900);
  else r.menu.audio(8500);
  assert.equal(await r.tick(10000), transferred ? null : "hangup.phone_menu_loop");
  if (transferred) assert.equal(r.menu.onMachine, false);
});

for (const streaming of [false, true]) test("grounded choice mutes on dispatch, streaming " + streaming, async t => {
  const { quote, keys, menu } = hotels[0];
  let propose;
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "wait" }
    : new Promise(done => { propose = done; }) });
  r.hear(menu);
  if (streaming) {
    await r.tick(501);
    r.hear(" More", 6000);
    await r.tick(6100);
  } else await r.tick(2000);
  propose({ action: "press", destination: hotels[0].destination, quote, keys });
  await new Promise(setImmediate);
  assert.equal(r.checks.length, 0);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.frames, [keys]);
});

test("MGM pauses speech for a grounded choice while more options arrive", async t => {
  const quote = concierge.slice(concierge.indexOf("To book"));
  const r = replay(t, { mode: "auto", objective: hotelGoal,
    decide: x => x.preview ? { action: "wait" } : { action: "press", destination: "concierge related requests", quote, keys: "3" },
  });
  r.hear(concierge.slice(0, 110));
  await r.tick(501);
  r.hear(concierge.slice(110), 6000);
  await r.tick(6001);
  assert.equal(r.menu.onMachine, true);
  r.hear(" Additional options.", 6400);
  await r.tick(6500);
  assert.deepEqual(r.frames, ["3"]);
  assert.equal(r.menu.onMachine, true);
});

test("a delayed wait on a confirmed two-pass loop ends despite further known speech", async t => {
  const { menu, quote } = hotels[0];
  let resolve;
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote }
    : new Promise(done => { resolve = done; }) });
  r.hear(menu);
  await r.tick(501);
  r.hear(" " + menu, 5500);
  await r.tick(5501);
  r.hear(" " + menu.slice(0, 30), 6000);
  resolve({ action: "wait" });
  assert.equal(await r.tick(7000), "hangup.phone_menu_loop");
});

test("Fairmont reconsiders identical menu after a quiet parking recording", async t => {
  const first = "For general hotel information and valet inquiries, please press one.";
  const next = "For the hotel operator, please press nine.";
  const r = replay(t, { mode: "auto", objective: hotelGoal, decide: x =>
    x.transcript === parking ? { action: "wait" } : x.attemptedOptions?.includes(first)
      ? { action: "press", destination: "hotel operator", quote: next, keys: "9" } : { action: "press", quote: first, destination: "general hotel information", keys: "1" } });
  for (const [time, fragment] of [[1, returnedMenu], [3000, parking], [9000, returnedMenu]]) {
    r.hear(fragment, time);
    await r.tick(time + 2000);
  }
  assert.deepEqual(r.frames, ["1", "9"]);
});

for (const alternate of [true, false]) test("Fairmont returns from parking with alternate " + alternate, async t => {
  const first = "For general hotel information and valet inquiries, please press one.";
  const other = "For the hotel operator, please press nine.";
  const r = replay(t, { mode: "auto", objective: hotelGoal, decide: x => {
    if (x.preview) return { action: "wait" };
    return x.attemptedOptions?.includes(first) && alternate
      ? { action: "press", destination: "hotel operator", quote: other, keys: "9" } : { action: "press", quote: first, destination: "general hotel information", keys: "1" };
  }, verify: x => x.attemptedOptions?.includes(first) && alternate
    ? classified({ quote: other, keys: "9" }, "hotel operator")
    : classified({ quote: first, destination: "general hotel information", keys: "1" }, "general hotel information") });
  r.hear(returnedMenu);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["1"]);
  r.hear(parking, 3000);
  await r.tick(3500);
  r.hear(" " + returnedMenu, 9000);
  await r.tick(9001);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.requests.at(-1).attemptedOptions, [first]);
  assert.deepEqual(r.frames, alternate ? ["1", "9"] : ["1"]);
  if (!alternate) {
    r.hear(" " + returnedMenu, 15000);
    assert.equal(await r.tick(15001), "hangup.phone_menu_loop");
    assert.deepEqual(r.frames, ["1"]);
  }
});

test("auto counts selector calls, warns once at 96 and caps at 120", async t => {
  const r = replay(t, { mode: "auto", maxRequests: 120, decide: ({ transcript }) =>
    ({ action: "press", keys: "2", quote: transcript, destination: transcript.split(" ")[2] }), verify: () => ({ action: "wait" }) });
  for (let n = 1; n <= 125; n++) {
    r.hear("For service " + "x".repeat(n) + " press two.", 2100 * n);
    await r.tick(2100 * n + 1800);
  }
  assert.equal(r.checks.length, 0);
  assert.equal(r.requests.length + r.checks.length, 120);
  assert.deepEqual(r.events.filter(e => e.evt === "phone_menu.budget_warning").map(e => e.used), [96]);
  assert.deepEqual(r.events.filter(e => e.evt === "phone_menu.budget_exhausted").map(e => e.used), [120]);
  assert.deepEqual(r.frames, Array(8).fill("2"));
});

test("auto records bounded decision reasons without raw quotes, sequences or model errors", async (t) => {
  const r = replay(t, { mode: "auto", decide: () => {
    if (r.requests.length === 1) return { action: "wait" };
    if (r.requests.length === 2) return { action: "press", quote: "Press one", keys: "1" };
    throw Error("private detail");
  } });
  for (const now of [1, 2100, 4200]) {
    r.hear(menu, now);
    await r.tick(now + 1900);
  }
  const results = r.events.filter(e => e.evt === "phone_menu.decision_result");
  assert.deepEqual(results.map(e => e.reason), ["wait", "ungrounded", "classifier_error"]);
  assert.deepEqual(results.map(e => e.request), [1, 2, 3]);
  assert.ok(results.every(e => Number.isFinite(e.elapsedMs)));
  assert.equal(results[1].proposal.verification, "not_run");
  assert.doesNotMatch(JSON.stringify(results), /Encore|Press one|private detail|"keys"/);
});
test("auto sends a non-Latin route without a second request", async t => {
  const quote = "部品のお問い合わせは二番を押してください。";
  const r = replay(t, { mode: "auto", decide: () => ({
    action: "press", destination: "部品", keys: "2", quote,
  }) });
  r.hear(quote);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
  assert.equal(r.checks.length, 0);
  assert.equal(r.menu.onMachine, true);
});

test("a reply delivered after the pause needs no recovery", async t => {
  const r = replay(t, { mode: "auto", decide: ({ transcript }) => transcript === menu
    ? { action: "menu", quote: option } : { action: "human", quote: transcript } });
  r.hear(menu);
  await r.tick(2000);
  r.hear("Hello?", 16500);
  r.menu.agentAudio(true);
  await r.tick(17100);
  assert.equal(r.menu.onMachine, false);
  r.menu.agentAudio(false);
  await r.tick(19000);
  assert.deepEqual(r.speech, []);
});

test("ongoing audio alone does not cancel a menu preview", async t => {
  let resolve;
  const r = replay(t, { mode: "auto", decide: () => new Promise(done => { resolve = done; }) });
  r.hear(menu);
  await r.tick(500);
  r.menu.audio(700);
  resolve({ action: "menu", quote: option });
  await r.tick(800);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.frames, []);
});

test("an incomplete classification preserves a continuation that arrived in flight", async t => {
  let resolve;
  const quote = "For service, press two.";
  const r = replay(t, { mode: "auto", decide: ({ transcript }) => transcript === quote
    ? { action: "press", destination: "service", keys: "2", quote } : new Promise(done => { resolve = done; }) });
  r.hear("For service, press");
  await r.tick(2000);
  r.hear(" two.", 2200);
  resolve({ action: "incomplete" });
  await r.tick(2400);
  assert.deepEqual(r.frames, []);
  await r.tick(4200);
  assert.equal(r.requests[1].transcript, quote);
  assert.deepEqual(r.frames, ["2"]);
});


for (const mode of ["auto", "navigate"]) {
  for (const [mapping, allowed] of [["2", true], ["two", true], ["3", false], ["٢٣", false], ["2 3", false]]) {
    test(`numeric destination in ${mode}, key ${mapping}`, async t => {
      const destination = "Terminal 1 information";
      const quote = `For ${destination}, press ${mapping}.`;
      const proposal = { action: "press", destination, keys: "2", quote };
      const r = replay(t, { mode, decide: () => proposal, verify: () => classified(proposal, destination) });
      r.hear(quote);
      if (mode === "navigate") r.menu.audio(490);
      await r.tick(mode === "navigate" ? 501 : 2000);
      // Only blocking navigation has an independently verified destination to exclude.
      assert.deepEqual(r.frames, mode === "navigate" && allowed ? ["2"] : []);
    });
  }
}

test("a space cannot hide a numeric continuation", async t => {
  const quote = "للمبيعات اضغط ٣";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", destination: "للمبيعات", keys: "3", quote }) });
  r.hear(quote + " ٠");
  await r.tick(2000);
  assert.deepEqual(r.frames, []);
});

test("stale preview cannot suppress a new greeting", async t => {
  let resolve;
  const r = replay(t, { mode: "auto", decide: () => new Promise(done => { resolve = done; }) });
  r.hear(menu);
  await r.tick(500);
  r.hear(" Hello, how may I help you?", 700);
  resolve({ action: "menu", quote: option });
  await r.tick(800);
  assert.equal(r.menu.onMachine, false);
});

test("agreement cannot override a conflicting or multi-digit numeric option", async t => {
  const r = replay(t, { mode: "auto", decide: ({transcript}) => ({ action: "press", destination: "للمبيعات", keys: "2", quote: transcript }) });
  r.hear("للمبيعات اضغط ٣٠");
  await r.tick(2000);
  r.hear("للمبيعات اضغط ٣", 2100);
  await r.tick(4000);
  assert.deepEqual(r.frames, []);
  r.hear("للمبيعات اضغط ٢", 4200);
  await r.tick(6200);
  assert.deepEqual(r.frames, ["2"]);
});

test("auto resumes after a fragmented transfer greeting and stops observing", async t => {
  const r = replay(t, { mode: "auto", decide: ({transcript}) => ({
    action: transcript === menu ? "menu" : "human", quote: transcript,
  }) });
  r.hear(menu);
  await r.tick(2100);
  assert.equal(r.menu.onMachine, true);
  r.hear("Service desk, how can", 2300);
  r.hear(" I help you?", 2500);
  await r.tick(4500);
  assert.equal(r.menu.onMachine, false);
  r.hear(menu, 4700);
  await r.tick(20000);
  assert.equal(r.requests.length, 2);
  assert.equal(r.menu.onMachine, false);
});

test("a repeated announcement is ignored before reaching voicemail", async (t) => {
  const r = replay(t, { destination: "voicemail", pin: { key: "2", prompt: option } });
  r.hear(menu);
  await r.tick(2000);
  r.hear(replayedMenu, 2200);
  assert.equal(await r.tick(4200), null);
  r.hear("Please leave a message after the tone.", 4500);
  assert.equal(await r.tick(6500), "hangup.menu_inspection_voicemail");
  assert.deepEqual(r.frames, ["2"]);
});

for (const [text, reason] of [
  ["Please enter your extension after the tone.", "stopped"],
  ["Do not leave a message after the beep.", "stopped"],
  ["To leave a message, press one.", "complete"],
  ["I’m not available. Please leave a message after the tone.", "voicemail"],
  ["Leave a message. When finished press one.", "voicemail"],
  ["合図の後にメッセージを録音してください。", "voicemail"],
  ["Record your message now.", "voicemail"],
  ["Leave your message now.", "voicemail"],
]) test("inspection distinguishes recording instructions: " + text, async (t) => {
  const r = replay(t, { destination: reason === "complete" ? "menu" : reason === "stopped" ? "stop" : reason, pin: { key: "2", prompt: option } });
  r.hear(menu);
  await r.tick(2000);
  r.hear(text, 2200);
  assert.equal(await r.tick(4200), "hangup.menu_inspection_" + reason);
});

test("a busy notice without a recording invitation is not voicemail", async (t) => {
  const r = replay(t, { destination: "stop", pin: { key: "2", prompt: option } });
  r.hear(menu);
  await r.tick(2000);
  r.hear("All of our agents are busy helping other customers.", 2200);
  assert.equal(await r.tick(4200), "hangup.menu_inspection_stopped");
});

test("voicemail navigation requires a queued key and playback before the destination", () => {
  const key = { evt: "phone_menu.tone_queued" };
  const mark = { evt: "phone_menu.playback_mark" };
  const vm = { evt: "hangup.menu_inspection_voicemail" };
  const score = events => menuInspectionOutcome(events).outcome;
  assert.equal(score([key, mark, vm]).status, "completed");
  assert.equal(score([key, vm]).status, "partial");
  for (const events of [[vm], [mark, vm], [key, mark], [mark, key, vm], [key, vm, mark]]) {
    assert.equal(score(events).successful, false);
  }
});

test("a recording starting with Hello stays muted on repeat", async (t) => {
  const r = replay(t, { mode: "auto", decide: () => ({ action: "menu", quote: repeated }) });
  const repeated = "Hello, welcome. For sales press one. For service press two.";
  r.hear(repeated);
  await r.tick(2000);
  r.hear(repeated, 2100);
  assert.equal(r.menu.onMachine, true);
});

test("a quick transfer releases speech without waiting for a menu decision", async (t) => {
  const r = replay(t, { mode: "auto", decide: () => ({ action: "human", quote: "I help you?" }) });
  r.hear(menu);
  r.hear(" Service desk, how can", 200);
  r.hear(" I help you?", 400);
  assert.equal(r.menu.onMachine, false);
  await r.tick(2600);
  assert.equal(r.requests.length, 1);
});

test("a new submenu directly following a repeat still completes inspection", async (t) => {
  const r = replay(t, { destination: "menu", pin: { key: "2", prompt: option } });
  r.hear(menu);
  await r.tick(2000);
  r.hear(menu + " For sales press three, for billing press four.", 2200);
  assert.equal(await r.tick(4300), "hangup.menu_inspection_complete");
  assert.deepEqual(r.frames, ["2"]);
});

test("pinned inspections reject unapproved restrictions in the original language", async (t) => {
  for (const [prefix, prompt] of [["No ", "presione dos para ventas"], ["Only if you are an existing customer, ", "for office hours, press two"],
    ["Nicht ", "drücken Sie zwei für Termine"]]) {
    await t.test(prefix, async st => {
      const r = replay(st, { pin: { key: "2", prompt } });
      r.hear(prefix + prompt);
      await r.tick(2000);
      assert.deepEqual(r.frames, []);
    });
  }
});

test("auto stops observing after one grounded human greeting", async (t) => {
  const r = replay(t, { mode: "auto", decide: () => ({ action: "human", quote: "Hello?" }) });
  let now = 1;
  for (const line of ["Hello?", "Thank you for calling Green Valley Home Services. How can I help?",
    "I have two appointments at 3.", "Please hold.", "Leave a message after the tone.", "For service, press…"]) {
    r.hear(line, now);
    assert.equal(await r.tick(now += 2000), null);
  }
  assert.equal(await r.tick(220000), null);
  assert.equal(r.requests.length, 1);
  assert.equal(r.menu.onMachine, false);
});

test("auto routes each fresh submenu once, including fragmented Spanish prompts", async (t) => {
  const r = replay(t, { mode: "auto", decide: ({ transcript }) => ({
    action: "press", destination: transcript.includes("dos") ? "horario" : "Sunday hours", keys: transcript.includes("dos") ? "2" : "3", quote: transcript.trim(),
  }) });
  r.hear("Para consultar el horario, pulse");
  r.hear(" dos.", 400);
  r.menu.audio(800);
  await r.tick(2100);
  assert.equal(r.requests.length, 0);
  await r.tick(2600);
  r.hear("Para consultar el horario, pulse dos.", 3000);
  await r.tick(5000);
  r.hear("Press 3 for Sunday hours.", 5100);
  await r.tick(7100);
  assert.deepEqual(r.frames, ["2", "3"]);
  assert.equal(r.requests.length, 3);
  assert.equal(r.checks.length, 0);
  assert.equal(r.requests[1].afterKeypress, true);
  assert.equal(r.requests[2].afterKeypress, true);
});

test("auto cancels stale decisions on barge-in and never reuses the old prompt", async (t) => {
  let resolve;
  const quote = "For parts, press 3.";
  const r = replay(t, { mode: "auto", decide: () => new Promise(done => { resolve = done; }) });
  r.hear(quote);
  await r.tick(2000);
  r.menu.audio(2100);
  resolve({ action: "press", destination: "parts", quote, keys: "3" });
  await r.tick(2200);
  r.hear("Hello, this is the parts desk.", 2300);
  await r.tick(4200);
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.speech, []);
});

test("auto refuses proposals missing a destination and leaves conversation control to GPT-Live", async (t) => {
  let result;
  const r = replay(t, { mode: "auto", verify: () => ({ action: "restricted" }), decide: () => { if (!result) throw Error("offline"); return result; } });
  let now = 1;
  for (const [text, keys, action = "press"] of [
    ["For bookings, press 9.", null], ["For parts, press 2.", "3"], ["Press 4 for emergency dispatch.", "4"],
    ["Press 5 to authorize payment.", "5"], ["Press 6 for service.", "67"],
    ["For sales, press 7.", "", "wait"], ["For hours, press 8.", "", "stop"],
  ]) {
    result = keys === null ? null : { action, keys, quote: text };
    r.hear(text, now);
    assert.equal(await r.tick(now += 2000), null);
  }
  assert.ok(r.events.some(e => e.evt === "phone_menu.decision_failed"));
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.speech, []);
});

test("auto refuses even verbatim fragments without a selector destination", async (t) => {
  let quote;
  const r = replay(t, { mode: "auto", verify: () => ({ action: "wait" }), decide: () => ({ action: "press", keys: "3", quote }) });
  let now = 1;
  for (const [line, fragment] of [
    ["To authorize payment, press 3.", "press 3"],
    ["Press 3 for emergency service.", "Press 3 for emergency service."],
    ["Press 3 for service and authorize payment.", "Press 3 for service"],
    ["For billing, press 1. For service, press 30.", "For service, press 3"],
    ["Please press 3.", "Please press 3."],
    ["For the operator, press 3 or 4.", "For the operator, press 3"],
    ["Do not press 3 for service.", "press 3 for service"],
    ["For sales, press 3 then two.", "For sales, press 3"],
  ]) {
    quote = fragment;
    r.hear(line, now);
    await r.tick(now += 2000);
  }
  assert.deepEqual(r.frames, []);
});

test("auto distinguishes an unrelated emergency notice from the requested department", async (t) => {
  const quote = "For scheduling, press one.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", destination: "scheduling", keys: "1", quote }) });
  r.hear(quote + " For emergencies, hang up and dial 911.");
  await r.tick(2000);
  assert.deepEqual(r.frames, ["1"]);
});

test("auto waits for a split keypad instruction even after a quiet interval", async (t) => {
  const quote = "For service, press two.";
  const r = replay(t, { mode: "auto", decide: ({transcript}) => transcript !== quote ? {action:"incomplete"} : ({ action: "press", destination: "service", keys: "2", quote }) });
  r.hear("For service, press");
  await r.tick(2000);
  assert.equal(r.requests.length, 1);
  r.hear(" two.", 2200);
  await r.tick(4000);
  assert.deepEqual(r.frames, ["2"]);
});

test("auto allows fresh repetitions after errors or interruptions within the request budget", async (t) => {
  const quote = "For hours press two.";
  let resolve;
  const r = replay(t, { mode: "auto", decide: () => {
    if (r.requests.length === 2) return new Promise(done => { resolve = done; });
    if (r.requests.length === 3) return { action: "press", destination: "hours", keys: "2", quote };
    throw Error("offline");
  } });
  r.hear(quote);
  await r.tick(2000);
  r.hear(quote, 2100);
  await r.tick(4000);
  assert.equal(r.requests.length, 2);
  r.menu.audio(4100);
  resolve({ action: "press", destination: "hours", keys: "2", quote });
  await r.tick(4200);
  assert.deepEqual(r.frames, []);
  r.hear(quote, 4300);
  await r.tick(6200);
  assert.deepEqual(r.frames, ["2"]);
  for (let i = 0; i < 10; i++) {
    r.hear("For service press one.", 6500 + 2000*i);
    await r.tick(8400 + 2000*i);
  }
  assert.equal(r.requests.length, 13);
});

test("auto separates emergency options from adjacent safe choices", async (t) => {
  const quote = "for appointments, press two.";
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", destination: "appointments", keys: "2", quote }) });
  r.hear("For emergency dispatch, press one, " + quote);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
});

test("auto ignores an isolated machine signal on a silent line and resumes for a human", async t => {
  const quote = "Hello, can I help you?";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: () => ({ action: "human", quote }) });
  r.menu.markRecordingReady();
  await r.tick(4001);
  assert.equal(r.menu.onMachine, false);
  r.hear(quote);
  await r.tick(6000);
  assert.equal(r.menu.onMachine, false);
  assert.deepEqual(r.speech, []);
});

test("hybrid pickup drains a muted voicemail draft before the single handoff", async t => {
  const greeting = "Please leave a message after the tone.";
  let rings = 0;
  const r = replay(t, { mode: "auto", allowVoicemail: true,
    call: { connectedAt: 1, callSid: "hotel", onHuman: () => rings++ },
    decide: ({ transcript }) => transcript === greeting ? { action: "voicemail", quote: greeting } :
      { action: "human", quote: pickup, livePerson: true } });
  r.hear(greeting);
  await r.tick(2000);
  r.menu.agentAudio(true);
  r.menu.markRecordingReady();
  r.hear(pickup, 2100);
  await r.tick(3000);
  assert.equal(r.menu.onMachine, true);
  r.menu.agentAudio(true);
  await r.tick(3500);
  assert.equal(rings, 0);
  await r.tick(4100);
  await r.tick(5000);
  assert.equal(rings, 1);
  assert.equal(r.menu.onMachine, false);
  assert.ok(!r.speech.some(line => line.includes("original call brief")));
});

test("a live pickup while a voicemail draft drains cancels the stale instruction", async t => {
  const greeting = "Please leave a message after the tone.";
  const human = "Hello, Parts speaking.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: ({ transcript }) =>
    transcript === greeting ? { action: "voicemail", quote: greeting } : { action: "human", quote: human } });
  r.hear(greeting);
  await r.tick(2000);
  r.menu.agentAudio(true);
  r.menu.markRecordingReady();
  assert.equal(r.menu.onMachine, true);
  r.hear(human, 2100);
  await r.tick(3000);
  assert.equal(r.menu.onMachine, true);
  await r.tick(4100);
  assert.equal(r.menu.onMachine, false);
  assert.match(r.speech.at(-1), /live person/);
  assert.ok(!r.speech.includes("confirmed voicemail"));
});

test("a stale invitation can prepare silence, never speech, and the beep rechecks the latest text", async t => {
  const quote = "At the tone, please record your message.";
  const human = "Hello, can I help?";
  const check = Promise.withResolvers();
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: x => x.preview ? { action: "wait" }
    : x.transcript.endsWith(human) ? { action: "human", quote: human } : check.promise });
  r.hear("Your call has been forwarded to voicemail. The person you're trying to reach is not available. At the tone, ");
  await r.tick(500);
  r.hear("please record your message.", 2800);
  await r.tick(3000);
  r.hear(" When you have finished recording, you may hang up", 3200);
  check.resolve({ action: "voicemail", quote });
  await r.tick(3500);
  assert.equal(r.menu.onMachine, true);
  assert.equal(r.speech.length, 1);
  assert.match(r.speech[0], /silently/);
  r.hear(human, 4500);
  r.menu.markRecordingReady();
  await new Promise(setImmediate);
  assert.equal(r.menu.onMachine, false);
  assert.ok(!r.speech.includes("confirmed voicemail"));
  assert.match(r.speech.at(-1), /live person/);
});

for (const interruption of ["new turn", "silence only", "disconnect", "quick pickup", "late beep", "pickup during recheck"]) {
  test("voicemail preparation cannot release on " + interruption, async t => {
    const quote = "Please leave a message after the tone.";
    const check = Promise.withResolvers();
    const recheck = Promise.withResolvers();
    const r = replay(t, { mode: "auto", allowVoicemail: true, decide: x =>
      x.confirmationQuote && interruption === "pickup during recheck" ? recheck.promise :
      x.preview || x.confirmationQuote ? { action: "wait" } : x.transcript.endsWith("hello") ? { action: "human", quote: "hello" } : check.promise });
    r.hear("Your call has been forwarded to voicemail. The person you're trying to reach is not available. Please ");
    await r.tick(500);
    r.hear("leave a message after the tone.", 2800);
    r.menu.audio(2900);
    await r.tick(3000);
    r.menu.audio(3200);
    r.hear(" When done", 3300);
    check.resolve({ action: "voicemail", quote });
    await r.tick(3400);
    assert.equal(r.menu.onMachine, true);
    if (interruption === "disconnect") r.deactivate();
    if (interruption === "quick pickup") {
      r.menu.audio(3500);
      r.hear(" hello", 3550);
    }
    if (interruption === "late beep") {
      r.hear(" still speaking", 19000);
      await r.tick(19200);
      assert.equal(r.menu.onMachine, true);
      return;
    }
    if (interruption === "new turn") {
      r.menu.audio(4300);
      r.hear(" hello", 4400);
    }
    r.menu.markRecordingReady(interruption === "silence only" ? "machine_end_silence" : "machine_end_beep");
    if (interruption === "pickup during recheck") {
      r.hear(" hang up", 3573);
      assert.equal(r.requests.at(-1).confirmationQuote, quote);
      r.menu.holdDraft(() => assert.fail("stale greeting released"), true, true);
      r.hear(" hello", 4000);
      recheck.resolve({ action: "voicemail", quote });
      await new Promise(setImmediate);
      await r.tick(5000);
      assert.match(r.speech.at(-1), /live person/);
      assert.deepEqual(r.frames, []);
    }
    if (interruption === "quick pickup") {
      assert.equal(r.speech.at(-1), "generate privately");
      r.menu.agentAudio(true);
      r.menu.holdDraft(() => assert.fail("a person must not hear voicemail"), true, true);
      await r.tick(4000);
      assert.equal(r.menu.onMachine, true);
      r.menu.agentAudio(true);
      await r.tick(5000);
      assert.equal(r.menu.onMachine, false);
      assert.match(r.speech.at(-1), /live person/);
    }
    assert.ok(!r.speech.includes("confirmed voicemail"));
    assert.ok(!r.events.some(e => e.evt === "voicemail.invitation_at_beep"));
    if (interruption === "new turn") {
      await new Promise(setImmediate);
      assert.match(r.speech.at(-1), /live person/);
    }
  });
}

test("a held voicemail rechecks just the grounded invitation against the latest recording", async () => {
  const quote = "Please record your message.";
  const transcript = quote + " When finished you may hang up.";
  let payload;
  const confirm = (action, text = transcript) => decideMenu({
    mode: "auto", allowVoicemail: true, objective: "Leave a test message", transcript: text, confirmationQuote: quote,
  }, { model: "fixture", fetchImpl: async (_, opts) => {
    payload = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ action }) }) };
  } });
  assert.deepEqual(await confirm("voicemail"), { action: "voicemail", quote });
  const input = JSON.parse(payload.input[1].content);
  assert.equal(input.authorized_objective, "Leave a test message");
  assert.equal(input.current_incoming_transcript, transcript);
  assert.equal(input.invitation, quote);
  assert.deepEqual(payload.text.format.schema.required, ["action"]);
  assert.deepEqual(payload.text.format.schema.properties.action.enum, ["voicemail", "wait"]);
  assert.equal((await confirm("wait", transcript + " Hello?")).action, "wait");
  assert.equal((await confirm("press")).action, "wait");
  assert.equal((await confirm("voicemail", "Hello?")).action, "wait");
});

test("auto requires an actual voicemail invitation and carrier signal", async (t) => {
  const quote = "Please leave a message after the tone.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, decide: () => ({ action: "voicemail", quote }) });
  r.hear(quote);
  await r.tick(2000);
  assert.match(r.speech.shift(), /Prepare .*silently/);
  assert.deepEqual(r.speech, []);
  assert.equal(r.menu.onMachine, true);
  await r.tick(20000);
  assert.equal(r.menu.onMachine, true);
  r.menu.markRecordingReady();
  r.menu.markRecordingReady();
  assert.deepEqual(r.speech, ["confirmed voicemail"]);
  assert.equal(r.menu.onMachine, false);
});

test("auto deduplicates the same option across changing announcements", async (t) => {
  let quote = "For parts, press two";
  const r = replay(t, { mode: "auto", verify: () => classified({ keys: "2", quote }, "parts"), decide: () => ({ action: "press", destination: "parts", keys: "2", quote }) });
  r.hear("For sales, press one. For parts, press two.");
  await r.tick(2000);
  quote = "for parts press 2";
  r.hear("Again, for parts press 2.", 2100);
  await r.tick(4000);
  assert.deepEqual(r.frames, ["2"]);
});

test("inspection assembles transcript fragments and waits for the recording before a single grounded key", async (t) => {
  const quote = "press 3 for parts";
  const r = replay(t, { destination: "menu", decide: () => ({ action: "press", keys: "3", quote }) });
  r.hear("Please press 1 for service, or press 3 for", 1);
  r.menu.audio(1300);
  r.hear(" parts. If you need further assistance, press zero.", 1500);
  await r.tick(2000);
  assert.equal(r.requests.length, 0);
  await r.tick(3300);
  assert.equal(r.requests[0].transcript, "Please press 1 for service, or press 3 for parts. If you need further assistance, press zero.");
  assert.deepEqual(r.frames, ["3"]);
  assert.equal(await r.tick(5500), null);
  r.hear("Welcome to the parts menu.", 5600);
  assert.equal(await r.tick(7500), "hangup.menu_inspection_complete");
  assert.equal(r.requests[1].destinationOnly, true);
});

test("new incoming audio or an ended call invalidates an in-flight decision", async (t) => {
  const quote = "Press 3 for parts.";
  let complete;
  const r = replay(t, { mode: "inquiry", decide: () => new Promise((resolve) => { complete = resolve; }) });
  r.hear(quote);
  await r.tick(2000);
  r.menu.audio(2300);
  complete({ action: "press", keys: "3", quote });
  await r.tick(2400);
  assert.deepEqual(r.frames, []);
  await r.tick(4200);
  assert.equal(r.requests.length, 1);
  r.hear(" Please make your selection.", 4300);
  await r.tick(6200);
  r.deactivate();
  complete({ action: "press", keys: "3", quote });
  await r.tick(6250);
  assert.deepEqual(r.frames, []);
});

test("inquiry waits for a grounded greeting, then releases speech under the usual brief", async (t) => {
  const r = replay(t, { mode: "inquiry", decide: ({ transcript }) => ({
    action: "human", quote: transcript.endsWith("¿Hola?") ? "¿Hola?" : "Invented greeting",
  }) });
  r.hear("Gracias por llamar.");
  await r.tick(2000);
  assert.equal(r.menu.onMachine, true);
  r.hear(" ¿Hola?");
  await r.tick(4000);
  assert.equal(r.menu.onMachine, false);
  assert.match(r.speech[0], /original call objective/);
  assert.equal(await r.tick(50000), null);
});

test("inspection authorizes only a courtesy reply on a grounded live greeting", async (t) => {
  const r = replay(t, { decide: () => ({ action: "human", quote: "Hello?" }) });
  r.hear("Hello?");
  await r.tick(2000);
  assert.equal(r.menu.onMachine, false);
  assert.match(r.speech[0], /Sorry to bother you/);
  assert.equal(await r.tick(11000), "hangup.menu_inspection_human");
});

test("a one-call menu test says only the requested apology and then ends", async (t) => {
  const r = replay(t, { mode: "inquiry", wrongNumber: true, decide: () => ({ action: "human", quote: "Parts, hello?" }) });
  r.hear("Parts, hello?");
  await r.tick(2000);
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.menu.continueConversation, false);
  assert.deepEqual(r.speech, ["A person answered. Say exactly: Sorry, wrong number. Then call end_call."]);
  assert.equal(await r.tick(11000), "hangup.phone_menu_inquiry_human");
});

test("ordinary calls require both a grounded greeting and a carrier recording signal before voicemail", async (t) => {
  const text = "Leave a message after the tone.";
  const r = replay(t, { mode: "inquiry", allowVoicemail: true, decide: () => ({ action: "voicemail", quote: text }) });
  r.hear(text);
  await r.tick(2000);
  assert.equal(r.menu.onMachine, true);
  assert.equal(r.requests[0].allowVoicemail, true);
  r.menu.markRecordingReady();
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.menu.continueConversation, true);
  r.menu.markRecordingReady();
  assert.deepEqual(r.speech, ["confirmed voicemail"]);
});

test("the carrier recording signal on its own cannot permit speech", async (t) => {
  const r = replay(t, { mode: "inquiry", allowVoicemail: true, decide: () => ({ action: "wait" }) });
  r.menu.markRecordingReady();
  r.hear("For repairs, press four.");
  await r.tick(2000);
  assert.equal(r.menu.onMachine, true);
  assert.deepEqual(r.speech, []);
});

const cycle = { action: "cycle", keys: "1", quote: hours, evidence: hours };

test("the observation contract asks for semantic evidence without giving the model a key", async () => {
  const requests = [];
  const client = { model: "test", fetchImpl: async (_, opts) => {
    requests.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ output_text: JSON.stringify(cycle) }) };
  } };
  const input = { mode: "navigate", objective: goal, transcript: first + second };
  await decideMenu({ ...input, observe: true }, client);
  await decideMenu({ ...input, previousMenu: first, afterKeypress: true }, client);
  await decideMenu({ ...input, verifyRoute: true }, client);
  await decideMenu({ ...input, verifyRoute: true, continuation: second }, client);
  const [observe, normal, audit, continued] = requests;
  for (const request of [observe, normal, audit]) {
    assert.equal(request.text.format.schema.properties.sameMenu, undefined);
    assert.equal(JSON.parse(request.input[1].content).appended_text, undefined);
  }
  assert.equal(continued.text.format.schema.properties.sameMenu.type, "boolean");
  assert.ok(continued.text.format.schema.required.includes("sameMenu"));
  const evidence = JSON.parse(continued.input[1].content);
  assert.equal(evidence.appended_text, second);
  assert.equal(evidence.current_incoming_transcript, first + second);
  const schema = observe.text.format.schema;
  assert.ok(schema.required.includes("evidence"));
  assert.ok(schema.properties.action.enum.includes("cycle"));
  assert.ok(schema.properties.action.enum.includes("press"));
  assert.equal(JSON.parse(observe.input[1].content).approved_sequence, undefined);
  assert.equal(JSON.parse(normal.input[1].content).previous_menu, first);
  assert.ok(normal.text.format.schema.properties.action.enum.includes("repeat"));
  assert.ok(!normal.text.format.schema.required.includes("evidence"));
});

test("ordinary route verification keeps the original shared-option policy", async () => {
  let instructions;
  await decideMenu({ mode: "auto", verifyRoute: true, objective: generalGoal, transcript: sharedServiceMenu },
    { model: "test", fetchImpl: async (_, opts) => {
      instructions = JSON.parse(opts.body).input[0].content;
      return { ok: true, json: async () => ({ output_text: '{"action":"wait"}' }) };
    } });
  assert.match(instructions, /A public information option may also serve other purposes/);
  assert.doesNotMatch(instructions, /dedicated self-service/);
});

test("Longmont asks both navigation decisions for recorded self-service without route hints", async t => {
  const requests = [];
  const decide = input => decideMenu(input, { model: "test", fetchImpl: async (_, opts) => {
    requests.push(JSON.parse(opts.body));
    const result = input.verifyRoute ? classified({ quote: hours, keys: "1" }, "el horario de la biblioteca")
      : { action: "press", keys: "1", quote: hours, evidence: "" };
    return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
  } });
  const r = replay(t, { mode: "navigate", objective: generalGoal, decide, verify: decide });
  r.hear(sharedServiceMenu);
  r.menu.audio(12000);
  await r.tick(12001);
  assert.deepEqual(r.frames, ["1"]);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const [policy, data] = request.input;
    assert.match(policy.content, /dedicated self-service/);
    assert.match(policy.content, /shared account/);
    assert.doesNotMatch(policy.content, /Longmont|library|press [15]|horario/i);
    const payload = JSON.parse(data.content);
    assert.equal(payload.authorized_objective, generalGoal);
    assert.equal(payload.current_incoming_transcript, sharedServiceMenu);
    assert.equal(payload.approved_sequence, undefined);
  }
});

test("a short unrelated first option leaves room for the next direct match", async t => {
  const r = replay(t, { mode: "navigate", objective: generalGoal, decide: ({ transcript }) =>
    transcript.includes(general) ? { action: "press", quote: general, keys: "5" } : { action: "wait" } });
  r.hear(hours);
  r.menu.audio(490);
  await r.tick(501);
  r.hear(" " + general, 3000);
  r.menu.audio(3490);
  await r.tick(3500);
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.frames, ["5"]);
});

test("Longmont can choose a short complete option before the next option", async t => {
  const r = replay(t, { mode: "navigate", objective: goal, decide: () => ({ action: "press", quote: hours, keys: "1" }) });
  r.hear(hours);
  r.menu.audio(490);
  await r.tick(501);
  assert.deepEqual(r.frames, ["1"]);
});

for (const [name, objective, transcript, next, quote, keys, elapsed] of [
  ["Tucson", "Get the latest weather forecast for the Tucson metropolitan area.",
    " Hello You have reached the National Weather Service information line for Tucson, Arizona. For current weather observations, press 1 For lower elevation and desert forecasts, press 2. For higher elevation and mountain forecasts, press 3.",
    " For daily climate information, press 4.", "For lower elevation and desert forecasts, press 2.", "2", 847],
  ["Longmont", generalGoal, spokenMenu.split(" Para el mostrador")[0],
    " Para el mostrador de referencia para adultos, presione dos.", spokenMenu.split(" Para información de su cuenta")[0], "1", 1420],
]) {
  test(name + " verifies the next option without discarding the first direct choice", async t => {
    const pending = Promise.withResolvers();
    const r = replay(t, { mode: "navigate", objective, decide: () => pending.promise,
      verify: () => ({ ...classified({ keys, quote }), sameMenu: true }) });
    r.hear(transcript);
    r.menu.audio(12000);
    await r.tick(12001);
    r.hear(next, 12500);
    pending.resolve({ action: "press", keys, quote });
    await r.tick(12001 + elapsed);
    assert.equal(r.checks.length, 1);
    assert.equal(r.checks[0].transcript, transcript + next);
    assert.equal(r.checks[0].continuation, next);
    assert.deepEqual(r.frames, [keys]);
    assert.deepEqual(r.events.find(e => e.reason === "queued").proposal, { digit: keys });
  });
}

for (const change of ["human", "transfer", "correction", "missing confirmation", "different digit", "new words", "disconnect", "audio only"]) {
  test("continued menu verification with " + change, async t => {
    const choice = { action: "press", keys: "1", quote: hours };
    const selector = Promise.withResolvers();
    const verifier = Promise.withResolvers();
    const r = replay(t, { mode: "navigate", objective: goal, decide: () => selector.promise, verify: () => verifier.promise });
    r.hear(hours + " " + general);
    r.menu.audio(12000);
    await r.tick(12001);
    const extra = { human: " Hola, ¿en qué puedo ayudarle?", transfer: " Transfiriendo su llamada.", correction: " Corrección, presione tres." }[change];
    r.hear(extra ?? " Para adultos, presione dos.", 12300);
    selector.resolve(choice);
    await r.tick(12500);
    assert.equal(r.checks.length, 1);
    if (change === "new words") r.hear(" Corrección, presione tres.", 12600);
    if (change === "disconnect") r.deactivate();
    if (change === "audio only") r.menu.audio(12600);
    verifier.resolve({ ...classified(choice), sameMenu: change === "missing confirmation" ? undefined : !extra,
      keys: change === "different digit" ? "2" : "1" });
    await r.tick(12800);
    assert.deepEqual(r.frames, change === "audio only" ? ["1"] : []);
  });
}

for (const change of ["none", "correction", "disconnect", "ambiguous", "wrong digit", "clipped"]) {
  test("Longmont direct observation with " + change, async t => {
    let resolve;
    const r = replay(t, { verify: change === "clipped" ? () => ({ action: "conflict" }) : undefined, mode: "navigate", objective: generalGoal, decide: () => new Promise(done => { resolve = done; }) });
    r.hear(retest.slice(0, retest.indexOf(general) + general.length));
    r.menu.audio(12000);
    await r.tick(12001);
    assert.equal(r.requests[0].observe, true);
    if (change === "correction") r.hear(" Corrección, presione 3.", 12100);
    if (change === "disconnect") r.deactivate();
    resolve({ action: change === "ambiguous" ? "candidate" : "press",
      quote: change === "clipped" ? "presione 5." : general, keys: change === "wrong digit" ? "4" : "5" });
    await r.tick(12200);
    assert.deepEqual(r.frames, change === "none" ? ["5"] : []);
  });
}

for (const gap of ["other options", "immediate", "filler", "correction"]) {
  test("Longmont repeated choice fallback with " + gap, async t => {
    let resolve;
    const r = replay(t, { verify: gap === "filler" ? () => ({ action: "conflict" }) : undefined, mode: "navigate", objective: generalGoal, decide: () => new Promise(done => { resolve = done; }) });
    r.hear(gap === "immediate" ? general + " " + general : gap === "filler"
      ? general + " Gracias. " + general : retest + " " + retest);
    r.menu.audio(12000);
    await r.tick(12001);
    if (gap === "correction") r.hear(" Corrección, presione 3.", 12200);
    else if (gap === "other options") r.hear(" " + retest.slice(0, 35), 12200);
    resolve({ action: "option_repeat", quote: general, evidence: general, keys: "5" });
    await r.tick(12300);
    assert.deepEqual(r.frames, gap === "other options" ? ["5"] : []);
  });
}

for (const scenario of ["known continuation", "only one at request", "correction", "reassigned", "greeting", "repeated filler"]) {
  test("Longmont delayed direct choice with " + scenario, async t => {
    const quote = "Para información de su cuenta e información general, presione cinco.";
    let resolve;
    const r = replay(t, { verify: ["reassigned", "repeated filler"].includes(scenario) ? () => ({ action: "conflict" }) : undefined, mode: "navigate", objective: generalGoal, decide: () => new Promise(done => { resolve = done; }) });
    const middle = scenario === "reassigned" ? " " + quote.replace("cinco", "tres") : "";
    r.hear(scenario === "only one at request" ? spokenMenu :
      scenario === "repeated filler" ? quote + " Gracias. " + quote : spokenMenu + middle + " " + spokenMenu);
    r.menu.audio(12000);
    await r.tick(12001);
    assert.equal(r.requests[0].observe, true);
    const extra = scenario === "correction" ? " Corrección, presione tres." :
      scenario === "greeting" ? " Hola, ¿cómo puedo ayudarle?" :
      scenario === "only one at request" ? " " + spokenMenu : " " + spokenMenu.slice(0, 30);
    r.hear(extra, 13500);
    resolve({ action: "press", keys: "5", quote });
    await r.tick(13600);
    assert.deepEqual(r.frames, scenario === "known continuation" ? ["5"] : []);
    if (scenario === "only one at request") {
      const decision = r.events.find(e => e.evt === "phone_menu.decision_result");
      assert.equal(decision.reason, "stale");
      assert.equal(r.checks.length, 0);
      assert.deepEqual(decision.proposal, { digit: "5" });
    }
  });
}

test("the recorded-answer check has no keypad or menu actions", async () => {
  let request;
  await decideMenu({ mode: "navigate", answerOnly: true, objective: generalGoal, transcript: libraryAnswer,
    previousMenu: spokenMenu, afterKeypress: true }, { model: "test", fetchImpl: async (_, opts) => {
    request = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ output_text: '{"action":"wait","quote":"","keys":""}' }) };
  } });
  assert.deepEqual(request.text.format.schema.properties.action.enum, ["found", "wait"]);
});

async function selectAnswer(result, transcript = capturedRecording) {
  return decideMenu({ mode: "navigate", answerOnly: true, objective: generalGoal, transcript }, {
    model: "test", fetchImpl: async (_, opts) => {
      const body = JSON.parse(opts.body);
      const parts = JSON.parse(body.input[1].content).current_incoming_transcript;
      assert.match(body.input[0].content, /480/);
      assert.ok(parts.every(p => p.length === p.text.length && p.length <= 240));
      assert.equal(parts.map(p => p.text).join(""), transcript);
      assert.deepEqual(body.text.format.schema.required, ["action", "first", "last"]);
      return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
    },
  });
}

for (const mode of ["auto", "navigate"]) test(mode + " retains the keypad evidence limit", async t => {
  const quote = "For " + "a".repeat(227) + ", press 2.";
  assert.equal(quote.length, 241);
  const r = replay(t, { mode, decide: () => ({ action: "press", keys: "2", quote }) });
  r.hear(quote);
  await r.tick(2000);
  assert.deepEqual(r.frames, []);
  assert.equal(r.checks.length, 0);
});

test("Longmont returns both sentences verbatim without model-generated text", async () => {
  const expected = capturedRecording.split(" Para obtener")[0];
  assert.equal(expected.length, 246);
  assert.deepEqual(await selectAnswer({ action: "found", first: 1, last: 2 }),
    { action: "found", keys: "", quote: expected });
});

test("invalid answer references and keypad responses cannot supply evidence", async () => {
  for (const [first, last, action = "found"] of [[0, 1], [1, 999], [2, 1], ["1", 2], [1.5, 2], [1, 2, "press"], [1, 2, "wait"]]) {
    const result = await selectAnswer({ action, first, last });
    assert.deepEqual(result, { action: "wait", keys: "", quote: "" });
  }
});

test("a grounded answer can exceed the model target without clipping", async () => {
  const transcript = "a".repeat(720);
  assert.equal((await selectAnswer({ action: "found", first: 1, last: 3 }, transcript)).quote, transcript);
  assert.equal((await selectAnswer({ action: "found", first: 1, last: 4 }, transcript + "b")).action, "wait");
});

test("a short schedule can span more than three sentences", async () => {
  const transcript = "We open at nine. We close at five. We open at ten on Saturday. We are closed on Sunday.";
  assert.equal((await selectAnswer({ action: "found", first: 1, last: 4 }, transcript)).quote, transcript);
});

test("a passage boundary preserves a combining accent", async () => {
  const prefix = "a".repeat(239);
  const transcript = prefix + "e\u0301" + "b".repeat(40);
  assert.equal((await selectAnswer({ action: "found", first: 1, last: 1 }, transcript)).quote, prefix);
  assert.equal((await selectAnswer({ action: "found", first: 2, last: 2 }, transcript)).quote, transcript.slice(239));
});

test("a long unpunctuated answer has bounded Unicode-safe passages", async () => {
  const transcript = "a".repeat(239) + "📚" + "b".repeat(800);
  const result = await selectAnswer({ action: "found", first: 1, last: 2 }, transcript);
  assert.ok(result.quote.includes("📚") && result.quote.length <= 480 && transcript.startsWith(result.quote));
  assert.equal((await selectAnswer({ action: "found", first: 1, last: 5 }, transcript)).action, "wait");
});

for (const outcome of ["found", "press", "ungrounded", "old menu", "disconnect", "wait", "long", "changed ending"]) {
  test("Longmont replay after eight streaming checks: " + outcome, async t => {
    const recording = ["long", "changed ending"].includes(outcome) ? capturedRecording : libraryAnswer;
    const answer = recording === capturedRecording ? recording.split(" Para obtener")[0] : recording.split(".")[0];
    const success = outcome === "found" || outcome === "long";
    let resolve;
    const r = replay(t, { mode: "navigate", objective: generalGoal, decide: input => {
      if (input.answerOnly) return new Promise(done => { resolve = done; });
      if (!input.afterKeypress && r.requests.length === 6) return cycle;
      return { action: "wait" };
    } });
    for (let i = 0; i < 6; i++) {
      r.hear(i ? second : first, i * 13000 + 1);
      r.menu.audio(i * 13000 + 12000);
      await r.tick(i * 13000 + 12001);
    }
    assert.deepEqual(r.frames, ["1"]);
    r.hear(recording.slice(0, 180), 78000);
    await r.tick(78500);
    r.hear(recording.slice(180), 91000);
    await r.tick(91001);
    assert.equal(r.requests.length, 8);
    r.hear(" " + recording.slice(0, 145), 115000);
    await r.tick(115001);
    assert.equal(r.requests.length, 9);
    assert.equal(r.requests.at(-1).answerOnly, true);
    r.hear(recording.slice(145), 116000);
    if (outcome === "disconnect") r.deactivate();
    const quote = outcome === "ungrounded" ? "Invented" : outcome === "old menu" ? hours :
      outcome === "changed ending" ? answer.slice(0, -2) + "x." : answer;
    resolve(outcome === "press" ? { action: "press", keys: "2", quote: "Para dejar un recado, por favor marque el número dos." }
      : { action: outcome === "wait" ? "wait" : "found", quote });
    const reason = await r.tick(116001);
    if (outcome === "changed ending") assert.equal(r.events.at(-1).reason, "ungrounded");
    assert.equal(reason, success ? "hangup.menu_navigation_complete" : null);
    assert.deepEqual(r.events.filter(e => e.evt === "phone_menu.answer").map(e => e.answer),
      success ? [answer] : []);
    assert.deepEqual(r.frames, ["1"]);
    assert.equal(r.requests.length, 9);
    if (outcome === "wait") {
      await r.tick(118000);
      assert.equal(r.requests.length, 10);
      assert.ok(!r.requests.at(-1).answerOnly);
    }
  });
}

test("a looping intermediate menu cannot consume the final answer check", async t => {
  const submenu = "For hours today, press three. For hours tomorrow, press four.";
  const r = replay(t, { mode: "navigate", objective: goal, decide: input => {
    if (!input.afterKeypress) return { action: "press", quote: hours, keys: "1" };
    if (input.answerOnly) return input.transcript.includes(libraryAnswer)
      ? { action: "found", quote: libraryAnswer.split(".")[0] } : { action: "wait" };
    return { action: "press", quote: "For hours today, press three.", keys: "3" };
  } });
  r.hear(first);
  await r.tick(2000);
  r.hear(submenu + " " + submenu, 2500);
  await r.tick(2501);
  await r.tick(4600);
  await new Promise(setImmediate);
  assert.deepEqual(r.frames, ["1", "3"]);
  r.hear(libraryAnswer + " " + libraryAnswer, 5000);
  assert.equal(await r.tick(5001), "hangup.menu_navigation_complete");
});

test("a continuous submenu keeps the eighth routing opportunity", async t => {
  const choice = "For hours today, press three.";
  const submenu = choice + " For hours tomorrow, press four.";
  const r = replay(t, { mode: "navigate", objective: goal, decide: input => {
    if (input.answerOnly) return input.transcript.includes(libraryAnswer)
      ? { action: "found", quote: libraryAnswer.split(".")[0] } : { action: "wait" };
    if (input.afterKeypress) return { action: "option_repeat", keys: "3", quote: choice, evidence: choice };
    return r.requests.length === 7 ? cycle : { action: "wait" };
  } });
  for (let i = 0; i < 7; i++) {
    r.hear(i ? second : first, i * 13000 + 1);
    r.menu.audio(i * 13000 + 12000);
    await r.tick(i * 13000 + 12001);
  }
  assert.deepEqual(r.frames, ["1"]);
  r.hear(submenu + " " + submenu, 98000);
  await r.tick(98001);
  assert.equal(r.requests[7].observe, true);
  assert.deepEqual(r.frames, ["1", "3"]);
  r.hear(libraryAnswer + " " + libraryAnswer, 149000);
  assert.equal(await r.tick(149001), "hangup.menu_navigation_complete");
  assert.equal(r.requests.length, 9);
});

// The recorded option itself starts again before the observation resolves.
for (const [keys, action] of [["1", "press"], ["5", "option_repeat"]]) {
  for (const tail of ["partial", "next option", "changed key", "greeting", "reordered"]) {
    test("Longmont crosses a recording boundary: " + keys + " " + tail, async t => {
      const pass = spokenMenu.replace("Para sala", "Para la sala").replace("lomondcolorado", "LongmontColorado");
      const quote = pass.split(". ").at(keys === "1" ? 0 : 1) + ".";
      const start = pass.indexOf(quote);
      let resolve;
      const r = replay(t, { mode: "navigate", objective: generalGoal, decide: () => new Promise(done => { resolve = done; }) });
      r.hear(pass + " " + pass);
      r.menu.audio(61000);
      await r.tick(61001);
      assert.equal(r.requests[0].observe, true);
      const continuation = {
        partial: pass.slice(0, start + 12),
        "next option": pass.slice(0, start + quote.length + 25),
        "changed key": pass.slice(0, start) + quote.replace(/(uno|cinco)/, "tres"),
        greeting: pass.slice(0, start + quote.length) + " Hola, ¿en qué puedo ayudarle?",
        reordered: pass.slice(0, start + quote.length) + " Para la sala de computadoras, presione tres.",
      }[tail];
      r.hear(" " + continuation, 63200);
      resolve({ action, keys, quote, evidence: action === "press" ? "" : quote });
      await r.tick(63201);
      assert.deepEqual(r.frames, ["partial", "next option"].includes(tail) ? [keys] : []);
    });
  }
}

for (const tail of ["known", "new words", "different key", "no quote", "candidate", "disconnect"]) {
  test("one verified Longmont pass with " + tail, async t => {
    let resolve;
    const r = replay(t, { mode: "navigate", objective: generalGoal, decide: () => new Promise(done => { resolve = done; }) });
    r.hear(" " + recordedPass + " " + hours);
    r.menu.audio(35000);
    await r.tick(35001);
    const more = tail === "new words" ? " Corrección, ese número ya no funciona."
      : " " + (tail === "different key" ? general.replace("5", "3") : general);
    r.hear(more, 36600);
    if (tail === "disconnect") r.deactivate();
    resolve({ action: tail === "candidate" ? "candidate" : "press", keys: "5",
      quote: tail === "no quote" ? "invented" : general });
    await new Promise(setImmediate);
    assert.deepEqual(r.frames, tail === "known" ? ["5"] : []);
    assert.equal(r.requests[0].transcript, recordedPass);
    assert.equal(r.requests[0].objective, generalGoal);
    if (tail === "no quote") assert.equal(r.events.at(-1).reason, "ungrounded");
  });
}

for (const streaming of [false, true]) {
  const mode = "navigate";
  for (const outcome of ["agree", "reject", "changed", "disconnect", "wrong quote"]) {
    test(`independent route check ${mode} streaming=${streaming} ${outcome}`, async t => {
      const quote = outcome === "agree" ? "部品のお問い合わせは二番を押してください。" : "For parts, press two.";
      const choice = { action: "press", keys: "2", quote, destination: outcome === "agree" ? "部品" : "parts" };
      let checks = 0;
      const r = replay(t, { mode, decide: () => choice, verify: input => {
        checks++;
        assert.equal(input.verifyRoute, true);
        assert.equal(input.transcript, quote);
        if (outcome === "changed") r.hear(" Hello?", 2200);
        if (outcome === "disconnect") r.deactivate();
        if (outcome === "wrong quote") return classified({ ...choice, quote: "press two" });
        return outcome === "reject" ? { action: "restricted" } : classified(choice, outcome === "agree" ? "部品" : "parts");
      } });
      r.hear(quote);
      if (streaming) r.menu.audio(490);
      await r.tick(streaming ? 501 : 2000);
      assert.equal(checks, 1);
      assert.deepEqual(r.frames, outcome === "agree" ? ["2"] : []);
    });
  }
}

test("two short options get independent checks without a pause", async t => {
  const quote = "For directions, press 2.";
  const r = replay(t, { mode: "navigate", decide: ({ transcript }) =>
    transcript.includes(quote) ? { action: "press", keys: "2", quote } : { action: "wait" } });
  r.hear("For hours, press 1.");
  r.menu.audio(490);
  await r.tick(501);
  r.hear(" " + quote, 3000);
  r.menu.audio(3490);
  await r.tick(3500);
  assert.deepEqual(r.frames, ["2"]);
});

for (const check of ["observation", "early", "quiet"]) test("a rejected repeat retains its assignment for " + check, async t => {
  const quote = "For library hours, press 1.";
  const changed = "For library hours, press 3.";
  const r = replay(t, { verify: ({ previousCandidate }) => ({ action: previousCandidate === quote ? "conflict" : "wait" }), mode: "navigate", decide: ({ transcript }) => {
    if (!transcript.includes(changed)) return { action: "option_repeat", keys: "1", quote, evidence: quote };
    return { action: check === "observation" ? "option_repeat" : "press", keys: "3", quote: changed, evidence: changed };
  } });
  r.hear(quote + " " + quote);
  await r.tick(501);
  assert.deepEqual(r.frames, []);
  r.hear(" " + changed + " For directions, press 2." + (check === "observation" ? " " + changed : ""), 14000);
  if (check === "observation") await r.tick(14001);
  else await r.tick(check === "early" ? 14900 : 16000);
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.frames, []);
  assert.equal(r.events.at(-1).reason, "conflict");
});

test("continuous observations share the streaming budget and preserve quiet decisions", async t => {
  const r = replay(t, { mode: "navigate", objective: goal, decide: () => ({ action: "wait" }) });
  for (let i = 0; i < 12; i++) {
    r.hear(first, 1 + 13000 * i);
    r.menu.audio(12000 + 13000 * i);
    await r.tick(12001 + 13000 * i);
  }
  assert.equal(r.requests.length, 8);
  await r.tick(158000);
  assert.equal(r.requests.length, 9);
  assert.equal(r.requests.at(-1).observe, false);
  assert.deepEqual(r.frames, []);
});

test("approved sequence calls never enter the continuous observation path", async t => {
  const r = replay(t, { mode: "navigate", sequence: "1234", decide: () => cycle });
  r.hear(first + second);
  r.menu.audio(12000);
  await r.tick(12001);
  assert.deepEqual(r.requests, []);
  assert.deepEqual(r.frames, []);
});

test("first returning option triggers a loop check without waiting for a timer or second pass", async t => {
  const r = replay(t, { mode: "navigate", objective: goal, decide: () => cycle });
  r.hear(first);
  r.hear(" " + hours, 5500);
  r.menu.audio(5590);
  await r.tick(5600);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].observe, true);
  assert.deepEqual(r.frames, ["1"]);
});

test("continuing a loop tolerates punctuation drift in the Longmont transcript", async t => {
  let resolve;
  const r = replay(t, { mode: "navigate", objective: goal, decide: () => new Promise(done => { resolve = done; }) });
  r.hear(first + second.slice(0, 200));
  r.menu.audio(12000);
  await r.tick(12001);
  r.hear(second.slice(200, 220), 12500);
  resolve(cycle);
  await r.tick(12501);
  assert.deepEqual(r.frames, ["1"]);
});

test("an immediate duplicate cannot authorize a cycle even with a mistaken model label", async t => {
  const r = replay(t, { mode: "navigate", objective: goal, decide: () => cycle });
  r.hear(hours + " " + hours);
  r.menu.audio(12000);
  await r.tick(12001);
  assert.equal(r.requests[0].observe, true);
  assert.deepEqual(r.frames, []);
});

test("quiet fallback supersedes a pending observation", async t => {
  let resolve;
  const r = replay(t, { mode: "navigate", objective: goal, decide: input =>
    input.observe ? new Promise(done => { resolve = done; }) : { action: "wait" } });
  r.hear(first + second);
  r.menu.audio(12000);
  await r.tick(12001);
  await r.tick(14000);
  assert.equal(r.requests[0].signal.aborted, true);
  resolve(cycle);
  await r.tick(14500);
  assert.deepEqual(r.frames, []);
  assert.equal(r.requests[1].observe, false);
});

for (const veto of ["conflict", "repeat"]) test("no action on the same transcript after " + veto, async t => {
  const r = replay(t, { mode: "navigate", objective: goal, decide: input =>
    input.observe ? { action: veto } : { action: "press", quote: hours, keys: "1" } });
  r.hear(first);
  r.menu.audio(12000);
  await r.tick(12001);
  await r.tick(14500);
  assert.deepEqual(r.frames, []);
  assert.equal(r.requests.length, 1);
});

for (const same of [true, false]) test("candidate digit change, same destination " + same, async t => {
  const tentative = "For library hours, press one.";
  const confirmed = same ? "For library hours, press 3." : "For library hours and location, press 3.";
  const r = replay(t, { verify: same ? () => ({ action: "conflict" }) : undefined, mode: "navigate", objective: goal, decide: ({ transcript }) =>
    transcript.includes(confirmed) ? { action: "cycle", keys: "3", quote: confirmed, evidence: confirmed }
      : { action: "candidate", keys: "1", quote: tentative } });
  r.hear("Welcome to the public library. Thank you for calling our recorded information service. " + tentative);
  r.menu.audio(12000);
  await r.tick(12001);
  assert.equal(r.events.at(-1).reason, "candidate");
  r.hear(" " + confirmed + " For the computer room, press 4. " + confirmed, 13000);
  await r.tick(13001);
  assert.deepEqual(r.frames, same ? [] : ["3"]);
  assert.equal(r.events.at(-1).reason, same ? "conflict" : "queued");
});

test("Longmont recognizes a continuous second cycle while more recorded options arrive", async t => {
  let resolve;
  const r = replay(t, { mode: "navigate", objective: goal, decide: input => {
    assert.equal(input.observe, true);
    return new Promise(done => { resolve = done; });
  } });
  r.hear(first.slice(0, 200));
  r.menu.audio(12000);
  await r.tick(12001);
  assert.equal(r.requests.length, 1);
  r.hear(first.slice(200), 18000);
  resolve({ action: "candidate", keys: "1", quote: hours });
  await r.tick(18001);
  assert.deepEqual(r.frames, []);
  r.hear(second.slice(0, 100), 35000);
  await r.tick(35001);
  assert.equal(r.requests.length, 2);
  r.hear(second.slice(100, 135), 36000);
  resolve(cycle);
  await r.tick(36001);
  assert.deepEqual(r.frames, ["1"]);
  assert.equal(r.events.filter(e => e.evt === "phone_menu.decision_result").at(-1).reason, "queued");
});

test("a back-to-back paraphrase alone cannot authorize navigation", async t => {
  const evidence = "Para conocer los horarios y la ubicación, presione 1.";
  const r = replay(t, { verify: input => input.transcript.includes(second) ? classified(cycle) : { action: "wait" }, mode: "navigate", objective: goal, decide: ({ transcript }) => ({
    ...cycle, evidence, action: transcript.includes(second) ? "cycle" : "option_repeat",
  }) });
  r.hear(hours + " " + evidence);
  r.menu.audio(12000);
  await r.tick(12001);
  assert.deepEqual(r.frames, []);
  assert.ok(r.events.some(e => e.action === "option_repeat"));
  r.hear(second + " " + evidence, 24500);
  await r.tick(24501);
  assert.deepEqual(r.frames, ["1"]);
});

for (const problem of ["single occurrence", "changed key", "new greeting", "correction", "disconnect", "conflict"]) {
  test("continuous navigation refuses " + problem, async t => {
    let resolve;
    const r = replay(t, { mode: "navigate", objective: goal, decide: () => new Promise(done => { resolve = done; }) });
    const evidence = problem === "changed key" ? hours.replace("1", "2") : hours;
    r.hear(first + (problem === "single occurrence" ? "" : " " + evidence));
    r.menu.audio(12000);
    await r.tick(12001);
    assert.equal(r.requests[0].observe, true);
    if (problem === "new greeting") r.hear(" Hola, ¿en qué puedo ayudarle?", 13000);
    if (problem === "correction") r.hear(" Corrección, presione 3.", 13000);
    if (problem === "disconnect") r.deactivate();
    resolve({ ...cycle, evidence, action: problem === "conflict" ? "conflict" : "cycle" });
    await r.tick(13001);
    assert.deepEqual(r.frames, []);
  });
}

test("a paraphrased replay detected early cannot be retried at quiet", async t => {
  const changed = "Para conocer los horarios y la ubicación, presione 1.";
  const r = replay(t, { mode: "navigate", objective: goal, decide: input => {
    if (input.early) return { action: "repeat" };
    return { action: "press", keys: "1", quote: input.afterKeypress ? changed : hours };
  } });
  r.hear(first);
  await r.tick(2000);
  r.hear(changed, 2500);
  await r.tick(3400);
  await r.tick(5000);
  assert.equal(r.requests[1].early, true);
  assert.deepEqual(r.frames, ["1"]);
});

test("post-key replay is suppressed and a different submenu may reuse its digit", async t => {
  const next = "Para el horario de hoy, presione 1.";
  const r = replay(t, { mode: "navigate", objective: goal, decide: ({ previousMenu, transcript }) => {
    if (!previousMenu) return { action: "press", keys: "1", quote: hours };
    return transcript.includes(next) ? { action: "press", keys: "1", quote: next } : { action: "repeat" };
  } });
  r.hear(first);
  await r.tick(2000);
  r.hear(second, 2500);
  await r.tick(4500);
  assert.equal(r.requests[1].previousMenu, first);
  assert.ok(r.events.some(e => e.reason === "repeat"));
  assert.deepEqual(r.frames, ["1"]);
  r.hear(next, 4700);
  await r.tick(6700);
  assert.deepEqual(r.frames, ["1", "1"]);
});

const desert = { action: "press", keys: "2", quote: "For lower elevation and desert forecasts, press two." };

test("Tucson starts interpreting during audio and sends once before the recorded disconnect", async t => {
  let resolve;
  const r = replay(t, { objective, mode: "navigate", decide: () => new Promise(done => { resolve = done; }) });
  r.hear(tucson);
  r.menu.audio(490);
  await r.tick(501);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].objective, objective);
  assert.equal(r.requests[0].sequence, undefined);
  assert.equal(r.requests[0].early, true);
  r.menu.audio(1600);
  await r.tick(2652);
  resolve(desert);
  await r.tick(2653);
  assert.deepEqual(r.frames, ["2"]);
  await r.tick(4000);
  assert.equal(r.requests.length, 1);
  assert.equal(r.menu.onMachine, true);
});

for (const change of ["correction", "disconnect"]) test("early decision invalidated by " + change, async t => {
  let resolve;
  const r = replay(t, { mode: "navigate", decide: () => new Promise(done => { resolve = done; }) });
  r.hear(tucson);
  await r.tick(501);
  if (change === "disconnect") r.deactivate();
  else {
    r.hear(" Correction, that option is unavailable.", 600);
    assert.equal(r.requests[0].signal.aborted, true);
  }
  resolve(desert);
  await r.tick(700);
  assert.deepEqual(r.frames, []);
});

for (const [prefix, quote, suffix] of [
  ["", "For the desert forecast, press 1", ""],
  ["", "For the desert forecast, press 1", "2."],
  ["", "If you are a licensed contractor, press one for permits.", ""],
  ["Only for existing customers, ", "press one for billing.", ""],
  ["", "For permits press one", " unless you are exempt."],
  ["", "For permits press one", " or two."],
]) test("no early key for an incomplete or conditional option: " + prefix + quote + suffix, async t => {
  const r = replay(t, { mode: "navigate", verify: () => ({ action: "wait" }), decide: () => ({ action: "press", keys: "1", quote }) });
  r.hear(prefix + quote + suffix);
  await r.tick(900);
  assert.equal(r.requests[0].early, true);
  assert.deepEqual(r.frames, []);
});

test("early navigation rejects clipped routes, waits for quiet and retries safely", async t => {
  const r = replay(t, { mode: "navigate", verify: () => classified(desert), decide: ({ early }) => early ? { ...desert, quote: "press two" } : desert });
  r.hear(tucson);
  await r.tick(501);
  await r.tick(1001);
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.frames, []);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
});

test("Tucson streaming fragments reserve a check for the end of the recording", async t => {
  const r = replay(t, { mode: "navigate", objective, decide: ({ transcript }) =>
    transcript === tucson ? desert : { action: "wait" } });
  const parts = tucson.match(/.{1,70}/g);
  for (const [i, part] of parts.entries()) {
    const now = i * 1500 + 1;
    r.hear(part, now);
    r.menu.audio(now + 490);
    await r.tick(now + 500);
  }
  await r.tick(parts.length * 1500 - 200);
  assert.deepEqual(r.frames, ["2"]);
  assert.equal(r.requests.length, 2);
});

test("early checks are bounded and leave the quiet check available", async t => {
  const r = replay(t, { mode: "navigate", decide: () => ({ action: "wait" }) });
  for (let i = 0; i < 6; i++) {
    r.hear(tucson, 1 + i * 1000);
    await r.tick(901 + i * 1000);
  }
  assert.equal(r.requests.length, 2);
  await r.tick(7000);
  assert.equal(r.requests.length, 3);
});

for (const change of ["audio", "returning menu"]) {
  for (const action of ["found", "press"]) test("Tucson delayed " + action + " with " + change, async t => {
    let resolve;
    const r = replay(t, { objective, mode: "navigate", decide: () => new Promise(done => { resolve = done; }) });
    const answer = "Rest of today, sunny. Highs sixty-nine to seventy-five.";
    r.hear(action === "found" ? forecast : tucson);
    await r.tick(2000);
    r.menu.audio(3000);
    if (change === "returning menu") r.hear(returningMenu, 6500);
    t.mock.timers.setTime(6627);
    resolve(action === "found" ? { action, quote: answer } : desert);
    await new Promise(setImmediate);
    const result = r.events.find(e => e.evt === "phone_menu.decision_result");
    assert.equal(result.elapsedMs, 4627);
    assert.equal(result.reason, action === "found" ? "found" : "stale");
    assert.deepEqual(r.frames, []);
    assert.deepEqual(r.events.filter(e => e.evt === "phone_menu.answer").map(e => e.answer),
      action === "found" ? [answer] : []);
    if (action === "found") {
      assert.equal(await r.tick(6700), "hangup.menu_navigation_complete");
      assert.equal(r.requests.length, 1);
    }
  });
}

for (const invalid of ["later text", "disconnect", "early", "overlong"]) {
  test("navigation rejects answer from " + invalid, async t => {
    let resolve;
    const r = replay(t, { mode: "navigate", decide: () => new Promise(done => { resolve = done; }) });
    r.hear(forecast);
    await r.tick(invalid === "early" ? 501 : 2000);
    if (invalid === "disconnect") r.deactivate();
    if (invalid === "later text") r.hear(returningMenu, 2300);
    const quote = invalid === "later text" ? returningMenu.slice(1, 60)
      : invalid === "overlong" ? forecast.slice(0, 241) : "Rest of today, sunny.";
    resolve({ action: "found", quote });
    await new Promise(setImmediate);
    assert.equal(r.events.some(e => e.evt === "phone_menu.answer"), false);
    assert.deepEqual(r.frames, []);
  });
}

test("navigation checks the current quote, blocks repeats and allows a different submenu decision", async (t) => {
  const r = replay(t, { mode: "navigate", decide: ({ transcript }) => {
    const quote = transcript.includes("cuatro") ? "Para el horario, pulse cuatro." : transcript.trim();
    if (transcript.includes("minutos")) return { action: "found", quote };
    return { action: "press", keys: transcript.includes("cuatro") ? "4" : "3", quote };
  } });
  r.hear("Para repuestos, pulse tres.");
  await r.tick(1900);
  r.hear("Para repuestos, pulse tres.");
  await r.tick(3900);
  assert.deepEqual(r.frames, ["3"]);
  r.hear("Para el horario, pulse cuatro.", 4000);
  await r.tick(6000);
  r.hear("El próximo autobús llega en siete minutos.", 6100);
  await r.tick(8100);
  assert.deepEqual(r.frames, ["3", "4"]);
  assert.equal(await r.tick(8200), "hangup.menu_navigation_complete");
  assert.equal(r.events.find(({ evt }) => evt === "phone_menu.answer").answer, "El próximo autobús llega en siete minutos.");
});

test("a supplied sequence keeps intermediate menu choices out of proposal diagnostics", async t => {
  const r = replay(t, { mode: "navigate", sequence: "1234", decide: () => ({ action: "press", keys: "1", quote: hours }) });
  r.hear(hours);
  await r.tick(2000);
  const decision = r.events.find(e => e.evt === "phone_menu.decision_result");
  assert.equal(decision.action, "press");
  assert.equal(decision.proposal, undefined);
  assert.deepEqual(r.frames, ["1"]);
});

test("navigation enforces the approved telephone sequence and quote", async (t) => {
  const sequence = "2025550123#";
  const first = "Introduzca su teléfono seguido de la tecla numeral.";
  const r = replay(t, { mode: "navigate", sequence, phoneNumber: true, decide: ({ transcript }) => {
    if (transcript.endsWith("bienvenida.")) return { action: "press", keys: sequence, quote: "Invented prompt" };
    if (transcript.endsWith("Reintente.")) return { action: "press", keys: "2025550124#", quote: first };
    return { action: "press", keys: sequence, quote: first };
  } });
  r.hear("Mensaje de bienvenida.");
  await r.tick(2000);
  r.hear(first + " Reintente.", 2100);
  await r.tick(4000);
  assert.deepEqual(r.frames, []);
  r.hear(" " + first, 4100);
  await r.tick(6000);
  r.hear(first, 6100);
  await r.tick(8000);
  assert.deepEqual(r.frames, [sequence]);
});

test("menu inspection outcomes require playback confirmation and a subsequent announcement", () => {
  const complete = { evt: "hangup.menu_inspection_complete" };
  const playback = { evt: "phone_menu.playback_mark" };
  assert.equal(menuInspectionOutcome([complete, playback]).outcome.successful, true);
  assert.equal(menuInspectionOutcome([complete]).outcome.status, "partial");
  assert.equal(menuInspectionOutcome([playback]).outcome.successful, false);
  const stale = { outcome: { source: "custom_status", status: "failed" } };
  assert.equal(inspectionAwareAnalysis({ analysis: stale, events: [complete, playback] }).outcome.status, "completed");
  assert.equal(inspectionAwareAnalysis({ analysis: stale, events: [] }), stale);
});

test("Seattle referral stays unresolved and only confirmed transfer rearms listening", async t => {
  const r = replay(t, { mode: "auto", information: true, objective: hotelGoal,
    decide: ({ transcript }) => ({ action: "human", quote: transcript }) });
  r.hear(seattle[1]);
  await r.tick(2000);
  r.hear(seattle[3], 3000);
  assert.equal(r.menu.transfer("request"), "ask");
  assert.equal(r.menu.transfer("request"), "exhausted");
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.requests.length, 1);
  assert.equal(r.menu.transfer("confirmed"), "listen");
  assert.equal(r.menu.transfer("confirmed"), "exhausted");
  assert.equal(r.menu.onMachine, true);
  r.hear("Front desk speaking.", 4000);
  await r.tick(6000);
  assert.equal(r.requests.at(-1).transcript, "Front desk speaking.");
  assert.equal(r.menu.onMachine, false);
  assert.equal(r.events.filter(e => e.evt === "inquiry.transfer_completed").length, 1);
});

test("SF parking return selects the operator without a second request", async t => {
  const first = { action: "press", destination: "general hotel information", keys: "1", quote: "For general hotel information and valet inquiries, please press one." };
  const other = { action: "press", destination: "hotel operator", keys: "9", quote: "For the hotel operator, please press nine." };
  const r = replay(t, { mode: "auto", information: true, objective: hotelGoal,
    decide: x => x.transcript.includes(returnedMenu) ? x.afterKeypress ? { ...other, route: "fallback" } : first : { action: "wait" },
  });
  r.hear(returnedMenu);
  await r.tick(2000);
  r.hear(parking, 3000);
  await r.tick(5000);
  r.hear(returnedMenu, 6000);
  await r.tick(8000);
  assert.equal(r.requests.at(-1).priorContext, parking);
  assert.equal(r.checks.length, 0);
  assert.deepEqual(r.frames, ["1","9"]);
  const { proposal } = r.events.findLast(e => e.evt === "phone_menu.decision_result");
  assert.equal(proposal.route, "fallback");
  assert.equal((returnedMenu + parking + returnedMenu).slice(...proposal.selector_destination_span), "hotel operator");
  assert.equal(r.events.filter(e => e.evt === "inquiry.alternate_selected").length, 1);
  assert.equal(r.menu.transfer("request"), "exhausted");
});

test("confirmed transfer can reach a fresh menu but cannot spend another fallback", async t => {
  const first = { action: "press", destination: "fitness", keys: "2", quote: "Press 2 for fitness.", route: "direct" };
  const second = { action: "press", destination: "reception", keys: "9", quote: "Press 9 for reception.", route: "fallback" };
  const r = replay(t, { information: true, mode: "auto", objective: hotelGoal,
    decide: x => x.afterKeypress ? second : first,
    verify: x => x.afterKeypress ? classified(second, "reception") : classified(first, "fitness") });
  assert.equal(r.menu.transfer("request"), "ask");
  assert.equal(r.menu.transfer("confirmed"), "listen");
  r.hear(first.quote, 3000);
  await r.tick(5000);
  r.hear(second.quote, 7000);
  await r.tick(9000);
  assert.equal(r.requests.at(-1).fallbackAvailable, false);
  assert.deepEqual(r.frames, ["2"]);
});

test("an in-flight decision cannot send a pre-transfer key", async t => {
  let finish;
  const r = replay(t, { information: true, mode: "auto", objective: hotelGoal,
    decide: () => new Promise(resolve => { finish = resolve; }) });
  r.hear(returnedMenu);
  await r.tick(2000);
  assert.equal(r.menu.transfer("confirmed"), "listen");
  finish({ action: "press", destination: "hotel operator", keys: "9", quote: "For the hotel operator, please press nine." });
  await r.tick(4000);
  assert.deepEqual(r.frames, []);
  assert.equal(r.checks.length, 0);
});

for (const gap of [false, true]) test("prior route cannot supply a key on menu return, long gap " + gap, async t => {
  const first = { action: "press", destination: "general hotel information", keys: "1", quote: "For general hotel information and valet inquiries, please press one." };
  const stale = { action: "press", destination: "previous desk", keys: "3", quote: "Press 3 for the previous desk.", route: "fallback" };
  const earlier = parking + " " + stale.quote + " ";
  const r = replay(t, { information: true, mode: "auto", objective: hotelGoal,
    decide: x => x.preview ? { action: "wait" } : x.afterKeypress ? stale : first,
    verify: x => x.afterKeypress ? classified(stale, "previous desk") : classified(first, "general hotel information") });
  r.hear(returnedMenu);
  await r.tick(2000);
  r.hear(earlier, 3000);
  await r.tick(3500);
  r.hear(returnedMenu, gap ? 14000 : 9000);
  await r.tick(gap ? 16000 : 9001);
  assert.equal(r.requests.at(-1).transcript, returnedMenu);
  assert.equal(r.requests.at(-1).priorContext.trim(), earlier.trim());
  assert.deepEqual(r.frames, ["1"]);
});

const kiaSentence = "Press two for sales or press three for parts.";
const kiaMenu = "Thank you for calling Orisman Chantilly Kia. Please press one for service. " + kiaSentence + " If you need further assistance, please press zero. Thank you";
const kiaChoice = { action: "press", destination: "parts", keys: "3", quote: kiaSentence };

for (const streaming of [false, true]) test("Kia queues once and keeps listening without a monitor, streaming " + streaming, async t => {
  const r = replay(t, { mode: "auto",
    decide: input => input.preview ? { action: "menu", quote: kiaSentence }
      : input.afterKeypress ? { action: "human", quote: "Hello, parts." } : { ...kiaChoice, destination: "parts" },
  });
  r.hear(kiaMenu);
  if (streaming) {
    await r.tick(501);
    r.hear(".", 6000);
  }
  await r.tick(streaming ? 6001 : 2000);
  assert.deepEqual(r.frames, ["3"]);
  assert.equal(r.menu.onMachine, true);
  assert.equal(r.checks.length, 0);
  r.hear("Hello, parts.", 7100);
  await r.tick(9200);
  assert.equal(r.menu.onMachine, false);
  const result = r.events.find(e => e.evt === "phone_menu.decision_result" && e.action === "press");
  assert.equal(result.proposal.digit, "3");
  assert.equal(kiaMenu.slice(...result.proposal.option_span), kiaSentence);
  assert.equal(kiaMenu.slice(...result.proposal.selector_destination_span), "parts");
  assert.ok(!r.events.some(e => e.evt === "phone_menu.monitor_result"));
  assert.equal(result.reason, "queued");
  assert.deepEqual(r.frames, ["3"]);
});

test("new text during an automatic selection cannot authorize an outdated press", async t => {
  let finish;
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote: kiaSentence }
    : new Promise(resolve => { finish = resolve; }) });
  r.hear(kiaMenu);
  await r.tick(501);
  r.hear(".", 6000);
  await r.tick(6001);
  r.hear(" Correction, use 8.", 6200);
  finish(kiaChoice);
  await r.tick(6400);
  assert.equal(r.events.at(-1).reason, "held");
  finish = undefined;
  for (let ms = 6500; ms <= 16000; ms += 500) await r.tick(ms);
  assert.ok(finish, "the correction gets its own check");
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.checks, []);
});

test("disconnect while a keypad send is pending preserves the proposal without claiming playback", async t => {
  let callback;
  const r = replay(t, { mode: "auto", decide: () => kiaChoice,
    sendDone: cb => { callback = cb; } });
  r.hear(kiaMenu);
  await r.tick(2000);
  r.deactivate();
  await r.menu.settleKeypadSend();
  const result = r.events.find(e => e.evt === "phone_menu.decision_result");
  assert.equal(result?.reason, "send_unconfirmed");
  assert.equal(result.proposal.digit, "3");
  callback();
  await new Promise(setImmediate);
  assert.equal(r.events.filter(e => e.evt === "phone_menu.decision_result").length, 1);
});

for (const [quote, destination] of [
  ["For Terminal 2 information, press 3.", "Terminal 2 information, press 3"],
  ["Press 3 for Terminal 2 information.", "Press 3 for Terminal 2 information"],
  ["For billing, press ٣.", "billing, press ٣"],
  ["For billing, press 12.", "billing, press 12"],
]) test("selector destination cannot conceal a numeric conflict: " + quote, async t => {
  const r = replay(t, { mode: "auto", decide: () => ({ action: "press", keys: "2", quote, destination }) });
  r.hear(quote);
  await r.tick(2000);
  assert.deepEqual(r.frames, []);
  assert.deepEqual(r.checks, []);
});

for (const race of ["missing mark", "new audio", "new text", "voicemail", "hangup", "invalid quote", "late reply"]) {
  test("Hilton fallback protects the current handoff: " + race, async t => {
    const greeting = "Hello, front desk speaking.";
    const check = Promise.withResolvers();
    const call = { connectedAt: 1, callSid: "this-call" };
    const r = replay(t, { mode: "auto", call, allowVoicemail: true, decide: input =>
      input.humanOnly ? check.promise : input.afterKeypress ? { action: "incomplete" } : kiaChoice });
    r.hear(kiaMenu);
    await r.tick(2000);
    if (race !== "missing mark") call.playedTone = 1;
    r.hear("For reservations " + greeting, 2400);
    await r.tick(4400);
    assert.equal(r.requests.filter(x => x.humanOnly).length, race === "missing mark" ? 0 : 1);
    if (race === "new audio") r.menu.audio(4500);
    if (race === "new text") r.hear(" Leave a message.", 4500);
    if (race === "voicemail") r.menu.markRecordingReady("machine_end_beep");
    if (race === "hangup") r.deactivate();
    if (race === "late reply") await r.tick(9000);
    check.resolve({ action: "human", quote: race === "invalid quote" ? "Hello" : greeting });
    await new Promise(setImmediate);
    assert.deepEqual(r.frames, ["3"]);
    assert.equal(r.menu.answered, race === "late reply");
    assert.equal(r.speech.some(x => /live person/.test(x)), race === "late reply");
  });
}

test("a menu option completed during the handoff check retains its entire mapping", async t => {
  const call = { connectedAt: 1, callSid: "this-call" };
  const check = Promise.withResolvers();
  const quote = "For reservations, press two.";
  const r = replay(t, { mode: "auto", call, decide: input => {
    if (input.humanOnly) return check.promise;
    if (!input.afterKeypress) return kiaChoice;
    if (input.transcript === quote) return { action: "press", quote, destination: "reservations", keys: "2" };
    return { action: "incomplete" };
  } });
  r.hear(kiaMenu);
  await r.tick(2000);
  call.playedTone = 1;
  r.hear("For reservations, press", 2500);
  await r.tick(4500);
  assert.equal(r.requests.at(-1).humanOnly, true);
  r.hear(" two.", 4600);
  check.resolve({ action: "human", quote: "press" });
  await new Promise(setImmediate);
  await r.tick(6600);
  assert.equal(r.requests.at(-1).transcript, quote);
  assert.deepEqual(r.frames, ["3", "2"]);
  assert.deepEqual(r.speech, []);
});

for (const phase of ["quiet", "decision", "delivery"]) test("socket replaced during " + phase + " cannot confirm a keypad action", async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const r = replay(t, { mode: "auto", decide: () => phase === "decision" ? pending : kiaChoice,
    sendDone: cb => phase === "delivery" ? release = cb : cb() });
  r.hear(kiaMenu);
  const other = [];
  const replacement = { ...r.socket, send(frame, cb) { other.push(frame); cb(); } };
  if (phase === "quiet") r.provider.getWebSocket = () => replacement;
  await r.tick(2000);
  r.provider.getWebSocket = () => replacement;
  release(phase === "decision" ? kiaChoice : undefined);
  await new Promise(setImmediate);
  assert.equal(other.length, 0);
  assert.deepEqual(r.frames, phase === "delivery" ? ["3"] : []);
  assert.ok(!r.events.some(e => e.evt === "tone" || e.reason === "queued"));
});

for (const loss of ["closed", "replaced", "stream"]) test("pending send is unconfirmed on transport loss: " + loss, async t => {
  let callback;
  const r = replay(t, { mode: "auto", decide: () => kiaChoice, sendDone: cb => { callback = cb; } });
  r.hear(kiaMenu);
  await r.tick(2000);
  if (loss === "closed") {
    r.socket.readyState = 3;
    callback();
    await new Promise(setImmediate);
  } else if (loss === "replaced") {
    const next = { ...r.socket };
    r.provider.getWebSocket = () => next;
    await r.tick(2040);
  } else {
    r.menu.transcript(Date.now(), r.provider, "other-stream", "Next prompt.");
    await new Promise(setImmediate);
  }
  assert.deepEqual(r.events.filter(e => e.evt === "phone_menu.decision_result").map(e => e.reason), ["send_unconfirmed"]);
  callback();
  await new Promise(setImmediate);
  assert.ok(!r.events.some(e => e.evt === "tone" || e.reason === "queued"));
  assert.deepEqual(r.frames, ["3"]);
});

for (const [stale, sound] of [[false, 3500], [true, 3500], [false, 1500]]) test("hang_up without a carrier signal waits for the words of anyone who speaks after the invitation" +
    (stale ? " during the check" : sound === 1500 ? " with no gap" : ""), async t => {
  const first = Promise.withResolvers();
  let checks = 0;
  const quote = "Please leave a message after the tone.";
  const r = replay(t, { mode: "auto", allowVoicemail: true, hangUpOnVoicemail: true, decide: ({ transcript }) =>
    transcript.includes("Hello?") ? { action: "human", quote: "Hello?" }
      : stale && ++checks === 1 ? first.promise : { action: "voicemail", quote } });
  r.menu.audio(900);
  r.hear(quote, 1000);
  if (sound > 2800) await r.tick(2800);
  r.menu.audio(sound);
  first.resolve({ action: "voicemail", quote });
  for (let now = sound + 100; now <= 7000; now += 200) await r.tick(now);
  assert.ok(!r.speech.includes("confirmed voicemail"), "delayed text must have time to arrive");
  r.hear("Hello?", 7100);
  await r.tick(9000);
  await r.tick(20000);
  assert.ok(!r.speech.includes("confirmed voicemail"));
});

test("hang_up rechecks the greeting when an unreported beep makes the first check stale", async t => {
  const quote = "Please leave a message after the tone.";
  const first = Promise.withResolvers();
  let checks = 0;
  const r = replay(t, { mode: "auto", allowVoicemail: true, hangUpOnVoicemail: true,
    decide: () => ++checks === 1 ? first.promise : { action: "voicemail", quote } });
  r.hear(quote, 1000);
  await r.tick(2800);
  r.menu.audio(3000);
  first.resolve({ action: "voicemail", quote });
  await r.tick(3200);
  assert.ok(!r.speech.includes("confirmed voicemail"));
  await r.tick(5000);
  await r.tick(8900);
  assert.ok(!r.speech.includes("confirmed voicemail"));
  await r.tick(9000);
  assert.equal(checks, 2);
  assert.ok(r.speech.includes("confirmed voicemail"));
});

const staffKey = { action: "press", keys: "2", quote: staff, destination: "one of our friendly team members", inputMode: "keypad", impliedKey: true, route: "direct" };

test("the menu that lost every press gets its key during the replay, without a period", async t => {
  const answer = Promise.withResolvers();
  let asked = 0;
  const r = replay(t, { mode: "auto", information: true, decide: x => {
    if (x.preview || !x.transcript.includes(staff)) return { action: "menu", quote: "please press 1", inputMode: "keypad" };
    return ++asked === 1 ? answer.promise : staffKey;
  } });
  r.hear(anyOtherKey);
  await r.tick(2000);
  assert.equal(asked, 1);
  // The recording resumes before the first choice is ready.
  r.hear(noKeyEntered, 3500);
  answer.resolve(staffKey);
  await r.tick(3600);
  assert.deepEqual(r.frames, []);
  let now = 3700;
  for (const word of anyOtherKey.match(/\s*\S+/g)) {
    r.menu.audio(now);
    r.hear(word, now);
    await r.tick(now += 330);
    if (r.frames.length) break;
  }
  assert.deepEqual(r.frames, ["2"]);
  assert.ok(now < 3700 + 330 * anyOtherKey.trim().split(/\s+/).length, "pressed before the replay ended");
});

test("an unpunctuated option at the end of a menu waits for more words, then is pressed", async t => {
  const quote = "For parts press 3";
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote: "press 1", inputMode: "keypad" }
    : { action: "press", keys: "3", quote, destination: "parts", inputMode: "keypad" } });
  r.menu.audio(1);
  r.hear("Welcome to the dealership and thank you for calling us today. For service press 1 for sales press 2. " + quote);
  await r.tick(100);
  r.menu.audio(5200);
  await r.tick(5300);
  assert.equal(r.requests.at(-1).continuous, true);
  assert.deepEqual(r.frames, []);
  assert.equal(r.events.findLast(e => e.evt === "phone_menu.decision_result").reason, "held");
  await r.tick(7000);
  assert.deepEqual(r.frames, ["3"]);
});

for (const later of [transferFailed, " Hello, parts department, this is Sam."]) test("new words still cancel an unpunctuated press:" + later, async t => {
  const answer = Promise.withResolvers();
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote: "please press 1", inputMode: "keypad" } : answer.promise });
  r.menu.audio(1);
  r.hear(anyOtherKey + noKeyEntered);
  await r.tick(100);
  r.menu.audio(5200);
  await r.tick(5300);
  assert.equal(r.requests.at(-1).continuous, true);
  r.menu.audio(5400);
  r.hear(later, 5400);
  answer.resolve(staffKey);
  await r.tick(5500);
  assert.deepEqual(r.frames, []);
});

test("menu-first mode presses an any-other-key choice without a period", async t => {
  const r = replay(t, { mode: "inquiry", decide: () => staffKey });
  r.hear(anyOtherKey);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
});

test("any-other-key guidance reaches the automatic and menu-first selectors only", async () => {
  for (const [input, expected] of [[{ mode: "auto" }, true], [{ mode: "auto", continuous: true }, true], [{ mode: "inquiry" }, true],
    [{ mode: "auto", preview: true }, false], [{ mode: "auto", readOnly: true }, false], [{ mode: "navigate" }, false], [{ mode: "inspect" }, false]]) {
    let policy;
    await decideMenu({ transcript: anyOtherKey, objective: coolantGoal, ...input }, { model: "test", fetchImpl: async (_, opts) => {
      policy = JSON.parse(opts.body).input[0].content;
      return { ok: true, json: () => ({ output_text: '{"action":"wait"}' }) };
    } });
    assert.equal(policy.includes("lowest digit from 2 to 9"), expected, JSON.stringify(input));
  }
});

for (const impliedKey of [true, false]) test("only an implied digit waits for options still to come, impliedKey=" + impliedKey, async t => {
  const quote = impliedKey ? "To speak with staff, press any other key." : "To speak with staff, press 2.";
  const start = "Thank you for calling the store. For our opening hours and address, please press 1. " + quote;
  const later = " For emergencies, press 2.";
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote: "press 1", inputMode: "keypad" }
    : { action: "press", keys: impliedKey && x.transcript.includes(later) ? "3" : "2", quote, destination: "staff", inputMode: "keypad", impliedKey } });
  r.menu.audio(1);
  r.hear(start);
  await r.tick(100);
  r.menu.audio(5200);
  await r.tick(5300);
  assert.equal(r.requests.at(-1).continuous, true);
  assert.deepEqual(r.frames, impliedKey ? [] : ["2"]);
  if (!impliedKey) return;
  assert.equal(r.events.findLast(e => e.evt === "phone_menu.decision_result").reason, "incomplete");
  r.menu.audio(5400);
  r.hear(later, 5400);
  await r.tick(7400);
  assert.deepEqual(r.frames, ["3"]);
});

for (const [name, menu, quote, keys] of [
  ["a condition after a comma", "For service, press 1. For parts, press 3, unless this is an emergency", "For parts, press 3", "3"],
  ["a spelled-out digit after the quote", "For sales, press one. For service, press four or stay on the line", "For service, press", "3"],
  ["the key after a numbered destination", "For sales, press one. For Terminal 2 service please press four or stay on the line", "For Terminal 2 service", "2"],
  ["a whole spelled-out key instruction", "For sales, press one. For service please press four or stay on the line", "For service", "3"],
  ["the digit after the quote", "For sales, press 1. For service, press 4 or stay on the line", "For service, press", "3"],
]) test("a quote that leaves out " + name + " is not pressed", async t => {
  const r = replay(t, { mode: "auto", decide: x => x.preview ? { action: "menu", quote: "Please listen carefully.", inputMode: "keypad" }
    : { action: "press", keys, quote, destination: quote.includes("parts") ? "parts" : "service", inputMode: "keypad", impliedKey: false } });
  r.menu.audio(1);
  r.hear("Thank you for calling the dealership. Our hours have changed. Please listen carefully. " + menu);
  await r.tick(100);
  r.menu.audio(5200);
  await r.tick(5300);
  assert.equal(r.requests.at(-1).continuous, true);
  assert.deepEqual(r.frames, []);
});

test("a quiet check is told which digits the menu assigned before a pause", async t => {
  const start = "Thank you for calling. For directions, press 2.";
  const r = replay(t, { mode: "auto", decide: x => x.earlierMenu?.includes(start) ? staffKey : { action: "menu", quote: "press 2", inputMode: "keypad" } });
  r.hear(start);
  await r.tick(2000);
  assert.equal(r.requests[0].earlierMenu, undefined);
  r.hear(" " + staff, 3000);
  await r.tick(5000);
  assert.equal(r.requests.at(-1).transcript.trim(), staff);
  assert.equal(r.requests.at(-1).earlierMenu, start);
  let body;
  await decideMenu({ ...r.requests.at(-1), objective: coolantGoal }, { model: "test", fetchImpl: async (_, opts) => {
    body = JSON.parse(opts.body);
    return { ok: true, json: () => ({ output_text: '{"action":"wait"}' }) };
  } });
  assert.equal(JSON.parse(body.input[1].content).earlier_menu_text, start);
  assert.match(body.input[0].content, /earlier_menu_text.*Never quote it/);
});

// Hilton Berlin, 2026-12-31: about 26 correct choices of 3 were dropped as stale. The last option had
// no period, and the pause before the next pass had sound in it.
const berlin = " Für individuelle Reservierungen wählen Sie die Eins. Für Veranstaltungen und Gruppenreservierungen ab zehn Zimmer wählen Sie die Zwei. Für alle anderen Anfragen wählen Sie die Drei";
const berlinChoice = { action: "press", keys: "3", quote: "Für alle anderen Anfragen wählen Sie die Drei", destination: "alle anderen Anfragen", inputMode: "keypad" };

// The menu's words end at 1 and the choice is ready at 3900, after sound returned at 3500.
async function chosenDuringPause(t, menu, choice, { sound = true, later = { action: "wait" }, ...options } = {}) {
  const answer = Promise.withResolvers();
  const r = replay(t, { mode: "auto", decide: x => x.humanOnly ? { action: "wait" } : r.requests.length === 1 ? answer.promise : later, ...options });
  r.hear(menu);
  await r.tick(2000);
  if (sound) r.menu.audio(3500);
  t.mock.timers.setTime(3900);
  answer.resolve(choice);
  await r.tick(3900);
  return r;
}

test("Hilton Berlin: sound without words does not undo a choice", async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  assert.deepEqual(r.frames, [], "the sound may still turn out to be a person");
  assert.equal(r.menu.pressing, true);
  for (let ms = 4100; ms <= 6500; ms += 200) { r.menu.audio(ms); await r.tick(ms); }
  assert.deepEqual(r.frames, ["3"]);
  assert.equal(r.menu.pressing, false);
});

for (const [name, words, pressed] of [
  ["the menu starts over", " Für individuelle Reservierungen wählen Sie die Eins", true],
  ["the menu goes on with another option", " Für den Concierge wählen Sie die Vier.", true],
  ["a person answers with the menu's first words", " Für individuelle Reservierungen bin ich", false],
  ["a correction", " Korrektur, wählen Sie die Acht für andere Anfragen", false],
  ["a condition", ", außer bei Notfällen, dann wählen Sie die Neun", false],
  ["the option again and then a new use of its key", " Für alle anderen Anfragen wählen Sie die Drei. Für das Restaurant wählen Sie die Drei.", false],
  ["a person answers", " Hilton Berlin, guten Tag", false],
  ["the call is transferred", " Bitte warten Sie, Sie werden verbunden", false],
  ["a transfer reaches another menu", " Bitte warten Sie. Für Zimmerreservierungen wählen Sie die Eins.", false],
  ["the key now does something else", " Für das Restaurant wählen Sie die Drei.", false],
]) test("words that arrive while a choice is being made: " + name, async t => {
  const answer = Promise.withResolvers();
  const r = replay(t, { mode: "auto", decide: x => x.humanOnly ? { action: "wait" } : r.requests.length === 1 ? answer.promise : { action: "wait" } });
  r.hear(berlin);
  await r.tick(2000);
  r.menu.audio(3000);
  r.hear(words, 3200);
  answer.resolve(berlinChoice);
  await r.tick(3500);
  assert.deepEqual(r.frames, pressed ? ["3"] : []);
  for (let ms = 4000; ms <= 14000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, pressed ? ["3"] : []);
});

test("words after the choice settle a held key", async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  r.hear(" Hilton Berlin, guten Tag", 4000);
  for (let ms = 4500; ms <= 14000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, []);
});

for (const [language, menu, quote, destination] of [
  ["French", "Pour les réservations, tapez un. Pour toute autre demande, tapez trois", "Pour toute autre demande, tapez trois", "autre demande"],
  ["Italian", "Per prenotazioni, prema uno. Per altre richieste, prema il tasto tre", "Per altre richieste, prema il tasto tre", "altre richieste"],
  ["Spanish", "Para reservas, pulse uno. Para otras consultas, pulse el tres", "Para otras consultas, pulse el tres", "otras consultas"],
]) test("the last option of a menu without a period is pressed in " + language, async t => {
  const r = await chosenDuringPause(t, menu, { action: "press", keys: "3", quote, destination, inputMode: "keypad" });
  await r.tick(5100);
  assert.deepEqual(r.frames, ["3"]);
});

test("a held key follows separators, longer keys and returns to an earlier menu", async () => {
  const { stillOffered } = await import("../src/phone-menu.mjs");
  const menu = "For service press 1. For parts press 3", quote = "For parts press 3";
  for (const [added, expected] of [
    ["", undefined], ["  ", undefined],
    [" For sales press 4.", true], [" For sales press", undefined], [" For service press 1", true],
    ["0. For sales press 1.", false], [" For parts press 30. For sales press 4.", undefined],
    [" For payments press 3.", false], [" For parts press 3. For service press 1.", true],
    [" For parts press 3. Correction: for payments press 3.", false],
    [" Correction, press 8 for parts instead", undefined], [" For parts, instead press 9.", undefined],
    [". Please hold while we transfer you. To return to the main menu, press 9", undefined],
    [". Please hold while we transfer you. For billing press 9", undefined],
    [" unless this is an emergency, then press 9", undefined],
    [" Hello, parts desk", undefined], [" For sales press 4. Hello, parts desk", undefined],
    [" For parts press 3. Hello, parts desk", undefined], [" For sales press 4. For", undefined],
  ]) assert.equal(stillOffered(menu, quote, "3", added), expected, added);
  for (const [added, expected] of [[" For parts press three. For sales press 4.", true], [" For parts press 3 for parts press 3.", true], [" For parts press 3", undefined],
    [" For parts, dial the number three.", true]]) assert.equal(stillOffered(menu, quote, "3", added), expected, added);
  assert.equal(stillOffered(menu + ". For payments press", quote, "3", " 3."), false);
  assert.equal(stillOffered("Press 1 for service. Press 3 for parts.", "Press 3 for parts", "3", " Press 3 for"), undefined);
  assert.equal(stillOffered("Press 1 for service. Press 3 for parts.", "Press 3 for parts", "3", " Press 3 for payments."), false);
  // Everything after the choice must be this menu, not only its first new option.
  for (const added of [" For sales press 4. Please hold. For billing press 9.", " Please hold. For parts press 3. For sales press 4.",
    " For sales press 4. For security reasons please hold while we transfer your call.", " For parts press 3 please hold. For sales press 4."]) {
    assert.equal(stillOffered(menu, quote, "3", added), undefined, added);
  }
  assert.equal(stillOffered(menu + ". " + menu, quote, "3", "0. For sales press 4."), false);
  const sales = "Press 1 for sales. Press 3 for parts.";
  for (const [added, expected] of [[" Press 4 for service, please hold while we transfer your call.", undefined],
    [" Press 4 for service", undefined], [" Press 4 for service. Press 5 for billing.", true], [" Press 4 for service. Hello", undefined],
    [" Press 4 for service only for dealers. Press 5 for billing.", true],
    [" Press 1 for sales.", true]]) assert.equal(stillOffered(sales, "Press 3 for parts", "3", added), expected, added);
  for (const [added, expected] of [[" only if you are a registered dealer. Press 4 for service.", undefined], [" Please hold. Press 4 for service.", undefined],
    [" Press 4 for service.", true], [". Press 4 for service.", true]]) {
    assert.equal(stillOffered(sales.slice(0, -1), "Press 3 for parts", "3", added), expected, added);
  }
  const keyFirst = "Press 1 for service. Press 3 for parts.";
  assert.equal(stillOffered(keyFirst, "Press 3 for parts", "3", " Press 4 for sales."), true);
  assert.equal(stillOffered(keyFirst, "Press 3 for parts", "3", " Please hold. Press 4 for sales."), undefined);
});

test("\"un\" is a key only after a French instruction", async () => {
  const { announcedKeys } = await import("../src/phone-menu.mjs");
  for (const [text, keys] of [["Pour les réservations, tapez un.", ["1"]], ["Tapez un numéro", []],
    ["Appuyez sur un bouton", []], ["Tapez un pour les groupes", ["1"]], ["Tapez un autre chiffre", []], ["Presione un número cualquiera", []], ["Prema un tasto qualsiasi", []], ["Prema uno", ["1"]]]) assert.deepEqual(announcedKeys(text), keys, text);
});

for (const [name, chunks] of [["a separator on its own", [" Für das Restaurant wählen Sie die", " ", "Drei.", " Für Taxis wählen Sie die Vier."]]]) test("a held key reads " + name, async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  let now = 4000;
  for (const chunk of chunks) r.hear(chunk, now += 50);
  for (let ms = 4300; ms <= 14000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, []);
});

test("new sound just before a held key is sent gets time for its words", async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  r.menu.audio(4900);
  await r.tick(5100);
  assert.deepEqual(r.frames, []);
  r.hear(" Hilton Berlin, guten Tag", 5700);
  for (let ms = 6000; ms <= 15000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, []);
});

test("new sound during the choice also waits when the option has a period", async t => {
  const r = await chosenDuringPause(t, berlin + ".", { ...berlinChoice, quote: berlinChoice.quote + "." });
  assert.deepEqual(r.frames, []);
  await r.tick(5100);
  assert.deepEqual(r.frames, ["3"]);
});

for (const [information, main, again] of [[true, "Welcome to the dealership. For parts, press 2."], [false, "Welcome to the dealership. For parts, press 2."],
  [false, "For parts, press 2"], [false, "Welcome to the dealership. For parts, press 2.", "For parts, press two."]]) test("going back to the earlier menu drops the choice: " + [information, main, again].join(" / "), async t => {
  const sub = "For tires, press 1. For brakes, press 3";
  const answer = Promise.withResolvers();
  let asked = 0;
  const r = replay(t, { mode: "auto", information, decide: x => x.humanOnly ? { action: "wait" }
    : x.transcript === main ? { action: "press", keys: "2", quote: main.slice(main.indexOf("For")), destination: "parts", inputMode: "keypad", route: "direct" }
      : asked++ ? { action: "wait" } : answer.promise });
  r.hear(main);
  await r.tick(2000);
  assert.deepEqual(r.frames, ["2"]);
  r.hear(sub, 3000);
  await r.tick(5000);
  r.hear(" " + (again ?? main), 5200);
  answer.resolve({ action: "press", keys: "3", quote: "For brakes, press 3", destination: "brakes", inputMode: "keypad", route: "direct" });
  for (let ms = 5500; ms <= 15000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, ["2"]);
});

for (const [name, words, pressed] of [["a greeting", " Hilton Berlin, guten Tag", false], ["no words", "", true]]) test("sound after another option of the menu gets time for its words: " + name, async t => {
  const answer = Promise.withResolvers();
  const r = replay(t, { mode: "auto", decide: x => x.humanOnly || r.requests.length > 1 ? { action: "wait" } : answer.promise });
  r.hear(berlin);
  await r.tick(2000);
  r.hear(". Für das Restaurant wählen Sie die Vier.", 3000);
  r.menu.audio(3800);
  t.mock.timers.setTime(3900);
  answer.resolve(berlinChoice);
  await r.tick(3900);
  assert.deepEqual(r.frames, []);
  if (words) r.hear(words, 4600);
  for (let ms = 4900; ms <= 15000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, pressed ? ["3"] : []);
});

test("a held key that was never sent stops counting as on its way", async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  assert.equal(r.menu.pressing, true);
  // No tick clears it, as after an early pickup.
  t.mock.timers.setTime(12000);
  assert.equal(r.menu.pressing, false);
  assert.deepEqual(r.frames, []);
});

test("a period on its own doesn't block a held key", async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  r.hear(".", 3700);
  for (let ms = 4000; ms <= 6500; ms += 200) await r.tick(ms);
  assert.deepEqual(r.frames, ["3"]);
});

test("an earlier menu is recognized by any of its options, also across the choice", async () => {
  const { returnsToMenu, newToMenu } = await import("../src/phone-menu.mjs");
  const main = "Welcome to the dealership. For sales, press 1. For parts, press 2.", sub = "For tires, press 1. For brakes, press 3.";
  assert.equal(returnsToMenu(main, sub, " For parts, press two."), true);
  assert.equal(returnsToMenu("Welcome to the dealership. Press 2 for parts.", "Press 1 for tires. Press 3 for brakes.", " Press 2 for parts."), true);
  // An option that both menus have doesn't tell which one is playing.
  assert.equal(newToMenu("For sales press 1. For parts press 2.", "For sales press 1. For brakes press 3.", " For sales press 1."), false);
  assert.equal(newToMenu("For sales press 1. For parts press 2.", "For sales press 1. For brakes press 3.", " For sales press 1. For brakes press 3."), true);
  assert.equal(returnsToMenu(main, sub + " For sales, press", " 1."), true);
  assert.equal(returnsToMenu(main, sub, " For rims, press 4."), false);
  assert.equal(returnsToMenu(main, sub + " For parts, press 2.", " For rims, press 4."), false);
});

test("a held key is sent when the next option ends, before the words after it", async t => {
  const r = await chosenDuringPause(t, berlin, berlinChoice);
  let now = 4000;
  for (const word of " Für das Restaurant wählen Sie die Vier. Für den Concierge".match(/\s*\S+/g)) r.hear(word, now += 50);
  await new Promise(setImmediate);
  await r.tick(4600);
  assert.deepEqual(r.frames, ["3"]);
});

for (const [name, words, pressed] of [["past another key", " Thank you for calling Acme. For service press 1.", true], ["only its greeting", " Thank you for calling", false]]) test("a menu heard twice goes on word for word: " + name, async t => {
  const pass = "Thank you for calling Acme. For service press 1. If you need parts press 3. ";
  const r = await chosenDuringPause(t, (pass + pass).trim(), { action: "press", keys: "3", quote: "If you need parts press 3.", destination: "parts", inputMode: "keypad", route: "direct" });
  r.hear(words, 4000);
  for (let ms = 4300; ms <= 15000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, pressed ? ["3"] : []);
});

test("an option that the earlier menu has too doesn't send a held key", async t => {
  const main = "For sales press 1. For parts press 2.", sub = "For sales press 1. For brakes press 3.";
  const answer = Promise.withResolvers();
  let asked = 0;
  const r = replay(t, { mode: "auto", decide: x => x.humanOnly ? { action: "wait" }
    : x.transcript === main ? { action: "press", keys: "2", quote: "For parts press 2.", destination: "parts", inputMode: "keypad", route: "direct" }
      : asked++ ? { action: "wait" } : answer.promise });
  r.hear(main);
  await r.tick(2000);
  r.hear(sub, 3000);
  await r.tick(5000);
  r.menu.audio(5200);
  answer.resolve({ action: "press", keys: "3", quote: "For brakes press 3.", destination: "brakes", inputMode: "keypad", route: "direct" });
  await r.tick(5300);
  r.hear(" For sales press 1.", 5600);
  r.hear(" For parts press 2.", 6600);
  for (let ms = 7000; ms <= 15000; ms += 500) await r.tick(ms);
  assert.deepEqual(r.frames, ["2"]);
});

// CFCU, 2026-12-31: key 1 was chosen on the first pass and held until the menu started over, because
// the other options are long and begin with "If".
for (const delay of [1500, 2200, 2600, 3300]) for (const pace of [270, 330, 400]) test(`CFCU: the next numbered option sends a held key on the first pass, check ${delay} ms, word ${pace} ms`, async t => {
  const quote = "To speak to a lending specialist about a loan application in process or to apply for a loan, please press one";
  const menu = "Thank you for calling the Credit Union. You have reached the Consumer Lending Department. " + quote + ". If you have a loan in process of funding and need to speak with a loan processor, press two. If you have an existing loan and need to speak with a loan servicing specialist, press three. Please note that all calls are recorded";
  // The menu reader took 1.5 to 3.3 seconds on the call.
  const waiting = [];
  const r = replay(t, { mode: "auto", decide: x => new Promise(resolve => waiting.push({ due: Date.now() + delay, resolve,
    result: x.humanOnly ? { action: "wait" } : x.preview ? { action: "menu", quote, inputMode: "keypad" }
      : x.transcript.includes(quote) ? { action: "press", keys: "1", quote, destination: "lending specialist about a loan application in process", inputMode: "keypad" }
        : { action: "incomplete" } })) });
  let now = 0, heard = "";
  for (const word of (menu + " " + menu).match(/\s*\S+/g)) {
    r.menu.audio(now += pace);
    r.hear(word, now);
    heard += word;
    await r.tick(now);
    for (const w of waiting.splice(0)) w.due <= now ? w.resolve(w.result) : waiting.push(w);
    await r.tick(now);
    if (r.frames.length) break;
  }
  assert.deepEqual(r.frames, ["1"]);
  assert.ok(heard.length < menu.length, "pressed at: " + heard.slice(-60) + " (" + heard.length + " of " + menu.length + ")");
});

test("a held key that goes out during the next check makes that check's answer stale", async t => {
  const answers = [];
  const r = replay(t, { mode: "auto", decide: x => x.humanOnly ? { action: "wait" } : new Promise(resolve => answers.push(resolve)) });
  r.hear(berlin);
  await r.tick(2000);
  r.menu.audio(3500);
  r.hear(" Für das Restaurant", 3600);
  answers[0](berlinChoice);
  await r.tick(3700);
  assert.deepEqual(r.frames, []);
  await r.tick(8800);
  r.menu.audio(8850);
  await r.tick(8900);
  assert.equal(answers.length, 2, "the next check is under way");
  r.hear(" wählen Sie die Vier.", 9000);
  await r.tick(9100);
  assert.deepEqual(r.frames, ["3"]);
  answers[1]({ action: "press", keys: "4", quote: "Für das Restaurant wählen Sie die Vier.", destination: "Restaurant", inputMode: "keypad" });
  for (let ms = 9200; ms <= 14000; ms += 400) await r.tick(ms);
  assert.deepEqual(r.frames, ["3"]);
});

test("an option with the next number shows that the menu is still playing, unless it qualifies or replaces the choice", async () => {
  const { stillOffered } = await import("../src/phone-menu.mjs");
  const quote = "To reach the parts desk press 1", menu = "Welcome. " + quote;
  for (const [added, expected] of [
    [". If you have an existing order and would like to know when it will be ready for you to collect, press 2.", true],
    [" If you have an order press two", true],
    [". If you have an order press 2. If you need a tow truck press 3.", true],
    [". If you have an order press 3.", undefined],
    [", unless you are a dealer, then press 2.", undefined], [" unless you are a dealer then press 2.", undefined],
    [". Correction, to reach the parts desk press 2.", undefined], [". Correction, to reach the parts desk dial 2.", undefined],
    [". Please hold while we transfer you. If you have an order press 2.", undefined],
    [". If you have an order press 2. Hello, this is Sam", undefined],
    [". If you have an order press 1.", false],
    [". If you would rather speak with the operator, press zero.", true], [". Correction, to reach the parts desk press 0.", undefined],
    [". Press 2 for orders.", true], [". Press 2 for orders", undefined], [". Press 3 for orders.", undefined],
    [". Press 2 if you have an existing order and would like to know when it will be ready for you to collect.", true],
    [". Press 2 for orders, please hold while we transfer you.", undefined],
    [". Press 2 to reach the parts desk.", undefined], [". Press 2 for orders. Hello, this is Sam", undefined],
  ]) assert.equal(stillOffered(menu, quote, "1", added), expected, added);
});

// Hilton San Francisco, MGM Grand and Fairmont: the choice came at the end of the menu, and the key
// waited until the first option had played again, up to 33 seconds.
test("a key held at the end of a menu goes out once the menu's opening is playing again", async t => {
  const { playsAgain } = await import("../src/phone-menu.mjs");
  const opening = "Thank you for calling the Harbor Hotel. Please listen to the following menu options to be directed to the department you are looking for.";
  const quote = "For any other inquiry, press 3", menu = opening + " For rooms, press 1. For events, press 2. " + quote + " or remain on the line.";
  const again = opening.split(" ");
  assert.equal(playsAgain(menu + " " + again.slice(0, 11).join(" "), quote), false);
  assert.equal(playsAgain(menu + " " + again.slice(0, 12).join(" "), quote), true);
  assert.equal(playsAgain(menu + " " + again.slice(0, 14).join(" "), quote), true);
  assert.equal(playsAgain(menu + " Thank you for calling the Harbor Hotel. This is Sam, how can I help you today", quote), false);
  assert.equal(playsAgain(menu + " " + opening + " Hello, this is Sam", quote), false);
  assert.equal(playsAgain(opening, quote), false);
  assert.equal(playsAgain(menu + " We are sorry, nobody is available to take your call at the moment today", "for any other inquiries, press 3"), false);
  // A transfer may lead to a menu that begins alike, and repeated words may be a condition.
  for (const transfer of [" Please hold while we transfer your call.", " Please hold while we transfer your call", " One moment.",
    " Please hold.", " For billing, press 4, please hold while we transfer your call.", " Press 4 for billing, please hold.", " For billing, press 4 Please hold."])
    assert.equal(playsAgain(menu + transfer + " " + opening, quote), false, transfer);
  assert.equal(playsAgain(opening + " For any other inquiry, press 3. One moment. " + opening, quote), false);
  assert.equal(playsAgain(opening + " For any other inquiry, press 3. One moment. " + opening, quote + "."), false);
  assert.equal(playsAgain((menu + " " + again.slice(0, 14).join(" ")).replaceAll(".", ""), quote), true, "no periods");
  const condition = "only if you already have a written referral from your own primary care doctor";
  assert.equal(playsAgain(opening + " For tests, press 1, " + condition + ". For appointments, press 3, " + condition, "For appointments, press 3"), false);
  assert.equal(playsAgain(opening + " For tests, press 1. For appointments, press 3. For billing, press 4 " + opening, "For appointments, press 3"), true);

  const keyFirst = opening + " Press 1 for rooms. Press 2 for events. Press 3 for any other inquiry", keyFirstQuote = "Press 3 for any other inquiry";
  assert.equal(playsAgain(keyFirst + " " + again.slice(0, 11).join(" "), keyFirstQuote), false);
  assert.equal(playsAgain(keyFirst + " " + again.slice(0, 12).join(" "), keyFirstQuote), true);

  for (const [name, words, pressed, start = menu, option = quote] of [
    ["the opening again", again.slice(0, 16), true],
    ["the opening again after a key-first option without a period", again.slice(0, 16), true, keyFirst, keyFirstQuote],
    ["a person", "Thank you for calling the Harbor Hotel. This is Sam, how can I help you today".split(" "), false],
    ["a transfer, then the same opening", ["Please hold while we transfer your call.", ...again.slice(0, 16)], false],
    ["a new use of the key, then the opening again", ["For payments, press 3.", ...again.slice(0, 16)], false],
  ]) await t.test(name, async t => {
    const r = await chosenDuringPause(t, start, { action: "press", keys: "3", quote: option, destination: "any other inquiry", inputMode: "keypad" },
      // The next check is still being answered, as in the calls.
      { later: new Promise(() => {}) });
    let now = 4000;
    for (const word of words) { r.menu.audio(now); r.hear(" " + word, now += 200); await r.tick(now); }
    assert.deepEqual(r.frames, pressed ? ["3"] : []);
  });
});
