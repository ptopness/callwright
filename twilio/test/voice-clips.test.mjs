import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import twilio from "twilio";
import { createVoiceClips } from "../src/voice-clips.mjs";
import { createHandoffController } from "../src/handoff-controller.mjs";
import { createLiveConference } from "../src/live-conference.mjs";

const domain = "voice.example.test", authToken = "test-auth-placeholder";
const NOTICE = "This call is being transcribed.";
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function wav(bytes = 9600) {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.write("WAVEfmt ", 8, "latin1"); head.write("data", 36, "latin1");
  head.writeUInt32LE(0xffffffff, 4); head.writeUInt32LE(0xffffffff, 40);
  return Buffer.concat([head, Buffer.alloc(bytes)]);
}
// Reads the script back, unless the test says otherwise.
function clips({ read = (text) => text, ok = true, audio = wav() } = {}) {
  const requests = [], logs = [];
  const voice = createVoiceClips({
    apiKey: "test-openai-placeholder", model: "gpt-audio-1.5", voice: "marin", domain,
    log: (event, data) => logs.push({ event, ...data }),
    async fetch(_url, { body }) {
      const request = JSON.parse(body);
      requests.push(request);
      return { ok, status: ok ? 200 : 500, async json() {
        return { choices: [{ message: { audio: { transcript: read(request.messages.at(-1).content), data: audio.toString("base64") } } }] };
      } };
    },
  });
  return { voice, requests, logs };
}
const get = (app, xml) => app.inject({ method: "GET", url: new URL(xml.match(/<Play>([^<]+)/)[1]).pathname });
function signedPost(app, url, form = {}) {
  return app.inject({ method: "POST", url, payload: new URLSearchParams(form).toString(), headers: {
    "content-type": "application/x-www-form-urlencoded",
    "x-twilio-signature": twilio.getExpectedTwilioSignature(authToken, "https://" + domain + url, form),
  } });
}
function server(t) {
  const app = Fastify();
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" },
    (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body))));
  t.after(() => app.close());
  return app;
}

test("a ready recording replaces Twilio's voice, and a response never mixes the two", async (t) => {
  const { voice, requests } = clips();
  const app = server(t);
  voice.attach(app);
  const xml = "<Response><Say>Hello from A &amp; B.</Say><Say>Press one.</Say><Hangup/></Response>";
  voice.prepare("Hello from A & B.", ["Press one."]);
  assert.equal(voice.render(xml), xml, "a recording that is not ready never holds up the call");
  await tick();
  const spoken = voice.render(xml);
  assert.match(spoken, /^<Response><Play>https:\/\/voice\.example\.test\/voice\/[^<]+<\/Play><Play>[^<]+<\/Play><Hangup\/><\/Response>$/);
  assert.equal(voice.fetched(spoken), false);
  for (const [, url] of spoken.matchAll(/<Play>([^<]+)/g)) {
    const reply = await app.inject({ method: "GET", url: new URL(url).pathname });
    assert.equal(reply.headers["content-type"], "audio/wav");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.rawPayload.readUInt32LE(4), reply.rawPayload.length - 8);
    assert.equal(reply.rawPayload.readUInt32LE(40), 9600);
  }
  assert.equal(voice.fetched(spoken), true);
  assert.equal(voice.fetched(xml), true);
  assert.equal((await app.inject({ method: "GET", url: "/voice/unknown" })).statusCode, 404);

  const mixed = "<Response><Say>Press one.</Say><Say>Not recorded.</Say></Response>";
  assert.equal(voice.render(mixed), mixed);
  voice.prepare("Press one.");
  assert.equal(requests.length, 2, "a line is recorded once");
  assert.equal(requests[0].store, false);
  assert.equal(requests[0].audio.voice, "marin");
});

test("a recording with other words, no audio or an error is never used, and its text is not logged", async () => {
  for (const options of [{ read: () => "Sure, here is the line." }, { audio: wav(10) }, { audio: Buffer.from("no") }, { ok: false }]) {
    const { voice, requests, logs } = clips(options);
    const xml = `<Response><Say>${NOTICE}</Say></Response>`;
    voice.prepare(NOTICE);
    await tick();
    assert.equal(voice.render(xml), xml);
    assert.equal(logs.length, 1);
    assert.doesNotMatch(JSON.stringify(logs), /transcribed/);
    voice.prepare(NOTICE);
    assert.equal(requests.length, 2, "a later call tries again");
  }
  assert.equal(createVoiceClips({}).enabled, false);
});

for (const heard of [true, false]) test("an outgoing handoff speaks in one voice and needs the notice to be fetched, heard " + heard, async (t) => {
  const { voice } = clips();
  const app = server(t);
  voice.attach(app);
  const dials = [], updates = [], joins = [];
  const controller = createHandoffController({
    enabled: true, principalName: "Alex", ownerNumber: "+15550001111", fromNumber: "+15550009999",
    publicDomain: domain, authToken, canTranscribe: () => true, voice,
    onConnected: (_call, _sid, options) => joins.push(options),
    telephony: { async dial(params) { dials.push(params); return "CAowner"; }, async update(_sid, twiml) { updates.push(twiml); }, async hangup() {} },
  });
  await controller.attach(app);
  const attempt = controller.begin({ callSid: "CAcaller", direction: "outbound", hybrid: true, job: { business_name: "Hotel" } }, { source: "hybrid" }).attempt_id;
  await tick();
  assert.equal(dials[0].twiml, undefined);
  const prompt = dials[0].url.slice(("https://" + domain).length);
  assert.equal((await app.inject({ method: "POST", url: prompt })).statusCode, 403);
  assert.match((await signedPost(app, prompt)).body, /<Gather [^>]*><Play>[^<]+<\/Play><Play>[^<]+<\/Play><\/Gather>/);
  const joining = (await signedPost(app, "/handoff/owner-digit?attempt=" + attempt, { Digits: "1", CallSid: "CAowner" })).body;
  assert.match(joining, /<Play>[^<]+<\/Play><Dial><Conference/);
  const join = (CallSid) => controller.onOwnerConferenceJoin({ StatusCallbackEvent: "participant-join", CallSid, ConferenceSid: "CF1" }, attempt);
  join("CAowner");
  await tick();
  assert.match(updates[0], /<Play>[^<]+<\/Play><Dial><Conference/);
  if (heard) await get(app, updates[0]);
  join("CAcaller");
  assert.deepEqual(joins, [{ transcribe: heard }], "no transcript when the other person was not told");
  assert.match((await signedPost(app, "/handoff/owner-prompt?attempt=stale")).body, /<Hangup/);
});

for (const fetches of [[true], [false, true], [false, false]]) test("a live conference repeats a notice that Twilio could not fetch, fetched " + fetches, async (t) => {
  const { voice } = clips();
  const app = server(t);
  voice.attach(app);
  const parent = "CA" + "1".repeat(32), owner = "CA" + "2".repeat(32), ConferenceSid = "CF" + "3".repeat(32);
  const announced = [], started = [];
  const live = createLiveConference({
    settings: { appSid: "AP" + "4".repeat(32), routeKey: "5".repeat(32) }, domain, authToken, voice,
    client: () => ({ conferences: () => ({
      async update({ announceUrl }) { announced.push(announceUrl.slice(("https://" + domain).length)); },
      participants: { async create() {} },
    }) }),
    instruct() {}, ownerJoined() {}, onTranscriptionNotice: () => started.push("transcribing"),
  });
  await live.attach(app);
  const room = live.open({ callSid: parent, called: "+15550001111" });
  t.after(() => live.finish(room, Date.now()));
  room.attempt = { warm: { accepted: true, transcribe: true, targetSid: owner } };
  const event = (StatusCallbackEvent, ParticipantLabel = "", CallSid = "") =>
    signedPost(app, "/handoff/live/events/" + room.id, { ConferenceSid, StatusCallbackEvent, ParticipantLabel, CallSid });
  await event("participant-join", "caller", parent);
  await event("participant-join", "owner", owner);
  await tick();
  await event("participant-leave", "agent");
  for (const [index, reached] of fetches.entries()) {
    assert.equal(announced.length, index + 1);
    // The second try uses Twilio's own voice, which has nothing to fetch.
    const xml = index === 0 || reached ? (await signedPost(app, announced[index])).body : "";
    assert.equal(/<Play>/.test(xml), index === 0);
    if (index === 0 && reached) await get(app, xml);
    await event("announcement-end");
  }
  assert.equal(announced.length, fetches.length);
  assert.deepEqual(started, fetches.at(-1) ? ["transcribing"] : []);
});
