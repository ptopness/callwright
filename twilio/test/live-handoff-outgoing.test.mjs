// An outgoing call that connects the owner, with the real SDK sockets: the voice session
// that talked to the other person moves into the conference, introduces both and leaves.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import twilio from "twilio";
import WebSocket from "ws";
import { GPTLiveProvider, TACConfig, VoiceChannel } from "twilio-agent-connect";

const sid = (prefix, digit) => prefix + digit.repeat(32);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what) => {
  for (let i = 0; i < 300; i++) { if (check()) return; await sleep(20); }
  assert.fail("timed out: " + what);
};

for (const scenario of ["introduced", "assistant unavailable", "move refused"]) test("the owner joins an outgoing call: " + scenario, { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-outgoing-live-"));
  const owner = "+12025550111", business = "+12025550112", from = "+12025550113";
  Object.assign(process.env, { CALLWRIGHT_RESULTS_DIR: dir, CALLWRIGHT_ALLOWED_NUMBERS: [owner, business].join(","), OPENAI_API_KEY: "offline" });
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth", domain = "voice.example.test";
  // Saved calls outlive each run, so each scenario has its own call.
  const callSid = sid("CA", { introduced: "a", "assistant unavailable": "b", "move refused": "c" }[scenario]);
  const ownerSid = sid("CA", "2"), agent = sid("CA", "3"), conference = sid("CF", "4");
  const firstStream = sid("MZ", "5"), roomStream = sid("MZ", "6"), key = "7".repeat(32);
  const dials = [], moves = [], participants = [], said = [], heard = [], transcriptions = [];
  const saved = Promise.withResolvers();
  let sessions = 0, model;
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: sid("AC", "a"), authToken: secret, apiKey: sid("SK", "b"), apiSecret: "offline",
    phoneNumber: from, phoneNumbers: [from], voicePublicDomain: domain,
  }));
  t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation", async () => ({ callSid }));
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((id) => ({
      async update(change) {
        moves.push({ id, ...change });
        if (scenario === "move refused" && id === callSid) throw Object.assign(Error("refused"), { status: 400 });
        return {};
      },
      transcriptions: { async create() { transcriptions.push(id); return { sid: "GTtest" }; } },
    }), { async create(options) { dials.push(options); return { sid: ownerSid }; } }),
    conferences: () => ({ async update() {}, participants: { async create(options) {
      participants.push(options);
      if (scenario === "assistant unavailable") throw Object.assign(Error("no capacity"), { status: 400 });
    } } }),
  }));
  t.mock.method(GPTLiveProvider.prototype, "connectModel", async function (id) { sessions++; model = { provider: this, id }; });
  t.mock.method(GPTLiveProvider.prototype, "modelSend", (_id, event) => {
    if (event.content) said.push(event.content);
    if (event.audio) heard.push(event.audio);
  });
  t.mock.method(globalThis, "fetch", async (_url, { body }) => {
    const request = JSON.parse(body);
    if (request.text?.format?.name === "call_analysis") return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ output_text: JSON.stringify({ action: "human", quote: "This is Maria in lending", livePerson: true }) }) };
  });
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "test", voice: "marin" }, port: 0, principalName: "Alex",
    handoffTarget: owner, handoffScreenFirst: true, handoffLiveAppSid: sid("AP", "6"), handoffLiveRouteKey: key,
    twilio: { authToken: secret, publicDomain: domain, callerIdOptions: [from], callFrom: from },
  }, { log() {}, checkVoice: async () => {}, onCallFinished: saved.resolve });
  const sockets = [];
  t.after(async () => { for (const s of sockets) s.terminate(); await provider.fastify.close(); rmSync(dir, { recursive: true, force: true }); });
  await provider.start();
  const sign = (url, form = {}) => twilio.getExpectedTwilioSignature(secret, url, form);
  const post = (url, form) => {
    const target = new URL(url, "https://" + domain), route = target.pathname + target.search;
    return provider.fastify.inject({ method: "POST", url: route, payload: new URLSearchParams(form).toString(),
      headers: { host: domain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": sign("https://" + domain + route, form) } });
  };
  const connect = async (route) => {
    const socket = new WebSocket("ws://127.0.0.1:" + provider.fastify.server.address().port + route, {
      headers: { host: domain, "x-forwarded-proto": "https", "x-twilio-signature": sign("wss://" + domain + route) } });
    sockets.push(socket);
    socket.frames = [];
    socket.on("message", (raw) => socket.frames.push(JSON.parse(raw)));
    await once(socket, "open");
    return socket;
  };
  const frame = (socket, streamSid, event, extra) => socket.send(JSON.stringify({ event, streamSid, ...extra }));

  await provider.placeCall({ dialTo: business, placedBy: "grok", hybrid: true, job: {
    call_type: "general_inquiry", target: { business_name: "Lending", phone_number: business },
    scenario_details: { opening_disclosure: "on_request" }, principal: { name: "Alex" },
    request: { summary: "Connect me with lending.", opening_ask: "May I speak with lending?" } } });
  const first = await connect("/ws");
  frame(first, firstStream, "start", { start: { callSid, streamSid: firstStream, accountSid: sid("AC", "a"), tracks: ["inbound"], customParameters: {},
    mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
  await until(() => model, "the voice session");
  const session = model.provider.channel.getConversationSession(callSid);
  const event = (data) => model.provider.dispatchModelEvent(callSid, session, data);
  await event({ type: "session.started", session: { id: "one-session" } });
  await event({ type: "session.input_transcript.delta", delta: "This is Maria in lending" });
  await until(() => dials.length, "the owner's phone to ring");
  assert.equal(dials[0].to, owner);

  const picked = (await post(dials[0].url, { CallSid: ownerSid, AnsweredBy: "human" })).body;
  assert.doesNotMatch(picked, /<Gather/);
  const roomUrl = picked.match(/statusCallback="([^"]+)"/)[1].replaceAll("&amp;", "&");
  for (const wanted of ["leave", "end", "announcement"]) assert.match(picked, new RegExp(`statusCallbackEvent="[^"]*${wanted}`));
  const room = (StatusCallbackEvent, CallSid = "", ParticipantLabel = "") => post(roomUrl, { ConferenceSid: conference, StatusCallbackEvent, CallSid, ParticipantLabel });
  await event({ type: "session.output_transcript.delta", delta: "I'm calling on" });
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  await room("participant-join", ownerSid);
  await until(() => participants.length, "the assistant to be invited");
  assert.equal(participants[0].endConferenceOnExit, false);
  const callerMoves = () => moves.filter(({ id }) => id === callSid);

  if (scenario === "assistant unavailable") {
    await until(() => callerMoves().length, "the plain connection");
    assert.match(callerMoves()[0].twiml, /<Say>Thanks for holding\. Alex is on the line now\. This call is being transcribed\.<\/Say><Dial>/);
    await room("participant-join", callSid);
    assert.deepEqual(transcriptions, [ownerSid]);
    assert.equal(said.some((text) => /let you two talk/.test(text)), false);
    first.close();
    await post(callerMoves()[0].statusCallback, { CallSid: callSid, CallStatus: "completed" });
    assert.equal((await saved.promise).handoff.outcome, "bridged");
    return;
  }
  const answer = (await post("/handoff/live/agent?key=" + key, { CallSid: agent })).body;
  const second = await connect(new URL(answer.match(/<Stream url="([^"]+)"/)[1]).pathname);
  frame(second, roomStream, "start", { start: { callSid: agent, streamSid: roomStream } });
  await sleep(300);
  assert.equal(callerMoves().length, 0, "the assistant finishes its sentence first");
  await until(() => callerMoves().length, "the other person to be moved");
  assert.equal(sessions, 1);

  if (scenario === "move refused") {
    await until(() => said.some((text) => /could not join the call/.test(text)), "the apology");
    second.close();
    assert.equal(session.metadata.streamSid, firstStream);
    first.frames.length = 0;
    await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
    await until(() => first.frames.some((f) => f.event === "media" && f.streamSid === firstStream), "the apology on the original line");
    assert.equal(provider.isBusy(), true);
    return;
  }
  assert.doesNotMatch(callerMoves()[0].twiml, /<Say>/, "the assistant does the talking");
  first.close();   // Twilio closes the old stream when it moves the call
  frame(second, roomStream, "media", { media: { payload: "AAAA" } });
  await until(() => heard.length, "audio from the conference");
  assert.equal(heard[0], "////", "the owner alone in the room is not mistaken for the other person");
  assert.equal(said.some((text) => /let you two talk/.test(text)), false);
  await room("participant-join", callSid);
  const intro = said.find((text) => /let you two talk/.test(text));
  assert.match(intro, /Alex has joined, and both people can hear you now/);
  assert.match(intro, /answer it as part of this/);
  assert.match(intro, /This call is being transcribed\. I'll let you two talk\./);
  frame(second, roomStream, "media", { media: { payload: "AAAA" } });
  await until(() => heard.at(-1) === "AAAA", "live audio after the introduction starts");
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  await event({ type: "session.output_transcript.delta", delta: " behalf of Alex, who is on the line now. Alex, this is Maria. This call is being transcribed. I'll let you two talk." });
  await until(() => second.frames.some((f) => f.event === "media" && f.streamSid === roomStream), "speech in the conference");
  assert.deepEqual(transcriptions, []);
  await until(() => second.frames.some((f) => f.event === "mark"), "the goodbye");
  const closed = once(second, "close");
  second.send(JSON.stringify(second.frames.find((f) => f.event === "mark")));
  await closed;
  await room("participant-leave", agent, "agent");
  await until(() => transcriptions.length, "the transcript");
  assert.deepEqual(transcriptions, [ownerSid]);
  assert.equal(provider.isBusy(), true, "the two people keep talking");
  assert.deepEqual(await provider.hangUp(callSid, "grok"), { status: "owner_connected" });
  await post(callerMoves()[0].statusCallback, { CallSid: callSid, CallStatus: "completed" });
  const record = await saved.promise;
  assert.equal(record.handoff.outcome, "bridged");
  assert.match(record.transcript.map(({ text }) => text).join(" "), /Maria in lending.*I'm calling on behalf of Alex.*let you two talk/);
  assert.equal(provider.isBusy(), false);
});
