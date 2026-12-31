import assert from "node:assert/strict";
import test from "node:test";
import { createRecordedAnswer } from "../src/recorded-answer.mjs";
import { createMenuInspection } from "../src/menu-inspection.mjs";

const hours = "Our office is open Monday through Friday from nine to five. ";
const more = "We are closed on weekends and on all public holidays. ";
const complete = (evidence, scene = "recording") => ({ scene, action: "wait", progress: "complete", answer: "Monday to Friday, 9 to 5.", evidence });
const open = { scene: "recording", action: "wait", progress: "partial", answer: "", evidence: 0 };
const settle = () => new Promise(setImmediate);

function reader(replies, limit) {
  const asked = [], reasons = [];
  const recorded = createRecordedAnswer({ goal: "Hours?", limit, onDecision: (_, d) => reasons.push(d.reason),
    ask: async ({ silentNavigation }) => {
      asked.push(silentNavigation);
      const reply = replies[Math.min(asked.length, replies.length) - 1];
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(silentNavigation) : reply;
    } });
  return { recorded, asked, reasons, async tick(now, playing = true) { recorded.tick(now, playing); await settle(); } };
}

test("a recorded answer needs two agreeing reads", async () => {
  const r = reader([complete(1)]);
  r.recorded.hear(hours, 4000);
  await r.tick(4000);
  assert.deepEqual(r.reasons, ["provisional"]);
  assert.equal(r.recorded.answer, undefined);
  await r.tick(4500); // No new words and no pause yet.
  assert.equal(r.asked.length, 1);
  await r.tick(5300);
  assert.equal(r.recorded.answer, "Monday to Friday, 9 to 5.");
  await r.tick(9000);
  assert.equal(r.asked.length, 2);
  assert.equal(r.asked[0].phase, "confirm");
});

test("a second read that disagrees or fails starts over", async () => {
  for (const second of [open, new Error("slow"), complete(1, "person"), complete(9), { ...complete(1), answer: " " }]) {
    const r = reader([complete(1), second, complete(1)]);
    r.recorded.hear(hours, 4000);
    await r.tick(4000);
    r.recorded.hear(more, 4500);
    await r.tick(4500);
    assert.equal(r.recorded.answer, undefined);
    assert.equal(r.reasons.length, 2);
  }
});

test("nothing is read while a person or a conversation has the call", async () => {
  const r = reader([complete(1)]);
  r.recorded.hear(hours, 4000);
  await r.tick(4000, false);
  assert.equal(r.asked.length, 0);
  // A person who arrives during a read discards it.
  r.recorded.tick(4000, true);
  r.recorded.reset();
  await settle();
  assert.deepEqual(r.reasons, []);
  assert.equal(r.recorded.answer, undefined);
});

test("a repeating hold message is read once more when it starts over, and reads are capped", async () => {
  const r = reader([open]);
  for (let i = 0; i < 20; i++) {
    r.recorded.hear(hours, 4000 + i * 5000);
    await r.tick(4000 + i * 5000);
    await r.tick(6000 + i * 5000);
  }
  assert.equal(r.asked.length, 2);
  const capped = reader([open], 2);
  for (let i = 0; i < 5; i++) {
    capped.recorded.hear(`Notice number ${i} is about a different department and its own hours. `, 4000 + i * 5000);
    await capped.tick(4000 + i * 5000);
  }
  assert.equal(capped.asked.length, 2);
});

function automatic(t, { menu: action = "wait", inputMode, finishOnAnswer = true, onHuman } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const asked = [];
  const socket = { OPEN: 1, readyState: 1, send(_, cb) { cb(); } };
  const provider = { getWebSocket: () => socket, modelSend() {}, twilioSend() {} };
  const menu = createMenuInspection({ call: { connectedAt: 1, callSid: "a", onHuman }, isActive: () => true, mode: "auto",
    objective: "Hours?", finishOnAnswer, onTone() {}, onDecision() {},
    decide: async input => {
      if (!input.silentNavigation) return { action, quote: input.transcript, inputMode };
      asked.push(input);
      return complete(input.silentNavigation.segments.length);
    } });
  return { asked, menu, async run() {
    let reason;
    for (let now = 1000; now <= 20000; now += 500) {
      t.mock.timers.setTime(now);
      if (now === 1000) menu.transcript(now, provider, "s", hours);
      if (now === 4000) menu.transcript(now, provider, "s", more);
      reason ??= menu.tick(now);
      await settle();
    }
    return reason;
  } };
}

test("an automatic call finishes on a recording that gives the answer", async t => {
  const r = automatic(t);
  assert.equal(await r.run(), "hangup.recorded_answer");
  assert.equal(r.menu.recordedAnswer.answer, "Monday to Friday, 9 to 5.");
});

for (const [name, options] of [
  ["a person answered", { menu: "human" }],
  ["the call must connect the owner to a person", { onHuman() {} }],
  ["the goal needs a person, such as a booking", { finishOnAnswer: false }],
]) test("an automatic call does not finish on a recording when " + name, async t => {
  const r = automatic(t, options);
  assert.notEqual(await r.run(), "hangup.recorded_answer");
  assert.equal(r.menu.recordedAnswer, undefined);
});
