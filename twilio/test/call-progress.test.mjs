import assert from "node:assert/strict";
import { test } from "node:test";
import { createCallProgress, judgeProgress, DEAD_LINE_MS } from "../src/call-progress.mjs";

const MINUTE = 60000;
const hold = " All agents are busy. Please stay on the line, or press 1 to leave a message.";

function setup(states) {
  const asked = [], checks = [];
  const progress = createCallProgress({
    connectedAt: 0, onCheck: c => checks.push(c),
    judge: async input => { asked.push(input); const s = states[Math.min(asked.length, states.length) - 1]; return typeof s === "function" ? s() : s; },
  });
  const tick = async (now, options) => {
    const reason = progress.tick(now, options);
    await new Promise(setImmediate);
    return reason;
  };
  return { progress, asked, checks, tick };
}

test("one stuck check never ends a call, two in a row do", async () => {
  const { progress, checks, tick } = setup(["stuck", "waiting", "stuck", "stuck"]);
  progress.hear(hold, 1000);
  assert.equal(await tick(2 * MINUTE), null);
  assert.equal(checks.length, 0);
  for (const minute of [3, 4, 5, 6]) assert.equal(await tick(minute * MINUTE), null);
  assert.deepEqual(checks.map(c => c.state), ["stuck", "waiting", "stuck", "stuck"]);
  assert.equal(await tick(6 * MINUTE + 500), null);
  assert.equal(await tick(6 * MINUTE + 3000), "hangup.no_progress");
});

test("a repeating passage is checked at once, and a queue message is let off", async () => {
  const { progress, asked, tick } = setup(["waiting", "stuck"]);
  progress.hear(hold + hold, 1000);
  assert.equal(await tick(40000, { loop: true }), null);
  assert.equal(asked[0].loop, true);
  assert.equal(progress.takeLoopCleared(), true);
  assert.equal(progress.takeLoopCleared(), false);
  // Asked again no sooner than a minute later, without holding up the menu reader.
  assert.equal(await tick(50000, { loop: true }), null);
  assert.equal(asked.length, 1);
  assert.equal(progress.takeLoopCleared(), true);
  assert.equal(await tick(100000, { loop: true }), null);
  await tick(100500, { loop: true });
  assert.equal(await tick(103000, { loop: true }), "hangup.phone_menu_loop");
});

for (const [words, ends] of [[" Hi, this is Andrew.", false], [" Hi", false], [" Please stay", false], [" All agents are busy. Please stay on the line", true]]) test("words heard during the deciding check, ends " + ends, async () => {
  let release;
  const { progress, checks, tick } = setup(["stuck", () => new Promise(r => { release = () => r("stuck"); }), "person"]);
  progress.hear(hold + hold, 1000);
  await tick(3 * MINUTE);
  await tick(4 * MINUTE);
  progress.hear(words, 4 * MINUTE + 500);
  release();
  await new Promise(setImmediate);
  await tick(4 * MINUTE + 1000);
  assert.equal(await tick(4 * MINUTE + 3500), ends ? "hangup.no_progress" : null);
  if (ends) return;
  assert.equal(checks[1].changed, true);
  await tick(4 * MINUTE + 10000);
  assert.equal(checks[2].state, "person");
});

test("new words just before the hang-up cancel it", async () => {
  const { progress, tick } = setup(["stuck", "stuck", "person"]);
  progress.hear(hold, 1000);
  await tick(3 * MINUTE);
  await tick(4 * MINUTE);
  await tick(4 * MINUTE + 500);
  progress.hear(" Reception, good morning.", 4 * MINUTE + 2000);
  for (let s = 3; s < 60; s++) assert.equal(await tick(4 * MINUTE + s * 1000), null);
});

test("a greeting after our own words or a key is new, even if one came there before", async () => {
  const line = " Please wait while I connect you to the front desk of the hotel.", greeting = " Hello, front desk.";
  for (const act of [p => p.say("One moment.", 50000), p => p.key("3", 50000)]) {
    const { progress, tick } = setup(["stuck", "stuck", "person"]);
    progress.hear(line, 1000);
    act(progress);
    progress.hear(greeting + line, 51000);
    await tick(3 * MINUTE);
    await tick(4 * MINUTE);
    await tick(4 * MINUTE + 500);
    progress.hear(greeting, 4 * MINUTE + 1000);
    assert.equal(await tick(4 * MINUTE + 4000), null);
  }
});

test("a voice assistant that keeps asking the same ends the call, though we answer each time", async t => {
  const long = " Sorry, I did not understand that. Please tell me in a few words what you are calling about.", short = " Sorry, I did not get that.";
  for (const [seconds, answer, words] of [[8, 2000, long], [11, 1000, long], [20, 3000, long], [5, 2000, short], [10, 1000, short]]) {
    const prompt = words.split(/(?= )/);
    let ask;
    const { progress, tick } = setup([() => new Promise(resolve => { ask = resolve; })]);
    let ended, due;
    for (let ms = 500; ms < 15 * MINUTE && !ended; ms += 500) {
      const at = ms % (seconds * 1000) / 500;
      if (at < 9) progress.hear(prompt.slice(at * 2, at * 2 + 2).join(""), ms);
      if (at === Math.min(11, seconds * 2 - 1)) progress.say("The hotel gym.", ms);
      const reason = await tick(ms);
      if (ask && due === undefined) due = ms + answer;
      if (ms >= due) { ask("stuck"); ask = due = undefined; await new Promise(setImmediate); }
      if (reason) ended = ms;
    }
    assert.ok(ended, `never ended with a prompt every ${seconds} s`);
  }
});

test("a person whose first words start like the recording is not cut off", async () => {
  const { progress, tick } = setup(["stuck", "stuck", "person"]);
  progress.hear(" Hello, you have reached the front desk. Please say what you need.", 1000);
  progress.say("The hotel gym.", 50000);
  await tick(3 * MINUTE);
  await tick(4 * MINUTE);
  await tick(4 * MINUTE + 500);
  progress.hear(" Hello", 4 * MINUTE + 1000);
  for (let s = 2; s < 60; s++) assert.equal(await tick(4 * MINUTE + s * 1000), null);
});

test("a person who says hello between two passes of a recording is not cut off", async () => {
  const { progress, tick } = setup(["stuck", "stuck", "person"]);
  progress.hear(" Hello, you have reached the front desk. Please say what you need.".repeat(3), 1000);
  await tick(3 * MINUTE);
  await tick(4 * MINUTE);
  await tick(4 * MINUTE + 500);
  progress.hear(" Hello", 4 * MINUTE + 1000);
  for (let s = 2; s < 60; s++) assert.equal(await tick(4 * MINUTE + s * 1000), null);
});

test("our own new answer is judged before the call ends", async () => {
  const { progress, asked, tick } = setup(["stuck"]);
  progress.hear("Sorry, how can I help?", 1000);
  await tick(3 * MINUTE);
  await tick(4 * MINUTE);
  await tick(4 * MINUTE + 500);
  progress.say("The hotel gym.", 4 * MINUTE + 1000);
  assert.equal(await tick(4 * MINUTE + 4000), null);
  assert.equal(asked.length, 2);
  await tick(4 * MINUTE + 11000);
  assert.match(asked[2].log, /US: The hotel gym\.$/);
  await tick(4 * MINUTE + 11500);
  assert.equal(await tick(4 * MINUTE + 14000), "hangup.no_progress");
});

test("a failed check between two stuck ones starts the count over", async () => {
  const { progress, checks, tick } = setup(["stuck", () => { throw Error("offline"); }, "stuck", "waiting"]);
  progress.hear(hold, 1000);
  for (let now = 3 * MINUTE; now <= 7 * MINUTE; now += 1000) assert.equal(await tick(now), null);
  assert.deepEqual(checks.slice(0, 3).map(c => c.state), ["stuck", "failed", "stuck"]);
});

test("a key pressed during a check keeps its own minute", async () => {
  let release;
  const { progress, asked, tick } = setup([() => new Promise(r => { release = () => r("stuck"); }), "moving"]);
  progress.hear(hold, 1000);
  await tick(3 * MINUTE);
  progress.key("2", 3 * MINUTE + 1000);
  release();
  await new Promise(setImmediate);
  await tick(3 * MINUTE + 30000);
  assert.equal(asked.length, 1);
  await tick(4 * MINUTE + 1000);
  assert.equal(asked.length, 2);
});

test("a key starts the count over", async () => {
  const { progress, asked, tick } = setup(["stuck"]);
  progress.hear(hold, 1000);
  await tick(3 * MINUTE);
  progress.key("3", 3.5 * MINUTE);
  await tick(4 * MINUTE);
  assert.equal(asked.length, 1);
  assert.equal(await tick(4.5 * MINUTE), null);
  assert.match(asked[1].log, /\[we pressed 3\]/);
  assert.equal(await tick(5 * MINUTE), null);
});

test("a key on its way out holds the hang-up until it is sent or fails", async () => {
  for (const sent of [true, false]) {
    const { progress, tick } = setup(["stuck"]);
    progress.hear(hold, 1000);
    await tick(3 * MINUTE);
    await tick(4 * MINUTE);
    assert.equal(await tick(4 * MINUTE + 500), null);
    assert.equal(await tick(4 * MINUTE + 3500, { pressing: true }), null);
    if (sent) progress.key("3", 4 * MINUTE + 3600);
    assert.equal(await tick(4 * MINUTE + 4000), sent ? null : "hangup.no_progress");
  }
});

test("failed checks never end a call and are retried", async () => {
  const { progress, checks, tick } = setup([() => { throw Error("offline"); }]);
  progress.hear(hold, 1000);
  for (let now = 3 * MINUTE; now < 9 * MINUTE; now += 1000) assert.equal(await tick(now), null);
  assert.ok(checks.length > 30);
  assert.ok(checks.every(c => c.state === "failed"));
});

test("only a line with no sound at all counts as dead, and only while audio arrives", async () => {
  for (const [frames, audible, ends] of [[true, false, true], [true, true, false], [false, false, false]]) {
    const { progress, tick } = setup(["unclear"]);
    let reason;
    for (let now = 0; now <= DEAD_LINE_MS + 5000 && !reason; now += 1000) {
      if (frames) progress.frame(now, audible);
      reason = await tick(now);
    }
    assert.equal(reason ?? null, ends ? "hangup.dead_line" : null);
  }
});

test("the log given to the model names speakers, keys and pauses", async () => {
  const { progress, asked, tick } = setup(["waiting"]);
  progress.hear("For the operator,", 1000);
  progress.hear(" press nine.", 1500);
  progress.key("9", 2000);
  progress.hear("Please hold.", 30000);
  progress.say("Hi, does", 31000);
  progress.say(" your gym", 31100);
  await tick(3 * MINUTE);
  assert.equal(asked[0].log, "OTHER: For the operator, press nine.\n[we pressed 9]\n[29 seconds without words]\nOTHER: Please hold.\nUS: Hi, does your gym");
  assert.equal(asked[0].secondsSinceWords, 149);
});

test("an answer outside the known states is a failure", async () => {
  const reply = state => ({ apiKey: "x", model: "m", fetchImpl: async () => ({ ok: true, json: async () => ({ output_text: JSON.stringify({ state }) }) }) });
  assert.equal(await judgeProgress({ log: "" }, reply("waiting")), "waiting");
  await assert.rejects(judgeProgress({ log: "" }, reply("hang up")));
});
