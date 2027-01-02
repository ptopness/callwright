import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GPTLiveProvider, TACConfig, VoiceChannel } from "twilio-agent-connect";
import { hyatt } from "./fixtures/hyatt.mjs";

for (const [earlyReply, joins] of [[true], ["asks to hold"], [false], [false, "both"], [false, "both, with a transcript"], [false, "owner only"], [false, "after losing the stream"]]) test("hybrid rings once and asks to hold after Hyatt pickup, early reply=" + earlyReply + (joins ? ", joined: " + joins : ""), {timeout: 20000}, async t => {
  const greeting = "This is Maria, good afternoon";
  const owner = "+12025550111", hotel = "+12025550112", from = "+12025550113";
  process.env.CALLWRIGHT_RESULTS_DIR = mkdtempSync(path.join(tmpdir(), "hybrid-"));
  process.env.CALLWRIGHT_ALLOWED_NUMBERS = [owner, hotel].join(",");
  process.env.OPENAI_API_KEY = "offline";
  // The ordinary cap passes before the person answers. It must not end a hybrid call.
  process.env.CALLWRIGHT_MAX_CALL_MS = "1000";
  process.env.CALLWRIGHT_SMS_PROGRAM_NAME = "Example Personal Assistant";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test", domain = "voice.invalid";
  const callSid = "CA" + "4".repeat(32), ownerSid = "CA" + "5".repeat(32);
  const session = { metadata: { streamSid: "stream", transcript: [] } };
  let model, config, request, carrier = () => {};
  const dials = [], messages = [], texts = [], moves = [], transcriptions = [];
  const withTranscript = ["both, with a transcript", "owner only"].includes(joins);
  const optedOut = joins === "after losing the stream";   // asked for no transcript when placing the call
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "offline", phoneNumber: from, phoneNumbers: [from], voicePublicDomain: domain,
  }));
  t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation", async function (args) {
    model = this.provider; config = args; return { callSid };
  });
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((sid) => ({
      update: async (change) => { moves.push(change); return carrier(change); },
      transcriptions: { create: async () => { transcriptions.push(sid); return { sid: "GTtest" }; } },
    }), {
      async create(options) { dials.push(options); return { sid: ownerSid }; },
    }),
    messages: { async create(options) { texts.push(options); return { sid: "SMtest" }; } },
  }));
  let callEnded;
  t.mock.method(VoiceChannel.prototype, "onCallEnded", (handler) => { callEnded = handler; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", () => session);
  t.mock.method(GPTLiveProvider.prototype, "dispatchModelEvent", async () => {});
  t.mock.method(GPTLiveProvider.prototype, "modelSend", (_id, event) => messages.push(event.content));
  t.mock.method(GPTLiveProvider.prototype, "getWebSocket", () => null);
  t.mock.method(globalThis, "fetch", async (_url, { body }) => {
    request = JSON.parse(body);
    if (request.text.format.name === "call_analysis") return { ok: false, status: 503 };
    const text = JSON.parse(request.input[1].content).current_incoming_transcript;
    const result = { action: "human", quote: text.includes(greeting) ? greeting : text.trim(), livePerson: text.includes(greeting) };
    return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
  });
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "test", voice: "marin" },
    port: 0, principalName: "Alex", outboundName: "Alex Example", ownerObjectPronoun: "him",
    handoffTarget: owner, handoffScreenFirst: true,
    handoffSms: true, outboundSms: true, smsFrom: from, smsAllowlist: [],
    smsConsentFile: path.join(process.env.CALLWRIGHT_RESULTS_DIR, "consent.json"),
    twilio: { authToken: secret, publicDomain: domain, callerIdOptions: [from], callFrom: from },
  }, { log() {}, checkVoice: async () => {} });
  t.after(() => provider.fastify.close());
  const job = { call_type: "general_inquiry", target: { business_name: "Hotel", phone_number: hotel },
    scenario_details: { opening_disclosure: "on_request" },
    principal: { name: "Alex Example" }, request: { summary: "Connect me with reception.", opening_ask: "May I speak with reception?" } };
  await provider.placeCall({ job, dialTo: hotel, placedBy: "grok", hybrid: true, ...(optedOut && { withTranscript: false }) });
  const taken = joins === "both";   // another call is using the one transcript
  if (taken) provider.notetaker.attach({ callSid: "CA" + "6".repeat(32), ownerSid: "CA" + "7".repeat(32), party: "Other", direction: "outbound", client: "grok" });
  const notOffered = optedOut || taken;
  assert.equal(config.callOptions.timeLimit, 14400);
  assert.match(config.sessionConfig.instructions, /live person/);
  assert.match(config.sessionConfig.instructions, /still does not understand your short retry, ask for a representative/);
  assert.match(config.sessionConfig.instructions, /Do not ask that person for a desk/);
  // Whoever answers is asked to hold, and is not asked for reception first.
  assert.match(config.sessionConfig.instructions, /say exactly: "Hi, I'm calling on behalf of Alex Example\. Could you hold for just a moment while I bring him on the line\?"/);
  assert.match(config.sessionConfig.instructions, /If asked whether you are AI, automated, or human, say clearly that you are an AI assistant/);
  assert.doesNotMatch(config.sessionConfig.instructions, /based on: May I speak with reception/);
  const hold = "Hi, I'm calling on behalf of Alex Example. Could you hold for just a moment while I bring him on the line?";
  const send = delta => model.dispatchModelEvent(callSid, session, {type:"session.input_transcript.delta", delta});
  await model.dispatchModelEvent(callSid, session, { type: "session.started" });
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await send(hyatt[0][1]);
  await wait(2200);
  assert.equal(dials.length, 0);
  assert.ok(request.text.format.schema.required.includes("livePerson"));
  const audio = delta => model.dispatchModelEvent(callSid, session, { type: "session.output_audio.delta", delta });
  if (earlyReply) await model.dispatchModelEvent(callSid, session, { type: "session.output_transcript.delta", delta: "Could you hold on? " });   // said to the bot, not to the person
  await audio("AAAAAA=="); // A spoken response to the bot is not a human greeting.
  await wait(800);
  await send("Please wait for the next available agent, or press This is Maria, good");
  await audio(earlyReply ? "AAAAAA==" : "/////w==");
  await send(" afternoon");
  if (earlyReply) await model.dispatchModelEvent(callSid, session, {
    type: "session.output_transcript.delta", delta: earlyReply === true ? "Hi, I'm calling on behalf of Alex Example. Could I speak with someone at the front desk, please?" : hold,
  });
  // The 500 ms poll must detect this even with no simulated Twilio media
  // frames. The regular settled decision needs 1700 ms before it can run.
  await wait(1300);
  assert.deepEqual(request.text.format.schema.properties.action.enum, ["human", "wait"]);
  assert.deepEqual(dials.map(x => [x.from, x.to]), [[from, owner]]);
  assert.equal(provider.realtimeHandoff.snapshot().source, "hybrid");
  // A reply under way is left to finish before the assistant is told to ask them to hold.
  if (earlyReply === true) {
    assert.doesNotMatch(messages.join(" "), /not asked this person to hold/);
    await wait(1200);
  }
  const expected = earlyReply ? "Could you hold for just a moment while I bring him on the line?" : hold;
  assert.equal(messages.filter(msg => msg?.includes(`"${expected}"`)).length, earlyReply === "asks to hold" ? 0 : 1);
  if (earlyReply) assert.doesNotMatch(messages.join(" "), /calling on behalf of/);
  assert.doesNotMatch(messages.join(" "), /Connecting you to/);
  assert.doesNotMatch(config.sessionConfig.instructions, /ask them to stay on while you connect/);
  // The owner's text needs no general allowlist entry, and arrives while the phone rings.
  assert.equal(dials[0].twiml, undefined, "no brief and no key on a call the owner asked for");
  assert.equal(dials[0].machineDetection, "Enable");
  const pickup = () => provider.realtimeHandoff.onOwnerPickup({ AnsweredBy: "human", CallSid: ownerSid });
  provider.realtimeHandoff.onOwnerStatus({ CallSid: ownerSid, CallStatus: "initiated", To: owner }, provider.realtimeHandoff.snapshot().attempt_id);
  await wait(20);
  assert.deepEqual(texts.map(({ to, from }) => [to, from]), [[owner, from]]);
  assert.match(texts[0].body, /Reached a person - Maria at Hotel\./);
  const rejected = Object.assign(Error("rejected"), { status: 400 });
  if (joins) {
    const { realtimeHandoff } = provider, attempt = realtimeHandoff.snapshot().attempt_id;
    // The owner waits while a hang-up is under way. If Twilio refuses it, they join.
    let refuse;
    carrier = () => new Promise((_, reject) => { refuse = reject; });
    const hangingUp = provider.hangUp(callSid, "grok");
    const answered = pickup();
    await wait(20);
    assert.equal(realtimeHandoff.snapshot().phase, "ringing");
    refuse(rejected);
    assert.deepEqual(await hangingUp, { status: "failed" });
    carrier = () => {};
    const joined = await answered;
    assert.match(joined, /<Conference/);
    assert.equal(/with a transcript/.test(joined), !notOffered);
    // Accepting is enough: from here on the call belongs to the owner.
    const refused = { status: "owner_connected" };
    assert.deepEqual(await provider.hangUp(callSid, "grok"), refused);
    const join = CallSid => realtimeHandoff.onOwnerConferenceJoin({ StatusCallbackEvent: "participant-join", ConferenceSid: "CF1", CallSid }, attempt);
    session.callSid = callSid;
    session.metadata.transcript = [{ role: "user", text: greeting }];
    const lost = joins === "after losing the stream";
    if (lost) {
      await callEnded(session);
      assert.equal(realtimeHandoff.snapshot().phase, "bridging");
      assert.equal(provider.isBusy(), true);
    }
    join(ownerSid);
    // They are moved once nobody has spoken for a moment.
    for (let i = 0; i < 100 && realtimeHandoff.snapshot().outcome !== "bridged"; i++) await wait(20);
    assert.equal(realtimeHandoff.snapshot().outcome, "bridged");
    assert.deepEqual(await provider.hangUp(callSid, "grok"), refused);
    // The caller can still hang up during the announcement, before they join.
    if (joins !== "owner only") join(callSid);
    await wait(20);
    // The person hears the notice before joining, and only then does it start.
    assert.equal(moves.some(({ twiml }) => /This call is being transcribed\.<\/Say><Dial>/.test(twiml || "")), withTranscript);
    assert.deepEqual(transcriptions, withTranscript && joins !== "owner only" ? [ownerSid] : []);
    if (withTranscript && joins !== "owner only") {
      assert.equal(provider.notetaker.read(callSid, "grok").transcription, "active");
      assert.equal(provider.notetaker.read(callSid, "other"), null);
    }
    if (!lost) await callEnded(session);
    realtimeHandoff.onCallerStatus({ CallSid: callSid, CallStatus: "completed" }, attempt);
    await wait(50);
    assert.match(request.input[1].content, joins !== "owner only" ? /user accepted and joined the call/ : /user never joined the call/);
    return;
  }
  // A hang-up whose response was lost may still land, even after a refused retry.
  for (const error of [Error("socket hang up"), rejected]) {
    carrier = () => { throw error; };
    assert.deepEqual(await provider.hangUp(callSid, "grok"), { status: "failed" });
    assert.match(await pickup(), /<Hangup/);
  }
  carrier = () => {};
  provider.realtimeHandoff.onOwnerStatus({ CallSid: ownerSid, CallStatus: "no-answer" }, provider.realtimeHandoff.snapshot().attempt_id);
  assert.equal(provider.realtimeHandoff.snapshot().resumed_message_taking, false);
  assert.ok(messages.some(msg => msg?.includes("end_call")));
  await send(greeting);
  await wait(2000);
  assert.equal(dials.length, 1);
});
