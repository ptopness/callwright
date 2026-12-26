import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mulawRms } from "../src/audio.mjs";
import { scenarios } from "../practice-line/scenarios.mjs";
import { createLocalLine, toMulaw } from "../practice-line/local-line.mjs";

process.env.OPENAI_API_KEY = "offline";
const { GPTLiveProvider } = await import("twilio-agent-connect");
const { createPracticePhone, isolate, practiceJob } = await import("../practice-line/local-call.mjs");
isolate(mkdtempSync(path.join(tmpdir(), "practice-")));
const { buildBrief } = await import("../src/brief.mjs");

test("mu-law conversion keeps the level of a tone", () => {
  const pcm = Buffer.alloc(24000 * 2 / 10);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 300 * i / 24000)), i * 2);
  const level = mulawRms(toMulaw(pcm, 24000).toString("base64"));
  assert.ok(Math.abs(level - 8000 / Math.SQRT2) < 300, String(level));
  assert.equal(mulawRms(toMulaw(Buffer.alloc(480), 24000).toString("base64")), 0);
});

test("a practice call that speaks is an information inquiry", () => {
  assert.equal(buildBrief(practiceJob(scenarios["person-after-menu"])).information, true);
});

function fakeLine(t, steps, options) {
  const sent = [], socket = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, close() {}, send: data => sent.push(JSON.parse(data)) });
  let summary;
  const line = createLocalLine({ scenario: { start: "first", steps }, clip: () => Buffer.alloc(80, 0x20), socket, callSid: "CA1", streamSid: "MZ1", onEnd: s => { summary = s; }, ...options });
  t.after(() => line.hangUp());
  return { sent, tell: message => socket.emit("message", JSON.stringify(message)), summary: () => summary,
    marks: () => sent.filter(m => m.event === "mark").map(m => m.mark.name), end: () => { line.hangUp(); return summary; } };
}
const speech = seconds => ({ event: "media", media: { payload: Buffer.alloc(8000 * seconds, 0x20).toString("base64") } });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("clearing the line drops unsent keys and speech, and returns marks at once", async t => {
  const line = fakeLine(t, { first: { play: ["Hello."], keys: { 1: "second" }, wait: 5, then: "first" }, second: { play: ["Two."], keys: {}, wait: 5, then: "first" } });
  line.tell(speech(0.3));
  line.tell({ event: "dtmf", dtmf: { digits: "1" } });
  line.tell({ event: "mark", mark: { name: "sent" } });
  await pause(50);
  assert.deepEqual(line.marks(), []);
  line.tell({ event: "clear" });
  assert.deepEqual(line.marks(), ["sent"]);
  await pause(900);
  assert.deepEqual(line.marks(), ["sent"]);
  assert.deepEqual(line.end().log.map(e => e.step), ["first"]);
});

test("a key still works after a clear", async t => {
  const line = fakeLine(t, { first: { play: ["Hello."], keys: { 1: "second" }, wait: 5, then: "first" }, second: { play: ["Two."], keys: {}, wait: 5, then: "first" } });
  line.tell(speech(5));
  line.tell({ event: "clear" });
  line.tell({ event: "dtmf", dtmf: { digits: "1" } });
  await pause(600);
  assert.deepEqual(line.end().log.map(e => e.step), ["first", "second"]);
});

test("speech that never played is not a reply", async t => {
  const line = fakeLine(t, { first: { play: ["Who is this?"], reply: true, then: "second" }, second: { play: ["Thanks."], keys: {}, wait: 5, then: "first" } });
  line.tell({ event: "media", media: { payload: Buffer.alloc(8000, 0xff).toString("base64") } });
  line.tell(speech(1));
  await pause(500);
  line.tell({ event: "clear" });
  await pause(3500);
  assert.deepEqual(line.end().log.map(e => e.step), ["first"]);
});

test("a key the line ignores does not look like a new step", async t => {
  const seen = new Set();
  const line = fakeLine(t, { first: { play: ["Please hold while we connect you."], then: "first" } }, { clip: () => Buffer.alloc(8000 * 3, 0x20), onWords: (_, entry) => seen.add(entry) });
  await pause(600);
  line.tell({ event: "dtmf", dtmf: { digits: "1" } });
  await pause(800);
  assert.equal(line.end().log.at(-1).ignored, "1");
  assert.deepEqual([...seen], [1]);
});

test("a reply during a long greeting moves the line on", async t => {
  const steps = { first: { play: ["Who is this?"], reply: true, then: "second" }, second: { play: ["Thanks."], keys: {}, wait: 5, then: "first" } };
  const line = fakeLine(t, steps, { clip: () => Buffer.alloc(8000 * 6, 0x20) });
  line.tell(speech(0.3));
  await pause(2000);
  assert.deepEqual(line.end().log.map(e => e.step), ["first", "second"]);
});

test("speech still playing when a reply step starts counts there", async t => {
  const steps = { first: { play: ["Hold on."], then: "second" }, second: { play: ["Who is this?"], reply: true, silence: "quiet", then: "third" },
    third: { play: ["Thanks."], keys: {}, wait: 5, then: "first" }, quiet: { play: ["Bye."], keys: {}, wait: 5, then: "first" } };
  const line = fakeLine(t, steps);
  line.tell(speech(1));
  await pause(3000);
  assert.deepEqual(line.end().log.map(e => e.step), ["first", "second", "third"]);
});

test("the line hangs up at the time limit asked of Twilio", async t => {
  const line = fakeLine(t, { first: { play: ["Hello."], keys: {}, wait: 5, then: "first" } }, { timeLimit: 0.3 });
  await pause(500);
  assert.equal(line.summary().endedBy, "time limit");
  assert.equal(line.sent.at(-1).event, "stop");
});

// The real provider runs over a real local socket. Only OpenAI is a stand-in:
// it "hears" each word as the line plays it, and always reads the menu correctly.
test("a silent call hears the line, presses its key and brings back the answer", { timeout: 40000 }, async t => {
  const scenario = {
    business: "Millbrook Public Library", goal: "Get the library's regular opening hours.", mode: "navigate", start: "menu",
    steps: {
      menu: { play: ["To renew an item, press one. For our regular hours, press two."], keys: { 2: "hours" }, wait: 5, then: "menu" },
      hours: { play: ["We are open Monday through Friday, nine to five.", { pause: 1 }], then: "menu" },
    },
  };
  let model, audioIn = 0, heard = "", heardFrom;
  t.mock.method(GPTLiveProvider.prototype, "openModelSocket", async () => {
    model = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, close() { this.readyState = 3; this.emit("close"); },
      send(data) {
        const { type } = JSON.parse(data);
        const reply = event => setImmediate(() => this.emit("message", Buffer.from(JSON.stringify(event))));
        if (type === "session.start") reply({ type: "session.started", session: { id: "live" } });
        if (type === "session.close") reply({ type: "session.closed", session: { id: "live" } });
        if (type === "session.input_audio.append") audioIn++;
      },
    });
    return model;
  });
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const { phase, segments, tones = [] } = JSON.parse(JSON.parse(body).input[1].content);
    if (phase === "final") return { ok: true, json: async () => ({ output_text: JSON.stringify({ change: "none", answer: "", evidence: 0 }) }) };
    const said = segments.find(s => /press two/.test(s.text) || /two\./.test(s.text));
    const facts = segments.find(s => /to five/.test(s.text) || /five\./.test(s.text));
    const read = { scene: facts ? "recording" : "menu", transition: tones.length ? "new" : "initial", progress: facts ? "complete" : "missing",
      answer: facts ? "Monday to Friday, 9 to 5" : "", evidence: facts?.id ?? 0, access: "public", action: "wait", offer: 0, route: "", key: "" };
    if (said && !tones.length) Object.assign(read, { action: "press", offer: said.id, route: "regular hours", key: "2" });
    return { ok: true, json: async () => ({ output_text: JSON.stringify(read) }) };
  });
  const phone = await createPracticePhone({
    clip: item => Buffer.alloc((item.text ?? item).length * 8 * 35, 0x20),
    onWords(text, step) {
      if (step !== heardFrom) { heardFrom = step; heard = ""; }
      const delta = text.slice(heard.length);
      if (!delta || !model) return;
      heard = text;
      model.emit("message", Buffer.from(JSON.stringify({ type: "session.input_transcript.delta", delta })));
    },
  });
  t.after(() => phone.close());
  const { line, outcome } = await phone.run(scenario);
  assert.equal(line.log.filter(e => e.digit).map(e => e.digit).join(""), "2");
  assert.equal(line.endedBy, "callwright");
  assert.equal(outcome.outcome.status, "completed");
  assert.equal(outcome.analysis.recorded_answer, "Monday to Friday, 9 to 5");
  assert.ok(outcome.navigation_digits[0].playback_ms >= 380);
  assert.ok(audioIn > 100, `${audioIn} audio frames`);
  assert.match(outcome.transcript[0].text, /press two\..*nine to five/);
});
