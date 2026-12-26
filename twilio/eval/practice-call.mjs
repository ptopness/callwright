// Practice calls against the real models, with no phone call. See
// ../practice-line/README.md. Needs OPENAI_API_KEY and spends money on each run.
//
//   node twilio/eval/practice-call.mjs records-closed --runs 3
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { scenarios } from "../practice-line/scenarios.mjs";
import { toMulaw } from "../practice-line/local-line.mjs";
import { createPracticePhone } from "../practice-line/local-call.mjs";

const { values: args, positionals } = parseArgs({ allowPositionals: true, options: {
  runs: { type: "string", default: "1" }, out: { type: "string", default: "results/practice" }, verbose: { type: "boolean" },
  script: { type: "boolean" }, // hear the script itself, so the live model is not needed
  stall: { type: "string" },   // <step>:<count>, checks that get no answer from that step on
} });
const names = positionals.length ? positionals : Object.keys(scenarios);
for (const name of names) if (!Object.hasOwn(scenarios, name)) throw new Error(`Unknown scenario "${name}". Choose from: ${Object.keys(scenarios).join(", ")}`);
const runs = Number(args.runs);
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a whole number of at least 1.");
const [, stallStep, stallCount] = args.stall?.match(/^(\w+):([1-9]\d*)$/) ?? [];
if (args.stall && !(stallCount && names.every(name => Object.hasOwn(scenarios[name].steps, stallStep)))) throw new Error("--stall takes a step of the scenario and a count, such as requester:3.");
if (args.script && names.some(name => scenarios[name].mode !== "navigate")) throw new Error("--script only suits silent scenarios, because nothing would speak.");
if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY first.");

// With --script, a stand-in for the live model passes on each word shortly after
// it plays, as a live transcript would. The text model that decides is still real.
const TRANSCRIPT_DELAY_MS = 500;
let ears, heard = "", heardStep;
const hear = (socket, event) => socket.readyState === 1 && socket.emit("message", Buffer.from(JSON.stringify(event)));
function passOn(text, entry) {
  if (entry !== heardStep) { heardStep = entry; heard = ""; }
  const delta = text.slice(heard.length), socket = ears;
  if (!delta || !socket) return;
  if (!heard) setTimeout(() => hear(socket, { type: "session.input_transcript.delta", delta: " " }), TRANSCRIPT_DELAY_MS);
  heard = text;
  setTimeout(() => hear(socket, { type: "session.input_transcript.delta", delta }), TRANSCRIPT_DELAY_MS);
}

// Agent Connect opens its own socket, which ignores HTTPS_PROXY.
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
if (args.script) {
  const { GPTLiveProvider } = await import("twilio-agent-connect");
  GPTLiveProvider.prototype.openModelSocket = async () => {
    heard = "";
    const socket = ears = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1,
      close() { this.readyState = 3; this.emit("close"); },
      send(data) {
        const type = { "session.start": "session.started", "session.close": "session.closed" }[JSON.parse(data).type];
        if (type) setImmediate(() => hear(socket, { type, session: { id: "script" } }));
      } });
    return socket;
  };
} else if (proxy) {
  const require = createRequire(import.meta.url);
  const WebSocket = require("ws"), { HttpsProxyAgent } = require("https-proxy-agent");
  const { GPTLiveProvider } = await import("twilio-agent-connect");
  GPTLiveProvider.prototype.openModelSocket = (url, headers) => new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers, agent: new HttpsProxyAgent(proxy) });
    socket.once("open", () => { socket.off("error", reject); socket.on("error", () => {}); resolve(socket); });
    socket.once("error", reject);
  });
}

// Count what the text model reads and writes. The live model is billed by time.
const usage = { requests: 0, input: 0, cached: 0, output: 0 };
const realFetch = globalThis.fetch;
let stalls = 0;
globalThis.fetch = async (...request) => {
  if (stalls > 0 && String(request[0]).endsWith("/v1/responses")) {
    stalls--;
    const signal = request[1]?.signal;
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }
  const response = await realFetch(...request);
  if (String(request[0]).endsWith("/v1/responses") && response.ok) {
    void response.clone().json().then(({ usage: u }) => {
      usage.requests++;
      usage.input += u?.input_tokens ?? 0;
      usage.cached += u?.input_tokens_details?.cached_tokens ?? 0;
      usage.output += u?.output_tokens ?? 0;
    }).catch(() => {});
  }
  return response;
};

// Each phrase is generated once and kept, so every run hears the same recording.
const SPEECH_MODEL = process.env.CALLWRIGHT_PRACTICE_TTS_MODEL || "gpt-4o-mini-tts";
const VOICES = { "Polly.Lupe": "coral", "Polly.Matthew": "onyx", "Polly.Ruth-Neural": "nova" };
const audioDir = path.resolve(args.out, "audio");
mkdirSync(audioDir, { recursive: true });
const clips = new Map();
const clipKey = item => createHash("sha256").update(JSON.stringify([SPEECH_MODEL, item.voice, item.text ?? item])).digest("hex").slice(0, 24);

async function record(item) {
  const key = clipKey(item), file = path.join(audioDir, `${key}.ulaw`);
  if (!existsSync(file)) {
    const response = await realFetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: SPEECH_MODEL, voice: VOICES[item.voice] ?? "alloy", input: item.text ?? item, response_format: "pcm" }),
    });
    if (!response.ok) throw new Error(`Speech HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    writeFileSync(file, toMulaw(Buffer.from(await response.arrayBuffer()), 24000));
  }
  clips.set(key, readFileSync(file));
}
for (const name of names) for (const step of Object.values(scenarios[name].steps)) {
  for (const item of step.play) if (item.text || typeof item === "string") await record(item);
}

let stalled = false;
// Call ids start again in every run of this script, so each run keeps its files apart.
const sessionDir = path.resolve(args.out, `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
mkdirSync(sessionDir);
const phone = await createPracticePhone({ resultsDir: sessionDir, clip: item => clips.get(clipKey(item)), log: args.verbose ? console.error : undefined,
  onWords: (text, entry, step) => {
    if (args.script) passOn(text, entry);
    if (step === stallStep && !stalled) { stalled = true; stalls = Number(stallCount); }
  } });
for (const name of names) for (let run = 1; run <= runs; run++) {
  const before = { ...usage };
  stalled = false;
  stalls = 0;
  const { line, outcome, record: saved } = await phone.run(scenarios[name]);
  const keys = line.log.map(e => e.digit).filter(Boolean).join("");
  const result = {
    scenario: name, run, stall: args.stall, ears: args.script ? "script" : "live model", expected: scenarios[name].expect, keys, keysMatch: scenarios[name].expect.keys.includes(keys),
    outcome: outcome.outcome, answer: outcome.analysis?.recorded_answer ?? outcome.analysis,
    line, textModel: Object.fromEntries(Object.entries(usage).map(([k, v]) => [k, v - before[k]])),
  };
  const file = path.join(sessionDir, `${name}-${run}.json`);
  writeFileSync(file, JSON.stringify({ ...result, record: saved }, null, 2));
  console.log(JSON.stringify({ ...result, file }, null, 2));
}
await phone.close();
process.exit(0);
