import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import twilio from "twilio";
import { TACConfig } from "twilio-agent-connect";

process.env.CALLWRIGHT_SMS_PROGRAM_NAME = "Example Personal Assistant";

test("a saved match falls back and releases the call slot if media never arrives", { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-handoff-provider-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const publicDomain = "voice.example.test";
  const primary = "+12025550113";
  const tollFree = "+18665550114";
  const target = "+12025550111";
  const caller = "+12025550112";
  const callSid = "CA" + "1".repeat(32);
  const released = Promise.withResolvers();
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: primary, phoneNumbers: [primary, tollFree],
    voicePublicDomain: publicDomain,
  }));
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, handoffTarget: target, twilio: { authToken: secret, publicDomain, callerIdOptions: [primary, tollFree] },
  }, {
    log(event) { if (event === "[callwright] inbound.media_timeout") released.resolve(); },
  });
  t.after(() => provider.fastify.close());
  await provider.start();
  assert.equal(provider.handoff.arm({ caller, destination: target }).status, "armed");
  const inbound = { CallSid: callSid, From: caller, To: tollFree };
  function post(url, params, signed = true) {
    return provider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: {
        host: publicDomain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        ...(signed && { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + publicDomain + url, params) }),
      },
    });
  }
  assert.equal((await post("/twiml", inbound, false)).statusCode, 403);
  const answered = await post("/twiml", inbound);
  assert.equal(answered.statusCode, 200);
  assert.match(answered.body, /<Connect>/);
  assert.doesNotMatch(answered.body, /<Dial/);
  assert.equal(provider.isBusy(), true);
  assert.equal(provider.handoff.list().rules.length, 1);
  const next = { ...inbound, CallSid: "CA" + "a".repeat(32), From: "+12025550199" };
  assert.match((await post("/twiml", next)).body, /on another call/);

  const clock = t.mock.method(Date, "now", () => Date.prototype.getTime.call(new Date()) + 21_000);
  await released.promise;
  clock.mock.restore();
  assert.equal(provider.isBusy(), false);
  assert.equal(provider.handoff.list().rules.length, 1);
  assert.match((await post("/twiml", next)).body, /<Connect>/);
});

test("an accepted warm handoff that loses the target resumes the original message", async (t) => {
  const { VoiceChannel } = await import("twilio-agent-connect");
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-resume-provider-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const publicDomain = "voice.example.test";
  const primary = "+12025550113";
  const target = "+12025550111";
  const caller = "+12025550112";
  const callSid = "CA" + "2".repeat(32);
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: primary, phoneNumbers: [primary],
    voicePublicDomain: publicDomain,
  }));
  const legSid = "CA" + "3".repeat(32);
  const conferenceSid = "CF" + "4".repeat(32);
  const updates = [];
  const callerMoved = Promise.withResolvers();
  const dials = [];
  const outcomes = [];
  const messages = [];
  let closeStream;
  let channel;
  let session = { callSid, metadata: { streamSid: "old-media", transcript: [] } };
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function (fn) { channel = this; closeStream = fn; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", () => session);
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((id) => ({
      async update(options) {
        updates.push({ id, ...options });
        if (id === callSid) callerMoved.resolve();
      },
    }), {
      async create(options) { dials.push(options); return { sid: legSid }; },
    }),
  }));
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, timezone: "UTC", principalName: "Alex", handoffTarget: target,
    twilio: { authToken: secret, publicDomain, callerIdOptions: [primary] },
  }, {
    log() {}, onInboundMessage(event) { messages.push(event); }, onHandoffResult(result) { outcomes.push(result); },
  });
  t.after(() => provider.fastify.close());
  await provider.start();
  const prompts = [];
  t.mock.method(channel.provider, "modelSend", (_id, event) => { if (event.content) prompts.push(event.content); });
  const inbound = { CallSid: callSid, From: caller, To: primary };
  function post(url, params) {
    return provider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: { host: publicDomain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + publicDomain + url, params) },
    });
  }
  assert.match((await post("/twiml", inbound)).body, /<Connect>/);
  await channel.provider.dispatchModelEvent(callSid, session, { type: "session.started" });
  await channel.provider.dispatchModelEvent(callSid, session, { type: "session.input_transcript.delta", delta: "This is Sarah from Kia service." });
  assert.deepEqual(messages.map(({ call_id, phase }) => [call_id, phase]), [[callSid, "answered"]]);

  const request = { callId: callSid, destination: target, key: "kia-routing-2" };
  const connected = await provider.handoff.connect(request);
  assert.equal(connected.phase, "answered");
  assert.equal(provider.handoff.connect(request).status, "duplicate");
  assert.equal(dials.length, 1);
  assert.match(dials[0].twiml, /<Say>Callwright is connecting an incoming caller\.<\/Say><Say>Press one to accept/);
  assert.equal(dials[0].to, target);
  assert.equal(updates.length, 0, "the caller stays on the realtime stream while Phil's phone rings");
  assert.ok(prompts.some((text) => text.includes("Connecting you to Alex now.")));
  const statusUrl = new URL(dials[0].statusCallback);
  await post(statusUrl.pathname + statusUrl.search, { CallSid: legSid, CallStatus: "completed" });
  assert.ok(prompts.some((text) => text.includes("didn't pick up")));
  assert.equal(outcomes[0].resumed_message_taking, true);
  assert.equal(outcomes[0].outcome, "no_answer");
  assert.equal(messages.length, 1);
  assert.match(provider.getLiveTranscript(callSid).transcript[0].text, /Sarah from Kia/);
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ output_text: "{}" }) }));
  await closeStream(session);
  const saved = provider.getOutcome(callSid).record;
  assert.equal(saved.handoff.outcome, "no_answer");
  assert.deepEqual(saved.transcript.map(({ text }) => text), ["This is Sarah from Kia service."]);
});


test("screen-first mode rings only after the active inbound caller gives their name and asks to speak", async (t) => {
  const { VoiceChannel } = await import("twilio-agent-connect");
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-screen-first-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const publicDomain = "voice.example.test";
  const primary = "+12025550113";
  const target = "+12025550111";
  const caller = "+12025550112";
  const callSid = "CA" + "5".repeat(32);
  const ownerSid = "CA" + "6".repeat(32);
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: primary, phoneNumbers: [primary],
    voicePublicDomain: publicDomain,
  }));
  let channel;
  const dials = [];
  const messages = [];
  const session = { callSid, metadata: { streamSid: "test-media", transcript: [] } };
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function () { channel = this; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", () => session);
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: { async create(options) { dials.push(options); return { sid: ownerSid }; } },
    messages: { async create(options) { messages.push(options); return new Promise(() => {}); } },
  }));
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, principalName: "Alex", handoffTarget: target, handoffScreenFirst: true,
    handoffSms: true, outboundSms: true, smsFrom: primary, smsConsentFile: path.join(dir, "consent.json"),
    twilio: { authToken: secret, publicDomain, callerIdOptions: [primary] },
  }, { log() {} });
  t.after(() => provider.fastify.close());
  await provider.start();
  const modelEvents = [];
  t.mock.method(channel.provider, "modelSend", (_id, event) => modelEvents.push(event));
  function post(url, params) {
    return provider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: { host: publicDomain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + publicDomain + url, params) },
    });
  }
  async function askTool(callId, args) {
    await channel.provider.handleFunctionCall(callId, {
      name: "request_screened_handoff", call_id: "delegated-request", arguments: JSON.stringify(args),
    });
    const result = modelEvents.findLast((event) => event.item?.type === "function_call_output");
    return JSON.parse(result.item.output);
  }
  assert.match((await post("/twiml", { CallSid: callSid, From: caller, To: primary })).body, /<Connect>/);
  await channel.provider.dispatchModelEvent(callSid, session, { type: "session.started" });
  assert.deepEqual(provider.handoff.connect({ callId: callSid, destination: target }), { status: "caller_request_required" });
  const request = { request_quote: "Can I speak with Alex?", caller_name: "Cathy", reason: "an appointment", organization: "Harbor Repairs" };

  session.metadata.transcript = [{ role: "user", text: "Cathy here, calling about an appointment." }];
  assert.deepEqual(await askTool(callSid, request), { status: "screening_incomplete" });
  assert.equal(dials.length, 0);
  session.metadata.transcript = [
    { role: "user", text: "Can I speak with Alex?" },
    { role: "assistant", text: "Could I have your name?" },
    { role: "user", text: "I won't give my name. It's about an appointment." },
  ];
  assert.deepEqual(await askTool(callSid, { ...request, caller_name: "" }), { status: "screening_incomplete" });
  assert.equal(dials.length, 0);
  session.metadata.transcript = [
    { role: "user", text: "Can I speak with Alex?" },
    { role: "assistant", text: "May I have your name?" },
    { role: "user", text: "Cathy from Harbor Repairs." },
    { role: "assistant", text: "What is the call about?" },
    { role: "user", text: "It's about an appointment." },
    { role: "user", text: "Can you still hear me?" },
  ];
  assert.deepEqual(await askTool("CA" + "a".repeat(32), request), { status: "call_not_ready" });
  assert.equal(dials.length, 0);
  assert.deepEqual(await askTool(callSid, { ...request, reason: "scheduling a visit" }), { status: "screening_incomplete" });
  assert.equal(dials.length, 0);
  assert.equal((await askTool(callSid, request)).source, "screened_caller");
  assert.equal((await askTool(callSid, request)).status, "duplicate");
  await new Promise(setImmediate);
  assert.equal(messages.length, 0);
  const started = new URL(dials[0].statusCallback);
  await post(started.pathname + started.search, { CallSid: ownerSid, CallStatus: "initiated", To: target });
  await new Promise(setImmediate);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, target);
  assert.equal(messages[0].from, primary);
  assert.match(messages[0].body, /Cathy/);
  assert.match(messages[0].body, /Harbor Repairs/);
  assert.match(messages[0].body, /an appointment/);
  assert.doesNotMatch(messages[0].body, /Can I speak/);
  assert.equal(dials.length, 1);
  assert.equal(dials[0].to, target);
  assert.match(dials[0].twiml, /<Say>The caller says their name is Cathy, from Harbor Repairs\. Reason for the call: an appointment\.<\/Say><Say>Press one to accept/);
  assert.ok(modelEvents.some((event) => event.content?.includes("Connecting you to Alex now.")));
  const status = new URL(dials[0].statusCallback);
  await post(status.pathname + status.search, { CallSid: ownerSid, CallStatus: "completed" });
  assert.equal(dials.length, 1);
  assert.equal(modelEvents.filter((event) => event.content?.includes("didn't pick up")).length, 1);
  assert.equal(provider.isBusy(), true);
});

test("a saved rule keeps the caller on the realtime stream, briefs the owner and connects on press 1", async (t) => {
  const { VoiceChannel } = await import("twilio-agent-connect");
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-saved-rule-realtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const publicDomain = "voice.example.test";
  const primary = "+12025550113";
  const target = "+12025550111";
  const caller = "+12025550112";
  const callSid = "CA" + "7".repeat(32);
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: primary, phoneNumbers: [primary],
    voicePublicDomain: publicDomain,
  }));
  const dials = [], updates = [];
  const ownerSid = "CA" + "8".repeat(32);
  let channel;
  const session = { callSid, metadata: { streamSid: "saved-media", transcript: [] } };
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function () { channel = this; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", () => session);
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((id) => ({ async update(options) { updates.push({ id, ...options }); } }), {
      async create(options) { dials.push(options); return { sid: ownerSid }; },
    }),
  }));
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, principalName: "Alex", handoffTarget: target,
    twilio: { authToken: secret, publicDomain, callerIdOptions: [primary] },
  }, { log() {} });
  t.after(() => provider.fastify.close());
  await provider.start();
  const prompts = [];
  t.mock.method(channel.provider, "modelSend", (_id, event) => { if (event.content) prompts.push(event.content); });
  assert.equal(provider.handoff.arm({ caller, destination: target, label: "Kia service" }).status, "armed");
  function post(url, params) {
    return provider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: { host: publicDomain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + publicDomain + url, params) },
    });
  }
  const inbound = await post("/twiml", { CallSid: callSid, From: caller, To: primary });
  assert.match(inbound.body, /<Connect>/);
  assert.doesNotMatch(inbound.body, /<Say[\s>]/);
  await channel.provider.dispatchModelEvent(callSid, session, { type: "session.started" });
  assert.equal(dials.length, 1);
  assert.equal(dials[0].to, target);
  assert.match(dials[0].twiml, /<Say>Callwright is connecting Kia service\.<\/Say><Say>Press one to accept/);
  assert.ok(prompts.some((text) => text.includes("Connecting you to Alex now.")));
  const digit = new URL(dials[0].twiml.match(/action="([^"]+)"/)[1]);
  const key = digit.pathname + digit.search;
  const forged = await provider.fastify.inject({ method: "POST", url: key, payload: "Digits=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(forged.statusCode, 403);
  assert.equal(updates.length, 0);
  const accepted = await post(key, { CallSid: ownerSid, Digits: "1" });
  assert.match(accepted.body, /Connecting you now\..*<Conference /);
  const room = new URL(accepted.body.match(/statusCallback="([^"]+)"/)[1]);
  await post(room.pathname + room.search, { StatusCallbackEvent: "participant-join", CallSid: ownerSid, ConferenceSid: "CF" + "9".repeat(32) });
  await new Promise(setImmediate);
  assert.deepEqual(updates.map(({ id }) => id), [callSid]);
  assert.match(updates[0].twiml, /Alex is on the line now\..*<Conference /);
  assert.equal(provider.realtimeHandoff.snapshot().outcome, "bridged");
});

test("a caller media-session failure during ringing holds the caller instead of hanging up", async (t) => {
  const { VoiceChannel } = await import("twilio-agent-connect");
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-session-lost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const publicDomain = "voice.example.test";
  const primary = "+12025550113";
  const target = "+12025550111";
  const caller = "+12025550199";
  const callSid = "CA" + "9".repeat(32);
  const ownerSid = "CA" + "a".repeat(32);
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: primary, phoneNumbers: [primary],
    voicePublicDomain: publicDomain,
  }));
  let closeStream;
  let channel;
  const updates = [];
  const session = { callSid, metadata: { streamSid: "live-media", transcript: [{ role: "user", text: "This is Dana." }] } };
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function (fn) { channel = this; closeStream = fn; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", () => session);
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((id) => ({
      async update(options) { updates.push({ id, ...options }); },
    }), {
      async create() { return { sid: ownerSid }; },
    }),
  }));
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, principalName: "Alex", handoffTarget: target,
    twilio: { authToken: secret, publicDomain, callerIdOptions: [primary] },
  }, { log() {} });
  t.after(() => provider.fastify.close());
  await provider.start();
  t.mock.method(channel.provider, "modelSend", () => {});
  function post(url, params) {
    return provider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: { host: publicDomain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + publicDomain + url, params) },
    });
  }
  assert.match((await post("/twiml", { CallSid: callSid, From: caller, To: primary })).body, /<Connect>/);
  await channel.provider.dispatchModelEvent(callSid, session, { type: "session.started" });
  const connected = await provider.handoff.connect({ callId: callSid, destination: target, key: "session-lost" });
  assert.equal(connected.phase, "answered");
  await closeStream(session);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(provider.getOutcome(callSid).ready, false);
  assert.equal(provider.getOutcome(callSid).status, "in_progress");
  assert.equal(updates.some((update) => update.id === ownerSid && update.status === "completed"), false);
  const held = updates.find((update) => update.id === callSid);
  assert.match(held?.twiml || "", /Thanks for holding/);
  assert.match(held?.twiml || "", /handoff\/caller-hold/);
  assert.match(provider.getLiveTranscript(callSid).transcript.map(({ text }) => text).join(" "), /Dana/);
});

test("the redirected stream's close keeps the caller on the line and holds their transcript", async (t) => {
  const { VoiceChannel } = await import("twilio-agent-connect");
  const dir = mkdtempSync(path.join(os.tmpdir(), "callwright-stream-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const secret = "test-auth-placeholder";
  const publicDomain = "voice.example.test";
  const primary = "+12025550113";
  const target = "+12025550111";
  const caller = "+12025550198";
  const callSid = "CA" + "b".repeat(32);
  const ownerSid = "CA" + "c".repeat(32);
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: secret, apiKey: "SK" + "b".repeat(32),
    apiSecret: "test-api-placeholder", phoneNumber: primary, phoneNumbers: [primary],
    voicePublicDomain: publicDomain,
  }));
  let closeStream;
  let channel;
  let releaseUpdate;
  const dials = [];
  const session = {
    callSid,
    metadata: { streamSid: "MZold", transcript: [{ role: "user", text: "Dana is calling about the invoice." }] },
  };
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function (fn) { channel = this; closeStream = fn; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", () => session);
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((id) => ({
      async update() { await new Promise((resolve) => { releaseUpdate = resolve; }); return id; },
    }), {
      async create(options) { dials.push(options); return { sid: ownerSid }; },
    }),
  }));
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
    port: 0, principalName: "Alex", handoffTarget: target,
    twilio: { authToken: secret, publicDomain, callerIdOptions: [primary] },
  }, { log() {} });
  t.after(() => provider.fastify.close());
  await provider.start();
  t.mock.method(channel.provider, "modelSend", (_id, event) => {
    if (String(event?.content || "").includes("Connecting you")) throw new Error("session gone");
  });
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ output_text: "{}" }) }));
  function post(url, params) {
    return provider.fastify.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: { host: publicDomain, "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + publicDomain + url, params) },
    });
  }
  assert.match((await post("/twiml", { CallSid: callSid, From: caller, To: primary })).body, /<Connect>/);
  await channel.provider.dispatchModelEvent(callSid, session, { type: "session.started" });
  await provider.handoff.connect({ callId: callSid, destination: target, key: "stream-restore" });
  await closeStream(session);
  assert.equal(provider.getOutcome(callSid).ready, false);
  assert.match(provider.getLiveTranscript(callSid).transcript.map(({ text }) => text).join(" "), /invoice/);
  session.metadata = { streamSid: "MZnew", transcript: [] };
  await closeStream(session);
  assert.equal(provider.getOutcome(callSid).ready, false);
  const attempt = new URL(dials[0].statusCallback).searchParams.get("attempt");
  await post(`/handoff/caller-status?attempt=${encodeURIComponent(attempt)}`, { CallSid: callSid, CallStatus: "completed" });
  for (let i = 0; i < 20 && !provider.getOutcome(callSid).ready; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  releaseUpdate?.();
  const saved = provider.getOutcome(callSid);
  assert.equal(saved.ready, true);
  assert.match(saved.record.transcript.map(({ text }) => text).join(" "), /invoice/);
});
