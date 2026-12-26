// Runs one scenario through the real Callwright provider with Twilio replaced by
// a local socket. The OpenAI models are the real ones unless a test swaps them.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createLocalLine } from "./local-line.mjs";

const NUMBER = "+15550001111", FROM = "+15550002222", TOKEN = "practice-only";

// Run before anything that loads config.mjs or the brief. Both keep values already
// set, so a developer's own .env, config or saved profiles cannot bring a real
// Twilio account, phone or personal detail into a practice call.
export function isolate(resultsDir) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "practice-data-"));
  for (const file of ["config.json", "scenario-profiles.json"]) writeFileSync(path.join(dataDir, file), "{}");
  Object.assign(process.env, {
    TWILIO_ACCOUNT_SID: "AC" + "a".repeat(32), TWILIO_AUTH_TOKEN: TOKEN,
    TWILIO_API_KEY_SID: "SK" + "b".repeat(32), TWILIO_API_KEY: "SK" + "b".repeat(32),
    TWILIO_API_KEY_SECRET: "offline", TWILIO_API_SECRET: "offline",
    TWILIO_PHONE_NUMBER: FROM, TWILIO_PHONE_NUMBERS: FROM, TWILIO_CALL_FROM: FROM, TWILIO_EXTRA_NUMBERS: "",
    TWILIO_VOICE_PUBLIC_DOMAIN: "practice.invalid",
    CALLWRIGHT_DATA_DIR: dataDir, CALLWRIGHT_RESULTS_DIR: resultsDir,
    CALLWRIGHT_PRINCIPAL_NAME: "", CALLWRIGHT_OUTBOUND_NAME: "", CALLWRIGHT_OWNER_OBJECT_PRONOUN: "",
    CALLWRIGHT_SILENT_IVR_V2: "1", CALLWRIGHT_RECORD_STOP_RULES: "1",
    CALLWRIGHT_HANDOFF_TARGET: "", CALLWRIGHT_HANDOFF_NUMBER: "", CALLWRIGHT_OWNER_NUMBER: "",
    CALLWRIGHT_LIVE_HANDOFF_APP_SID: "", CALLWRIGHT_THREE_WAY_TRIAL: "", CALLWRIGHT_WEBHOOK_URL: "",
    CALLWRIGHT_ENABLE_OUTBOUND_SMS: "", TAC_ANALYTICS_DISABLED: "true",
  });
}

export function practiceJob(scenario) {
  const silent = scenario.mode === "navigate";
  return {
    call_type: "general_inquiry",
    target: { business_name: scenario.business, phone_number: NUMBER },
    principal: { name: "Alex Example" },
    request: { summary: scenario.goal, opening_ask: scenario.goal, ...(!silent && { goal_type: "information" }) },
    constraints: silent
      ? ["End on live transfer.", "Supply no personal details.", "Leave no message.", "Make no actual request for records or services."]
      : ["No booking.", "No callback.", "No voicemail.", "Do not offer personal details.", "Answer honestly if asked about AI."],
    scenario_details: silent ? { phone_menu_mode: "navigate" } : {},
  };
}

export async function createPracticePhone({ clip, onWords, resultsDir = mkdtempSync(path.join(tmpdir(), "practice-")), log = () => {} }) {
  isolate(resultsDir);
  const { VoiceChannel } = await import("twilio-agent-connect");
  const { config } = await import("../src/config.mjs");
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const { toOutcome } = await import("../src/mcp.mjs");
  // ws and twilio belong to Agent Connect's tree.
  const require = createRequire(import.meta.url);
  const WebSocket = require("ws"), { getExpectedTwilioSignature } = require("twilio");

  let line, dialed, calls = 0, settle;
  const client = {
    calls: Object.assign(() => ({ update: async () => line?.hangUp() }), {
      async create(params) {
        dialed = { params, sid: "CA" + String(++calls).padStart(32, "0") };
        return { sid: dialed.sid };
      },
    }),
  };
  VoiceChannel.prototype.getTwilioClient = () => client;

  const provider = await createGptLiveProvider({ ...config, port: 0, handoffTarget: "", handoffNumber: "" }, {
    log, onCallFinished: record => settle?.(record),
  });
  await provider.start();
  const { port } = provider.fastify.server.address();

  async function run(scenario) {
    const finished = new Promise(resolve => { settle = resolve; });
    let summary;
    await provider.placeCall({ job: practiceJob(scenario), dialTo: NUMBER, placedBy: "practice" });
    const twiml = dialed.params.twiml;
    const stream = new URL(twiml.match(/<Stream[^>]* url="([^"]+)"/)[1]);
    // The server assumes a TLS proxy in front, so it checks the signature of the wss address.
    const url = `ws://127.0.0.1:${port}${stream.pathname}`;
    const socket = new WebSocket(url, { headers: { "x-twilio-signature": getExpectedTwilioSignature(TOKEN, url.replace("ws:", "wss:"), {}) } });
    await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    line = createLocalLine({
      scenario, clip, socket, callSid: dialed.sid, streamSid: "MZ" + dialed.sid.slice(2), onWords,
      timeLimit: dialed.params.timeLimit,
      customParameters: Object.fromEntries([...twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"/g)].map(m => [m[1], m[2]])),
      onEnd: result => { summary = result; },
    });
    const record = await finished;
    await new Promise(resolve => setImmediate(resolve)); // The provider frees its call slot just after this.
    return { line: summary, outcome: toOutcome(record), record };
  }
  return { run, resultsDir, close: () => provider.fastify.close() };
}
