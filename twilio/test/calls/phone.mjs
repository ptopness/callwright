// Runs one saved call through the real provider: same prompts, timers, menu code
// and Twilio messages as a live call. Only the phone line, the voice model and
// the text model are stand-ins, and time is pretend. Nothing touches the network.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installClock } from "./clock.mjs";
import { createLine } from "./line.mjs";
import { createReader } from "./reader.mjs";
import { createVoice } from "./voice.mjs";

const FROM = "+15550002222", OWNER = "+15550003333";
export const BUSINESS = "+15550001111";

// Set before config.mjs loads, so nobody's own settings reach a saved call.
function isolate() {
  const dir = mkdtempSync(path.join(tmpdir(), "saved-calls-"));
  for (const file of ["config.json", "scenario-profiles.json"]) writeFileSync(path.join(dir, file), "{}");
  for (const key of Object.keys(process.env)) if (/^(CALLWRIGHT_|TWILIO_|TAC_|OPENAI_|DATA_DIR$)/.test(key) && key !== "CALLWRIGHT_SRC") delete process.env[key];
  Object.assign(process.env, {
    OPENAI_API_KEY: "offline", TWILIO_ACCOUNT_SID: "AC" + "a".repeat(32), TWILIO_AUTH_TOKEN: "offline",
    TWILIO_API_KEY: "SK" + "b".repeat(32), TWILIO_API_KEY_SID: "SK" + "b".repeat(32),
    TWILIO_API_SECRET: "offline", TWILIO_API_KEY_SECRET: "offline",
    TWILIO_PHONE_NUMBER: FROM, TWILIO_PHONE_NUMBERS: FROM, TWILIO_CALL_FROM: FROM, TWILIO_EXTRA_NUMBERS: "",
    TWILIO_VOICE_PUBLIC_DOMAIN: "saved-calls.invalid", TAC_ANALYTICS_DISABLED: "true",
    // The settings the live app runs with (twilio/fly.toml).
    CALLWRIGHT_DISCLOSURE: "on_request", CALLWRIGHT_SILENT_IVR_V2: "1", CALLWRIGHT_RECORD_STOP_RULES: "1",
    CALLWRIGHT_DATA_DIR: dir, CALLWRIGHT_RESULTS_DIR: dir,
    CALLWRIGHT_ALLOWED_NUMBERS: [BUSINESS, OWNER].join(","),
  });
}

// CALLWRIGHT_SRC points at another checkout's twilio/src, to try the same calls on older code.
const src = file => pathToFileURL(path.resolve(process.env.CALLWRIGHT_SRC ?? path.join(import.meta.dirname, "../../src"), file)).href;

// The copy of a package that this code uses. Another checkout can have its own,
// and stand-ins placed on the wrong copy would let the call reach the network.
const packaged = name => createRequire(src("provider.mjs")).resolve(name);

// The last guard: a saved call that gets past the stand-ins fails instead of
// reaching a real service, which could cost money.
let reached;
function blockNetwork() {
  Socket.prototype.connect = function (...args) {
    const [to] = args.flat();
    reached ??= new Error(`a saved call tried to reach the network: ${to?.host ?? to?.path ?? to}`);
    process.nextTick(() => this.destroy(reached));
    return this;
  };
}

// Code from before #131 knows recordings_only as a menu mode.
function forThisCode(job) {
  const { recordings_only, ...details } = job.scenario_details;
  if (!recordings_only || readFileSync(new URL(src("brief.mjs")), "utf8").includes("recordings_only")) return job;
  return { ...job, scenario_details: { ...details, phone_menu_mode: "navigate" } };
}

let loaded;
async function load() {
  isolate();
  blockNetwork();
  // Nobody's .env either: the app reads it as it loads.
  const { default: dotenv } = await import(pathToFileURL(packaged("dotenv")).href);
  dotenv.config = () => ({ parsed: {} });
  const sdk = await import(pathToFileURL(packaged("twilio-agent-connect")).href);
  const { config } = await import(src("config.mjs"));
  const { createGptLiveProvider } = await import(src("provider.mjs"));
  const { toOutcome } = await import(src("mcp.mjs"));
  return { sdk, config, createGptLiveProvider, toOutcome };
}

let calls = 0;
const LIMIT_MS = 20 * 60000;

// Checks run on their own clock, so where a word falls between two of them can
// decide a call. Each take answers the phone a little later and shifts how long
// the checks last.
export const TAKES = [0, 1, 2, 3, 4];
const TAKE_MS = 1100;

export async function replay(script, job, take = 0) {
  const { sdk, config, createGptLiveProvider, toOutcome } = await (loaded ??= load());
  const { GPTLiveProvider, VoiceChannel } = sdk;
  // Each provider wraps the SDK's methods. Put the originals back afterwards.
  const originals = [GPTLiveProvider, VoiceChannel].map(({ prototype }) => [prototype, Object.getOwnPropertyDescriptors(prototype)]);
  const realFetch = globalThis.fetch;
  const callSid = "CA" + String(++calls).padStart(32, "0");
  const clock = installClock(Date.parse("2026-12-31T15:00:00Z") + calls * 86400000);
  const instructions = [], requests = [], dials = [];
  let line, voice, channel, record, ended, fault, read;
  reached = undefined;

  try {
    const client = {
      calls: Object.assign(sid => ({
        update: async change => { if (sid === callSid && change.status === "completed") line?.hangUp(); return { status: change.status ?? "in-progress" }; },
        transcriptions: { create: async () => ({ sid: "GT" + "0".repeat(32) }) },
      }), {
        create: async params => { dials.push({ at: clock.now(), params }); return { sid: dials.length === 1 ? callSid : "CA" + "f".repeat(32) }; },
      }),
      conferences: Object.assign(() => ({ update: async () => ({}), participants: () => ({ update: async () => ({}), remove: async () => true }) }), { list: async () => [] }),
      messages: { create: async () => ({ sid: "SM" + "0".repeat(32) }) },
    };
    VoiceChannel.prototype.getTwilioClient = VoiceChannel.prototype.getTwilioClientInternal = function () { channel = this; return client; };
    GPTLiveProvider.prototype.openModelSocket = async () => voice.socket;

    // In place before the provider exists, because parts of it keep the fetch they start with.
    globalThis.fetch = async (...args) => {
      try {
        if (!read) throw new Error(`a saved call made a request before it began: ${args[0]}`);
        return await read(...args);
      } catch (error) { if (!/abort|timeout/i.test(error.name + error.message)) fault ??= error; throw error; }
    };

    const owner = script.connect ? { handoffTarget: OWNER, handoffNumber: OWNER, handoffScreenFirst: true, principalName: "Alex", outboundName: "Alex Example" } : {};
    const provider = await createGptLiveProvider({ ...config, port: 0, ...owner }, {
      log: () => {}, checkVoice: async () => {}, onCallFinished: r => { record = r; },
    });
    if (script.connect) await provider.realtimeHandoff.attach(provider.fastify);

    await provider.placeCall({ job: forThisCode(job), dialTo: BUSINESS, placedBy: "saved-calls", ...(script.speak && { speak: script.speak }), ...(script.connect && { hybrid: true }) });
    const { twiml, timeLimit } = dials[0].params;
    voice = createVoice({ script, clock, log: instructions });
    line = createLine({
      script, clock, callSid, timeLimit, pickupMs: take * TAKE_MS, word: id => voice.word(id),
      customParameters: Object.fromEntries([...twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"/g)].map(m => [m[1], m[2]])),
      onWords: delta => voice.socket.receive({ type: "session.input_transcript.delta", delta }),
      onTurn: turn => voice.onTurn(turn),
      onStep: visit => voice.overRecording(visit),
      onEnd: result => {
        ended = result;
        voice.close();
        setTimeout(() => channel.onCallStatusHandler?.({ callSid, callStatus: "completed" }), 300);
      },
    });
    read = createReader({ script, line, clock, requests, take });
    channel.handleWebSocketConnection(line.socket);
    line.start();
    for (const { at, answeredBy } of script.carrier ?? []) setTimeout(() => {
      channel.onAmdHandler?.({ callSid, answeredBy, isMachine: answeredBy.startsWith("machine") });
    }, at * 1000);
    const finished = await clock.run(() => record, LIMIT_MS);
    if (fault ?? reached) throw fault ?? reached;
    if (!finished) throw new Error("the call never ended");
    void provider.fastify.close();
    return { record, outcome: toOutcome(record), line, ended, instructions, requests, dials, seconds: Math.round((ended.at - line.startedAt) / 100) / 10 };
  } finally {
    clock.restore();
    globalThis.fetch = realFetch;
    for (const [prototype, descriptors] of originals) {
      for (const key of Object.getOwnPropertyNames(prototype)) if (!(key in descriptors)) delete prototype[key];
      Object.defineProperties(prototype, descriptors);
    }
  }
}
