import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mulawRms } from "../src/audio.mjs";
import { toMulaw } from "../practice-line/local-line.mjs";

process.env.OPENAI_API_KEY = "offline";
const { GPTLiveProvider } = await import("twilio-agent-connect");
const { createPracticePhone } = await import("../practice-line/local-call.mjs");

test("mu-law conversion keeps the level of a tone", () => {
  const pcm = Buffer.alloc(24000 * 2 / 10);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 300 * i / 24000)), i * 2);
  const level = mulawRms(toMulaw(pcm, 24000).toString("base64"));
  assert.ok(Math.abs(level - 8000 / Math.SQRT2) < 300, String(level));
  assert.equal(mulawRms(toMulaw(Buffer.alloc(480), 24000).toString("base64")), 0);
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
