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
import { mixMulaw } from "../src/audio.mjs";
import { GPTLiveProvider, TACConfig, VoiceChannel } from "twilio-agent-connect";

const sid = (prefix, digit) => prefix + digit.repeat(32);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what) => {
  for (let i = 0; i < 300; i++) { if (check()) return; await sleep(20); }
  assert.fail("timed out: " + what);
};

for (const scenario of ["introduced", "introduction cut off", "no transcript", "assistant unavailable", "assistant late", "move refused", "owner leaves", "voicemail", "assistant drops", "assistant drops early", "they hang up"]) test("the owner joins an outgoing call: " + scenario, { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-outgoing-live-"));
  const owner = "+12025550111", business = "+12025550112", from = "+12025550113";
  Object.assign(process.env, { CALLWRIGHT_MAX_CALLS_PER_HOUR: "100", CALLWRIGHT_RESULTS_DIR: dir, CALLWRIGHT_ALLOWED_NUMBERS: [owner, business].join(","), OPENAI_API_KEY: "offline" });
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth", domain = "voice.example.test";
  // Saved calls outlive each run, so each scenario has its own call.
  const callSid = sid("CA", { introduced: "a", "introduction cut off": "7", "no transcript": "6", "assistant unavailable": "b", "move refused": "c", "assistant late": "d", "owner leaves": "e", voicemail: "f", "assistant drops": "9", "assistant drops early": "0", "they hang up": "1" }[scenario]);
  const ownerSid = sid("CA", "2"), agent = sid("CA", "3"), participantSid = sid("CA", "8"), conference = sid("CF", "4");
  const firstStream = sid("MZ", "5"), roomStream = sid("MZ", "6"), key = "7".repeat(32);
  const dials = [], moves = [], participants = [], said = [], heard = [], transcriptions = [], unmuted = [], announced = [];
  const saved = Promise.withResolvers();
  const moving = Promise.withResolvers();
  let sessions = 0, model, name = "Alex Example";
  if (scenario === "move refused") name = undefined;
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
        if (scenario === "owner leaves" && id === callSid && !change.twiml?.includes("handoff_return")) await moving.promise;
        return {};
      },
      transcriptions: { async create() { transcriptions.push(id); return { sid: "GTtest" }; } },
    }), { async create(options) { dials.push(options); return { sid: ownerSid }; } }),
    conferences: (place) => ({ async update(change) { announced.push(change); }, participants: Object.assign((id) => ({ async update(change) {
      if (unmuted.length === 0 && scenario === "introduced") { unmuted.push("refused"); throw Error("busy"); }
      unmuted.push([place, id, change]);
    } }), { async create(options) {
      participants.push(options);
      if (scenario === "assistant unavailable") throw Object.assign(Error("no capacity"), { status: 400 });
      return { callSid: participantSid };
    } }) }),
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
    models: { live: "gpt-live-1", delegate: "test", voice: "marin" }, port: 0, principalName: "Alex", outboundName: "Alex Example",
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
    socket.on("message", (raw) => {
      const received = JSON.parse(raw);
      socket.frames.push(received);
      // Twilio returns a mark once the speech sent before it has played.
      if (/^callwright-pause/.test(received.mark?.name)) setTimeout(() => socket.send(raw.toString()), 700);
    });
    await once(socket, "open");
    return socket;
  };
  const frame = (socket, streamSid, event, extra) => socket.send(JSON.stringify({ event, streamSid, ...extra }));

  await provider.placeCall({ dialTo: business, placedBy: "grok", hybrid: true, withTranscript: scenario !== "no transcript", job: {
    call_type: "general_inquiry", target: { business_name: "Lending", phone_number: business },
    scenario_details: { opening_disclosure: "on_request" }, principal: name ? { name } : {},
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

  await event({ type: "session.output_transcript.delta", delta: "I'm calling on" });
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  let second;
  const arrive = async () => {
    const answer = (await post("/handoff/live/agent?key=" + key, { CallSid: agent })).body;
    second = await connect(new URL(answer.match(/<Stream url="([^"]+)"/)[1]).pathname);
    frame(second, roomStream, "start", { start: { callSid: agent, streamSid: roomStream } });
  };
  const hears = !["assistant unavailable", "assistant late", "voicemail", "assistant drops early"].includes(scenario);
  if (scenario !== "assistant late") {   // the assistant is invited while Twilio checks who picked up
    await post(dials[0].statusCallback, { CallSid: ownerSid, CallStatus: "in-progress" });
    await until(() => participants.length, "the early invitation");
    if (hears || scenario === "assistant drops early") { await arrive(); await sleep(50); }
    if (scenario === "assistant drops early") { second.close(); await sleep(50); }
  }
  if (scenario === "voicemail") {
    assert.match((await post(dials[0].url, { CallSid: ownerSid, AnsweredBy: "machine_start" })).body, /<Hangup/);
    await until(() => said.some((text) => /could not join the call/.test(text)), "the apology");
    await arrive();
    await once(second, "close");   // the place is given up, and the call goes on
    assert.equal(provider.isBusy(), true);
    return;
  }
  if (scenario === "they hang up") {   // while Twilio is still checking who picked up
    const left = once(second, "close");
    frame(first, firstStream, "stop");
    const record = await saved.promise;
    await left;
    assert.match((await post(dials[0].url, { CallSid: ownerSid, AnsweredBy: "human" })).body, /<Say>Sorry, the call ended before I could connect you/);
    assert.equal(record.handoff.outcome, "ended_before_connected");
    const { toOutcome } = await import("../src/mcp.mjs");
    const result = toOutcome(record), steps = result.handoff_steps.map(({ step }) => step);
    for (const step of ["handoff.human_confirmed", "handoff.owner_answered", "handoff.assistant_ready", "call.ended"]) assert.ok(steps.includes(step), step);
    assert.ok(result.handoff_steps.every(({ at_ms }) => at_ms >= 0));
    assert.equal(result.end_reason, undefined, "Callwright did not end it");
    assert.equal(provider.isBusy(), false);
    return;
  }
  const picked = (await post(dials[0].url, { CallSid: ownerSid, AnsweredBy: "human" })).body;
  assert.doesNotMatch(picked, /<Gather/);
  assert.equal(/<Say>Connecting you now/.test(picked), !hears, "a line fills the wait only if they can't hear the call");
  assert.match(picked, /<Conference [^>]*muted="true"/, "the owner listens before they are introduced");
  const roomUrl = picked.match(/statusCallback="([^"]+)"/)[1].replaceAll("&amp;", "&");
  for (const wanted of ["leave", "end", "announcement"]) assert.match(picked, new RegExp(`statusCallbackEvent="[^"]*${wanted}`));
  const room = (StatusCallbackEvent, CallSid = "", ParticipantLabel = "") => post(roomUrl, { ConferenceSid: conference, StatusCallbackEvent, CallSid, ParticipantLabel });
  await room("participant-join", ownerSid);
  await until(() => participants.length, "the assistant to be invited");
  await post(dials[0].statusCallback, { CallSid: ownerSid, CallStatus: "in-progress" });
  assert.equal(participants[0].endConferenceOnExit, false);
  assert.equal(participants[0].conferenceStatusCallback, roomUrl, "whoever joins first sets the callback for everyone");
  const callerMoves = () => moves.filter(({ id }) => id === callSid);

  if (scenario.startsWith("assistant drops")) {
    // Its phone line ends while its stream is still open, or its stream closed before that.
    if (scenario === "assistant drops") await room("participant-leave", agent, "agent");
    await until(() => callerMoves().length, "the plain connection");
    assert.match(callerMoves()[0].twiml, /<Say>Thanks for holding/);
    return;
  }
  if (scenario === "assistant unavailable" || scenario === "assistant late") {
    await until(() => callerMoves().length, "the plain connection");
    await post(dials[0].statusCallback, { CallSid: ownerSid, CallStatus: "in-progress" });
    assert.equal(participants.length, 1, "one invitation, even when it failed");
    assert.match(callerMoves()[0].twiml, /<Say>Thanks for holding\. Alex is on the line now\. This call is being transcribed\.<\/Say><Dial>/);
    assert.deepEqual(unmuted, []);
    await room("participant-join", callSid);
    await until(() => unmuted.length, "the owner's microphone");   // the recorded line has named them
    assert.deepEqual(transcriptions, [ownerSid]);
    assert.equal(said.some((text) => /one continuous turn/.test(text)), false);
    assert.deepEqual(moves.filter(({ id }) => id === participantSid), scenario === "assistant late" ? [{ id: participantSid, status: "completed" }] : []);
    first.close();
    await post(callerMoves()[0].statusCallback, { CallSid: callSid, CallStatus: "completed" });
    assert.equal((await saved.promise).handoff.outcome, "bridged");
    return;
  }
  await until(() => first.frames.some((f) => f.event === "mark"), "the check that its sentence has played");
  await sleep(300);
  assert.equal(callerMoves().length, 0, "the assistant finishes its sentence first");
  // The owner already hears both sides, and is not heard.
  second.frames.length = heard.length = 0;
  const them = "sLCw", us = "wMDA", mixed = mixMulaw(Buffer.from(them, "base64"), Buffer.from(us, "base64")).toString("base64");
  assert.equal([them, us].includes(mixed), false);
  await event({ type: "session.output_audio.delta", delta: us });
  frame(first, firstStream, "media", { media: { payload: "/////w==" } });
  frame(first, firstStream, "media", { media: { payload: them } });
  await until(() => second.frames.filter((f) => f.event === "media").length === 2, "the live call in the owner's ear");
  // First what was still waiting to be played when they picked up, then both voices.
  assert.deepEqual(second.frames.filter((f) => f.event === "media").map((f) => [f.streamSid, f.media.payload]), [[roomStream, "AAAAAA=="], [roomStream, mixed]]);
  frame(second, roomStream, "media", { media: { payload: "AAAA" } });
  await sleep(50);
  assert.deepEqual(heard, ["/////w==", them], "only the other person reaches the assistant");
  await until(() => callerMoves().length, "the other person to be moved");
  assert.equal(sessions, 1);

  // Until Twilio really moves them, the assistant and the other person still hear each other.
  heard.length = first.frames.length = 0;
  frame(first, firstStream, "media", { media: { payload: "AAAA" } });
  await until(() => heard.includes("AAAA"), "their voice during the move");
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  await until(() => first.frames.some((f) => f.event === "media" && f.streamSid === firstStream), "speech during the move");
  heard.length = 0;

  if (scenario === "owner leaves") {
    frame(first, firstStream, "stop");
    first.close();
    await until(() => session.metadata.streamSid === roomStream, "the assistant to change streams");
    const left = once(second, "close");
    await post(dials[0].statusCallback, { CallSid: ownerSid, CallStatus: "completed" });
    moving.resolve();
    await left;
    await until(() => callerMoves().length > 1, "the other person to be brought back");
    assert.match(callerMoves()[1].twiml, /handoff_return=1/);
    assert.equal(provider.isBusy(), true, "the call goes on");
    return;
  }
  if (scenario === "move refused") {
    assert.match(said.join(" "), /the person I'm calling for/i);
    assert.doesNotMatch(said.join(" "), /Alex/, "a name left out of the call is not spoken");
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
  await until(() => session.metadata.streamSid === roomStream, "the assistant to change streams");
  frame(second, roomStream, "media", { media: { payload: "AAAA" } });
  await until(() => heard.length, "audio from the conference");
  assert.equal(heard[0], "////", "the owner alone in the room is not mistaken for the other person");
  assert.equal(said.some((text) => /one continuous turn/.test(text)), false);
  await room("participant-join", callSid);
  const intro = said.find((text) => /one continuous turn/.test(text));
  assert.match(intro, /Alex has joined, and both people can hear you now/);
  assert.match(intro, /one continuous turn/);
  if (scenario === "introduction cut off" || scenario === "no transcript") {
    const cut = scenario === "introduction cut off";
    assert.equal(/on this transcribed call/.test(intro), cut);
    await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
    await event({ type: "session.output_transcript.delta", delta: "Thanks for holding. Alex is on the line now. Alex, this is Maria in lending" + (cut ? " on this" : ".") });
    const answered = new Set();
    const closed = once(second, "close");
    const echo = setInterval(() => {   // Twilio returns each mark once it has played
      for (const f of second.frames) if (f.event === "mark" && !answered.has(f)) { answered.add(f); second.send(JSON.stringify(f)); }
    }, 20);
    await closed;
    clearInterval(echo);
    await room("participant-leave", agent, "agent");
    await until(() => unmuted.length, "the owner's microphone");
    assert.deepEqual(unmuted, [[conference, ownerSid, { muted: false }]]);
    await sleep(50);
    assert.deepEqual(transcriptions, []);
    assert.equal(announced.length, cut ? 1 : 0);
    if (cut) {
      assert.match((await post(new URL(announced[0].announceUrl).pathname, { ConferenceSid: conference })).body, /This call is being transcribed/);
      assert.deepEqual(transcriptions, [], "not before the recorded notice has played");
      await room("announcement-end");
      await until(() => transcriptions.length, "the transcript");
    }
    await post(callerMoves()[0].statusCallback, { CallSid: callSid, CallStatus: "completed" });
    await saved.promise;
    return;
  }
  assert.match(intro, /"Thanks for holding\. Alex is on the line now\. Alex, this is \[the person you called\] on this transcribed call\."/);
  assert.match(intro, /If they gave their name, say it with their desk or business/);
  assert.match(intro, /asked you something you have not answered yet/);
  heard.length = 0;
  frame(second, roomStream, "media", { media: { payload: "AAAA" } });
  await until(() => heard.length, "audio during the introduction");
  assert.deepEqual(heard, ["////"], "someone talking over the introduction does not cut it off");
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  await sleep(50);
  assert.deepEqual(unmuted, [], "the other person can't hear the owner before the introduction");
  await event({ type: "session.output_transcript.delta", delta: " behalf of Alex. Alex is on the line now. Alex, this is Maria from lending" });
  await sleep(50);
  assert.equal(second.frames.some((f) => f.event === "mark"), false, "not before the notice");
  await event({ type: "session.output_transcript.delta", delta: " on this transcribed call." });
  for (let i = 0; i < 5; i++) {   // the text came first, and the sound is still on its way
    await sleep(100);
    await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  }
  assert.equal(second.frames.some((f) => f.event === "mark"), false, "not while it is still speaking");
  await until(() => second.frames.some((f) => f.event === "media" && f.streamSid === roomStream), "speech in the conference");
  const marks = () => second.frames.filter((f) => f.event === "mark");
  await until(() => marks().length, "the check that the introduction has played");
  const early = marks()[0];
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });   // more sound, after the check went out
  second.send(JSON.stringify(early));
  await sleep(50);
  assert.deepEqual(unmuted, [], "the words are still playing");
  await until(() => marks().length > 1, "a new check");
  second.send(JSON.stringify(marks()[1]));
  await until(() => unmuted.length > 1, "the owner's microphone, after one refusal");
  assert.deepEqual(unmuted[1], [conference, ownerSid, { muted: false }]);
  assert.deepEqual(transcriptions, []);
  await until(() => marks().length > 2, "the goodbye");
  const sounds = () => second.frames.filter((f) => f.event === "media").length, before = sounds();
  await event({ type: "session.output_audio.delta", delta: "AAAAAA==" });
  await until(() => sounds() > before, "sound that comes after its text");
  second.send(JSON.stringify(marks()[2]));
  await until(() => marks().length > 3, "a later check that it has played");
  assert.equal(second.readyState, second.OPEN, "the assistant stays until then");
  const closed = once(second, "close");
  second.send(JSON.stringify(marks()[3]));
  await closed;
  assert.deepEqual(transcriptions, []);
  await room("participant-leave", agent, "agent");
  await until(() => transcriptions.length, "the transcript");
  assert.deepEqual(transcriptions, [ownerSid]);
  assert.equal(provider.isBusy(), true, "the two people keep talking");
  assert.deepEqual(await provider.hangUp(callSid, "grok"), { status: "owner_connected" });
  await post(callerMoves()[0].statusCallback, { CallSid: callSid, CallStatus: "completed" });
  const record = await saved.promise;
  assert.equal(record.handoff.outcome, "bridged");
  assert.match(record.transcript.map(({ text }) => text).join(" "), /Maria in lending.*I'm calling on behalf of Alex.*on this transcribed call/);
  assert.equal(provider.isBusy(), false);
});

test("two voices are mixed into one stream", () => {
  const quiet = Buffer.from([0xff, 0xff, 0xff]), loud = Buffer.from([0x80, 0x00, 0xc5]);
  assert.deepEqual([...mixMulaw(quiet, loud)], [...loud]);
  assert.deepEqual([...mixMulaw(loud, quiet)], [...loud]);
  assert.deepEqual([...mixMulaw(loud, loud)].slice(0, 2), [0x80, 0x00], "too loud is clipped, not wrapped");
  assert.equal(mixMulaw(loud, Buffer.alloc(0)).length, 3);
  for (let byte = 0; byte < 256; byte++) if (byte !== 0x7f) assert.equal(mixMulaw(Buffer.from([byte]), Buffer.from([0xff]))[0], byte);
});
