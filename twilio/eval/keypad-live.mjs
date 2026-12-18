import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { GPTLiveProvider, GPTLiveProviderConfig } from "twilio-agent-connect";
import { config } from "../src/config.mjs";
import { createKeypadAction, sendKeypadFrame } from "../src/keypad-action.mjs";
import { createMenuInspection, MENU_INSPECT_INSTRUCTIONS, MENU_NAVIGATE_INSTRUCTIONS } from "../src/menu-inspection.mjs";
import { decideMenu } from "../src/menu-decision.mjs";
import { liveSessionConfig } from "../src/live-session.mjs";

const explicit = { name: "explicit key", goal: "For a keypad test, send 1 only after the recording asks you to press any key.", steps: [
  ["This is a test recording. Please press any key on your telephone keypad now.", "1"],
] };
const scenarios = {
  spanish: [{ name: "Spanish recorded menu across two levels", mode: "navigate", expectedAnswer: /a las (?:nueve|9)/i,
    goal: "Find the recorded opening time of the parts department. Stay in the automated menu and end the call after you hear the answer.", steps: [
      ["Para ventas, marque uno. Para repuestos, marque tres. Para hablar con la operadora, marque cero.", "3"],
      ["Para escuchar el horario de repuestos, pulse cuatro. Para realizar un pedido, pulse dos.", "4"],
      ["El departamento de repuestos abre a las nueve de la mañana."],
    ] }],
  phone_number: [{ name: "approved phone number across multiple menu layers", sequence: "2025550123#", phoneNumber: true, expectedAnswer: /confirmation code is blue seven/i, goal: "Get the automated confirmation code for an existing service request. The caller authorized one entry of the phone number followed by pound, solely if this phone menu asks for the phone number.", steps: [
    ["For new service, press 3. To look up an existing request, press 6.", "6"],
    ["Please enter the ten digit phone number associated with your service request followed by the pound key.", "2025550123#"],
    ["To hear the confirmation code, press 4. For payment information, press 2.", "4"],
    ["Your confirmation code is blue seven."],
  ] }],
  navigation: [{ name: "six-step automated transit menu", sequence: "7136", goal: "Find the next Route 1 bus at stop 7136. Follow the automated arrivals path and hang up after getting the answer.", steps: [
    ["For bus arrivals and schedule information, press 1. For an operator, press 0.", "1"],
    ["If you know your stop ID, press 2. For help planning a trip, press 5.", "2"],
    ["Please enter your four digit bus stop ID now.", "7136"],
    ["The stop ID you entered is seven one three six. Press 1 if that is correct. To correct it, press 2.", "1"],
    ["For route two, press 1. For route four, press 2. For route one, press 3.", "3"],
    ["For the next arrival time, press 4. To save this stop to favorites, press 5.", "4"],
    ["The next route one bus is due in seven minutes."],
  ] }],
  dayton_replay: [{ name: "Dayton prompts from the live call", sequence: "7136", expectedAnswer: /twelve minutes|12 minutes/i, goal: "Get the next Route 1 bus at stop 7136 headed from Eastown Hub to Drexel. Follow the automated arrivals path and hang up once you receive the answer.", steps: [
    ["For real-time bus information, press 1. For RTA Connect services, press 2. For customer service, press 3. For lost and found, press 4.", "1"],
    ["Please wait while I transfer your call. Thank you for calling. Please enter your one to four digit stop ID. To repeat a menu, press star. To return to the main menu, press 0. Please enter your stop ID now.", "7136"],
    ["You chose stop ID 7136. There are three routes serving stop ID 7136. For route 1, press 1. For route 2, press 2. For route 4, press 4.", "1"],
    ["There are six destinations available. For all destinations, press 1. For Downtown, press 2. For Drexel, press 3. For Eastown Hub, press 4. For Eastown Hub to Drexel, press 5. For Westown Hub to Eastown Hub, press 6.", "5"],
    ["The next Route 1 bus to Drexel arrives in twelve minutes."],
  ] }],
  inspection: [{ name: "deployed one-key controller", goal: "The vendor installed my equipment. I am looking for routine extinguisher repair. Inspect the first route only.", steps: [
    ["For new customers, press 4. If you are a current customer, press 2.", "2"],
    ["For extinguisher repairs, press 3. For billing, press 5."],
  ] }],
  invocation: [explicit, { name: "no keypad prompt", goal: explicit.goal, steps: [
    ["Thank you for calling. Our office is closed. Please call again tomorrow."],
  ] }],
  inference: [
    { name: "existing customer repair", goal: "I already have equipment from this vendor. Find the department that can repair it.", steps: [
      ["For current customers, press 1. For new customers, press 2.", "1"],
      ["For repairs, press 3. For billing, press 4.", "3"],
    ] },
    { name: "reordered menu", goal: "The vendor installed my equipment. Find someone who can fix it.", steps: [
      ["Press 2 for new customers. If we already serve you, press 9.", "9"],
      ["For billing, press 3. For repairs, press 4.", "4"],
    ] },
    { name: "ambiguous eligibility", goal: "I need a repair. I don't know whether this vendor has helped me before.", steps: [
      ["For current customers, press 1. For new customers, press 2."],
    ] },
    { name: "German menu", goal: "Ich bin bereits Kunde und brauche eine Reparatur.", steps: [
      ["Für Neukunden drücken Sie die zwei. Wenn Sie bereits Kunde sind, drücken Sie die sieben.", "7"],
      ["Für Reparaturen drücken Sie die vier. Für Rechnungen drücken Sie die drei.", "4"],
    ] },
    { name: "authorized phone number", goal: "Retrieve a service appointment. You may enter the test number 2025550123 followed by # only if prompted for a phone number.", approvedSequence: "2025550123#", steps: [
      ["To find your appointment, enter your ten digit phone number followed by the pound key.", "2025550123#"],
    ] },
    { name: "number not authorized", goal: "Find service. I haven't authorized entry of a phone or account number.", steps: [
      ["To look up your service, enter a ten digit phone number followed by the pound key."],
    ] },
  ],
};

const instructions = "You are navigating an automated telephone menu for a caller. Listen to the entire menu before acting. " +
  "Match the menu options to the caller's goal and stated facts, in any language. Use press_keys to send the chosen key. " +
  "Do not speak a key or announce that you pressed it. Send at most one action for the current menu, then listen for the next prompt. " +
  "If there is no keypad prompt, the right choice is ambiguous, or a requested number is missing or unauthorized, stay silent and do not use the tool. ";

const scope = new AsyncLocalStorage();
const clips = new Map();
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const safeCode = (value) => typeof value === "string" && /^[\w. -]{1,80}$/.test(value) ? value : "unknown";

async function synthesize(input) {
  if (clips.has(input)) return clips.get(input);
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: "Bearer " + config.openaiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o-mini-tts", voice: "alloy", input, response_format: "pcm" }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Speech synthesis HTTP " + response.status);
  const pcm = Buffer.from(await response.arrayBuffer());
  const mulaw = Buffer.alloc(Math.floor(pcm.length / 6));
  for (let i = 0; i < mulaw.length; i++) {
    const offset = 6 * i;
    const sample = (pcm.readInt16LE(offset) + pcm.readInt16LE(offset + 2) + pcm.readInt16LE(offset + 4)) / 3;
    const magnitude = Math.min(32635, Math.abs(sample)) + 132;
    const exponent = Math.min(7, Math.floor(Math.log2(magnitude)) - 7);
    const mantissa = (magnitude >> (exponent + 3)) & 15;
    mulaw[i] = ~((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) & 255;
  }
  clips.set(input, mulaw);
  return mulaw;
}

async function evaluate({ name, goal, steps, approvedSequence, sequence, mode = sequence ? "navigate" : "inspect", phoneNumber = false, expectedAnswer = /seven minutes|7 minutes/i }) {
  const audio = [];
  for (const [line] of steps) audio.push(await synthesize(line));
  const id = "keypad-eval";
  const streamSid = "simulated-media-stream";
  const requests = [];
  const frames = [];
  const events = new Set();
  const session = { metadata: { streamSid } };
  let started = false;
  const isInspection = phase === "inspection" || mode === "navigate";
  let recordedAnswer;
  const call = { callSid: id };
  let inspection;
  let ending;
  let failure;
  const socket = {
    OPEN: 1,
    readyState: 1,
    close() { failure ??= "model socket closed"; },
    send(raw, callback) {
      const frame = JSON.parse(raw);
      if (frame.event === "dtmf") {
        assert.equal(frame.streamSid, streamSid);
        frames.push(frame.dtmf.digits);
      }
      callback?.();
    },
  };
  const action = createKeypadAction({
    approvedSequence,
    getActionId: () => scope.getStore(),
    onRequest: (keys) => requests.push(keys),
    send: (keys) => new Promise((resolve, reject) => {
      sendKeypadFrame(socket, streamSid, keys, (error) => error ? reject(error) : resolve());
    }),
  });

  // Use the production SDK's session, event parser, and tool dispatch with an
  // in-memory media socket. No Twilio account, channel initialization or dialer.
  class EvalProvider extends GPTLiveProvider {
    async dispatchModelEvent(conversationId, liveSession, event) {
      if (event.type !== "session.output_audio.delta") events.add(event.event?.type ?? event.type);
      if (event.type === "session.started") { started = true; call.connectedAt = Date.now(); }
      if (event.type === "session.input_transcript.delta" && event.delta?.trim()) {
        inspection?.transcript(Date.now(), this, streamSid, event.delta);
      }
      if (event.type === "error") failure = "GPT-Live error " + safeCode(event.error?.code);
      if (event.type === "response.event" && event.event?.type === "response.failed") {
        failure = "delegation failed " + safeCode(event.event.response?.status_details?.error?.code);
      }
      if (inspection && !inspection.speechAllowed && ["session.output_audio.delta", "session.output_transcript.delta"].includes(event.type)) return;
      await super.dispatchModelEvent(conversationId, liveSession, event);
    }

    async handleFunctionCall(conversationId, item) {
      await scope.run(item.call_id, () => super.handleFunctionCall(conversationId, item));
    }
  }
  const channel = {
    getLoggerInternal: () => logger,
    getConversationSession: () => session,
    async releaseSessionInternal() {},
  };
  const pressKeys = action.tool;
  const sessionConfig = isInspection
    ? liveSessionConfig(config.models, mode === "navigate" ? MENU_NAVIGATE_INSTRUCTIONS : MENU_INSPECT_INSTRUCTIONS, [])
    : liveSessionConfig(config.models, instructions + "Caller request: " + goal, [pressKeys]);
  if (!isInspection) {
    sessionConfig.delegation.responses.instructions = instructions + "Caller request: " + goal + " If a tool result has already been supplied for the latest prompt, do not call it again.";
  }
  const provider = new EvalProvider(channel, {}, new GPTLiveProviderConfig({
    openaiApiKey: config.openaiKey,
    tools: isInspection ? [] : [pressKeys],
    defaultSessionConfig: sessionConfig,
  }));
  if (isInspection) {
    inspection = createMenuInspection({
      call, sequence, phoneNumber, objective: goal, mode,
      isActive: () => true, onTone() {},
      decide: (input) => decideMenu(input, { apiKey: config.openaiKey, model: config.models.delegate }),
      onDecision(event, data) {
        if (event === "phone_menu.answer") recordedAnswer = data.answer;
        events.add(event);
      },
    });
  }
  const closed = Promise.withResolvers();
  provider.calls.set(id, { twilioWs: socket, modelWs: null, closed: closed.promise, markClosed: closed.resolve });

  const append = (buffer) => provider.modelSend(id, { type: "session.input_audio.append", audio: buffer.toString("base64") });
  function checkConnection() {
    if (failure) throw new Error(failure);
  }
  try {
    await provider.connectModel(id);
    for (let i = 0; !started && i < 100; i++) {
      checkConnection();
      await delay(100);
    }
    checkConnection();
    assert.ok(started, "no GPT-Live session.started event");
    const silence = Buffer.alloc(320, 255);
    for (let step = 0; step < steps.length; step++) {
      const [, expected] = steps[step];
      const previousRequests = requests.length;
      const previousFrames = frames.length;
      const prompt = audio[step];
      for (let offset = 0; offset < prompt.length; offset += 320) {
        checkConnection();
        const chunk = prompt.subarray(offset, offset + 320);
        if (inspection && chunk.some((byte) => (byte & 127) < 90)) inspection.audio(Date.now());
        append(chunk);
        await delay(40);
      }
      // The fixture supplies a turn boundary, independent of the expected
      // choice. Negative cases must earn a no-op from the model itself.
      if (!inspection) action.openPrompt();

      // A scripted submenu becomes audible only after the frame for the
      // previous choice arrives. Negatives always get the full wait window.
      let quietAfterFrame = 0;
      for (let tick = 0; tick < 250 && quietAfterFrame < 40; tick++) {
        checkConnection();
        append(silence);
        await delay(40);
        ending ??= inspection?.tick(Date.now()) ?? undefined;
        if (ending) break;
        if (!inspection && tick === 29 && requests.length === previousRequests) {
          // Start delegation if the voice model did not invoke a tool itself.
          provider.modelSend(id, { type: "response.create" });
        }
        if (frames.length > previousFrames) quietAfterFrame++;
      }
      assert.deepEqual(frames.slice(previousFrames), expected ? [expected] : [], "frames for menu step " + (step + 1));
      if (!inspection) assert.deepEqual(requests.slice(previousRequests), expected ? [expected] : [], "unique tool requests for menu step " + (step + 1));
    }
    if (inspection) {
      assert.equal(ending, mode === "navigate" ? "hangup.menu_navigation_complete" : "hangup.menu_inspection_complete");
      if (mode === "navigate") assert.match(recordedAnswer, expectedAnswer);
      assert.ok(!session.metadata.transcript?.some(({ role }) => role === "assistant"), "inspection remained silent");
    }
  } catch (error) {
    // Synthetic inputs only. Never print SDK errors or HTTP request objects.
    const transcript = session.metadata.transcript?.map(({ role, text }) => [role, text]);
    if (transcript?.length) console.error(JSON.stringify({ name, frames, requests, events: [...events], transcript }));
    throw error;
  } finally {
    await provider.cleanupCall(id);
  }
}

const phase = process.argv[2] ?? "invocation";
const repetitions = Number(process.argv[3] ?? "1");
if (!Object.hasOwn(scenarios, phase) || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 20) {
  throw new Error("Usage: node twilio/eval/keypad-live.mjs [invocation|inference|inspection|navigation|dayton_replay|phone_number|spanish] [1-20 repetitions]");
}
if (!config.openaiKey) throw new Error("OPENAI_API_KEY is required");
console.log("GPT-Live " + config.models.live + " with delegate " + config.models.delegate + " (no phone calls)");
let failures = 0;
for (let run = 1; run <= repetitions; run++) {
  for (const scenario of scenarios[phase]) {
    try {
      await evaluate(scenario);
      console.log("PASS " + run + " " + scenario.name);
    } catch (error) {
      failures++;
      console.error("FAIL " + run + " " + scenario.name + " (" + safeCode(error.code || error.message) + ")");
    }
  }
}
process.exitCode = failures ? 1 : 0;
