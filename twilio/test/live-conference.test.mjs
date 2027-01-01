import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import twilio from "twilio";
import WebSocket from "ws";
import { GPTLiveProvider, TACConfig, VoiceChannel } from "twilio-agent-connect";
import { createLiveConference } from "../src/live-conference.mjs";

process.env.CALLWRIGHT_SMS_PROGRAM_NAME = "Example Personal Assistant";

test("screened wait updates follow quiet audio and stop when the ring resolves", () => {
  const messages = [];
  const live = createLiveConference({ principalName: "Alex", instruct: (_id, text) => messages.push(text) });
  const createRoom = () => ({
    parent: "test-call",
    streamSid: "test-stream",
    socket: { readyState: 1, OPEN: 1 },
    attempt: { warm: {} },
  });
  const room = createRoom();
  live.tick(room, 10_000);
  assert.equal(messages.length, 0, "wait for the carrier to acknowledge the dial");

  room.attempt.warm.ringingAt = 10_000;
  live.tick(room, 10_350);
  assert.match(messages[0], /I'll try Alex now/);
  live.tick(room, 16_350, { lastCallerAt: 16_300 });
  live.tick(room, 17_000, { lastAgentAt: 16_900 });
  assert.equal(messages.length, 1, "neither side should be interrupted");
  live.tick(room, 22_900, { lastAgentAt: 16_900 });
  live.tick(room, 28_900);
  live.tick(room, 34_900);
  assert.match(messages[1], /I'm still trying to reach Alex/);
  assert.match(messages[1], /The owner has not joined yet\. Do not introduce anyone\./);
  assert.match(messages[2], /Thanks for your patience/);
  assert.match(messages[3], /One more moment, please/);

  for (const flag of ["accepted", "declined", "targetEnded"]) {
    const stopped = createRoom();
    stopped.attempt.warm.ringingAt = 10_000;
    stopped.attempt.warm[flag] = true;
    live.tick(stopped, 40_000);
    assert.equal(messages.length, 4, flag);
  }
  room.attempt.outcome = "target_no_answer";
  live.tick(room, 40_900);
  assert.equal(messages.length, 4, "no further updates after a timeout");
});

const NOTICE = " on this transcribed call";
for (const [digit, spoken] of [["3", ""], ["1", NOTICE], ["1", " on this trans"]]) test(`screening rings the owner in parallel and the original AI session leaves both phones connected, key ${digit}, notice "${spoken}"`, { timeout: 8000 }, async (t) => {
  if (digit === "1") await new Promise((resolve) => setTimeout(resolve, 1500));   // the shared text rate limit
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-live-conference-"));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const domain = "voice.example.test";
  const callerNumber = "+12025550112";
  const calledNumber = "+12025550113";
  const ownerNumber = "+12025550111";
  const caller = "CA" + (spoken === NOTICE ? "a" : spoken ? "b" : "1").repeat(32);   // saved calls outlive each run
  const agent = "CA" + "2".repeat(32);
  const owner = "CA" + "3".repeat(32);
  const conference = "CF" + "4".repeat(32);
  const stream = "MZ" + "5".repeat(32);
  const app = "AP" + "6".repeat(32);
  const key = "7".repeat(32);
  const dials = [];
  const messages = [];
  const participants = [];
  const updates = [];
  const modelEvents = [];
  const notices = [], transcriptions = [];
  const started = Promise.withResolvers();
  const saved = Promise.withResolvers();

  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: calledNumber, phoneNumbers: [calledNumber],
    voicePublicDomain: domain,
  }));
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    messages: { async create(options) { messages.push(options); throw Error("SMS unavailable"); } },
    calls: Object.assign((sid) => ({
      async update(options) { updates.push({ sid, ...options }); },
      transcriptions: { async create() { transcriptions.push(sid); return { sid: "GTtest" }; } },
    }), {
      async create(options) { dials.push(options); return { sid: owner }; },
    }),
    conferences(sid) {
      assert.equal(sid, conference);
      return { async update(options) { notices.push(options); }, participants: { async create(options) { participants.push(options); } } };
    },
  }));
  t.mock.method(GPTLiveProvider.prototype, "connectModel", async function (id) {
    started.resolve({ provider: this, session: this.channel.getConversationSession(id), id });
  });
  t.mock.method(GPTLiveProvider.prototype, "modelSend", (_id, event) => modelEvents.push(event));
  const appProvider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, principalName: "Alex", handoffTarget: ownerNumber, handoffScreenFirst: true, notesClients: ["grok"],
    handoffSms: true, outboundSms: true, smsFrom: calledNumber, smsConsentFile: path.join(dir, "consent.json"),
    handoffLiveAppSid: app, handoffLiveRouteKey: key,
    twilio: { authToken: secret, publicDomain: domain, callerIdOptions: [calledNumber] },
  }, { log() {}, onCallFinished: saved.resolve });
  let socket;
  t.after(async () => { socket?.terminate(); await appProvider.fastify.close(); rmSync(dir, { recursive: true, force: true }); });
  await appProvider.start();
  assert.equal(appProvider.liveHandoffEnabled, true);

  function post(url, form, signed = true) {
    return appProvider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(form).toString(),
      headers: {
        host: domain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        ...(signed && { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + domain + url, form) }),
      },
    });
  }
  const inbound = await post("/twiml", { CallSid: caller, To: calledNumber, From: callerNumber });
  assert.match(inbound.body, /participantLabel="caller"/);
  const eventPath = new URL(inbound.body.match(/statusCallback="([^"]+)"/)[1]).pathname;
  const event = (type, who, sid, at = new Date()) => post(eventPath, {
    ConferenceSid: conference, StatusCallbackEvent: type, ParticipantLabel: who || "", CallSid: sid || "",
    Timestamp: at.toISOString(),
  });
  await event("participant-join", "caller", caller);
  assert.deepEqual(participants.map(({ to, endConferenceOnExit }) => ({ to, endConferenceOnExit })), [
    { to: "app:" + app, endConferenceOnExit: false },
  ]);
  const agentPath = "/handoff/live/agent?key=" + key;
  assert.equal((await post(agentPath, { CallSid: agent }, false)).statusCode, 403);
  const agentResponse = await post(agentPath, { CallSid: agent });
  const audioUrl = agentResponse.body.match(/<Stream url="([^"]+)"/)[1];
  const { port } = appProvider.fastify.server.address();
  socket = new WebSocket("ws://127.0.0.1:" + port + new URL(audioUrl).pathname, {
    headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, audioUrl, {}) },
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ event: "start", streamSid: stream, start: { callSid: agent, streamSid: stream } }));
  const model = await started.promise;
  assert.equal(model.id, caller);
  assert.equal(model.session.callSid, caller);
  await model.provider.dispatchModelEvent(caller, model.session, { type: "session.started", session: { id: "same-live-session" } });
  await model.provider.dispatchModelEvent(caller, model.session, {
    type: "session.input_transcript.delta", delta: "This is Cathy. I need to speak with Alex about an appointment.",
  });
  assert.equal(dials.length, 0);
  await model.provider.handleFunctionCall(caller, {
    name: "request_screened_handoff", call_id: "screening",
    arguments: JSON.stringify({ request_quote: "I need to speak with Alex", caller_name: "Cathy", reason: "about an appointment" }),
  });
  assert.equal(dials.length, 1);
  assert.equal(dials[0].to, ownerNumber);
  assert.ok(dials[0].statusCallbackEvent.includes("initiated"));
  await new Promise(setImmediate);
  assert.equal(messages.length, 0);
  await post(new URL(dials[0].statusCallback).pathname,{CallSid:owner,CallStatus:"initiated",To:ownerNumber});
  await new Promise(setImmediate);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, ownerNumber);
  assert.match(messages[0].body, /Cathy/);
  assert.match(messages[0].body, /about an appointment/);
  assert.equal(updates.length, 0, "screening must keep the caller's live audio in place");
  assert.equal(socket.readyState, socket.OPEN);
  const screen = new URL(dials[0].url).pathname;
  assert.match((await post(screen, { CallSid: owner })).body, /name is Cathy.*an appointment.*or three to accept without one/);
  await event("participant-join", "owner", owner);
  const introCount = () => modelEvents.filter(({ content }) => content?.includes("Alex has joined")).length;
  assert.equal(introCount(), 0, "joining must be confirmed after the owner presses 1");
  const accept = await post(screen.replace(/screen$/, "accept"), { CallSid: owner, Digits: digit });
  assert.match(accept.body, /participantLabel="owner"/);
  const joinedAt = new Date();
  await event("participant-join", "owner", owner, joinedAt);
  await event("participant-join", "owner", owner, joinedAt);
  assert.equal(introCount(), 1);
  const intro = modelEvents.find(({ content }) => content?.includes("Alex has joined"));
  assert.ok(intro.content.includes(`"Thanks for holding. Alex is on the line now. Alex, this is [the caller]${digit === "1" ? NOTICE : ""}."`), intro.content);
  const talk = async () => {
    const from = modelEvents.length;
    socket.send(JSON.stringify({ event: "media", streamSid: stream, media: { payload: "AAAA" } }));
    for (let i = 0; i < 100 && !modelEvents.slice(from).some((e) => e.audio); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return modelEvents.slice(from).filter((e) => e.audio).map((e) => e.audio);
  };
  assert.deepEqual(await talk(), ["////"], "talking over the introduction does not cut it off");
  assert.equal(updates.length, 0, "neither call leg should be redirected after joining");

  const marked = Promise.withResolvers();
  socket.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.event === "mark") marked.resolve(frame);
  });
  await model.provider.dispatchModelEvent(caller, model.session, { type: "session.output_audio.delta", delta: Buffer.alloc(160).toString("base64") });
  await model.provider.dispatchModelEvent(caller, model.session, {
    type: "session.output_transcript.delta", delta: `Thanks for holding. Alex is on the line now. Alex, this is Cathy, calling about an appointment,${spoken}.`,
  });
  const mark = await marked.promise;
  assert.equal(socket.readyState, socket.OPEN);
  const closed = once(socket, "close");
  socket.send(JSON.stringify(mark));
  await closed;
  assert.equal(appProvider.isBusy(), true, "the original call remains active after the AI departs");
  assert.equal(appProvider.getOutcome(caller).ready, false);
  assert.equal(appProvider.notetaker.read(caller, "grok"), null);
  assert.deepEqual(transcriptions, [], "nothing is transcribed while the assistant is on the call");
  await event("participant-leave", "agent", agent);
  assert.equal(appProvider.notetaker.read(caller, "grok")?.can_start, spoken !== NOTICE);
  assert.equal(appProvider.notetaker.read(caller, "other"), null);

  if (spoken === NOTICE) await new Promise(setImmediate);
  if (digit === "3" || spoken === NOTICE) assert.deepEqual(notices, [], "Twilio does not repeat the assistant");
  else {
    const notice = new URL(notices[0].announceUrl).pathname;
    assert.equal((await post(notice, {}, false)).statusCode, 403);
    assert.match((await post(notice, { ConferenceSid: conference })).body, /<Say>This call is being transcribed\.<\/Say>/);
    assert.deepEqual(transcriptions, [], "nothing is transcribed until the notice has played");
    await event("announcement-end");
    await event("announcement-end");
    await new Promise(setImmediate);
    assert.equal(appProvider.notetaker.read(caller, "grok").transcription, "active");
    assert.equal(notices.length, 1);
  }
  assert.deepEqual(transcriptions, digit === "1" ? [owner] : []);

  await event("conference-end", null, null, new Date(joinedAt.getTime() + 8000));
  const record = await saved.promise;
  assert.equal(record.callSid, caller);
  assert.equal(record.gptLiveSessionId, "same-live-session");
  assert.equal(record.handoff.outcome, "bridged");
  assert.equal(record.handoff.duration_seconds, 8);
  assert.match(record.transcript.map(({ text }) => text).join(" "), /Cathy.*appointment/i);
  assert.match(record.transcript.at(-1)?.text, /this is Cathy, calling about/);
  assert.equal(appProvider.isBusy(), false);
  if (spoken !== NOTICE) return;

  // A saved rule rings the owner directly, with no assistant on the call.
  const direct = "CA" + "8".repeat(32), room = "CF" + "9".repeat(32), saver = "+12025550119";
  assert.equal(appProvider.handoff.arm({ caller: saver, destination: ownerNumber, label: "Kia" }).status, "armed");
  const ring = await post("/twiml", { CallSid: direct, To: calledNumber, From: saver });
  const step = (name) => ring.body.match(/url="([^"]+)\/screen"/)[1] + "/" + name;
  assert.match((await post(step("screen"), { CallSid: owner })).body, /or three to accept without one/);
  assert.match((await post(step("accept"), { CallSid: owner, Digits: "1" })).body, /<Pause/);
  const caller3 = await post(step("done"), { CallSid: direct, DialCallStatus: "completed", DialBridged: "false" });
  assert.match(updates.at(-1).twiml, /<Conference/);
  assert.match(caller3.body, /<Say>This call is being transcribed\.<\/Say><Dial/);
  transcriptions.length = 0;
  for (const CallSid of [owner, direct]) {
    assert.deepEqual(transcriptions, []);
    await post(step("room"), { StatusCallbackEvent: "participant-join", ConferenceSid: room, CallSid });
  }
  await new Promise(setImmediate);
  assert.deepEqual(transcriptions, [owner]);
  assert.equal(appProvider.notetaker.read(direct, "grok").transcription, "active");
  assert.match((await post(step("room-done"), { CallSid: direct })).body, /<Hangup/);
  assert.equal(appProvider.notetaker.busy(), false);
  assert.equal(appProvider.getOutcome(direct).record.handoff.outcome, "bridged");
});
