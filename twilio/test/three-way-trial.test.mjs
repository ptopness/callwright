import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import formbody from "@fastify/formbody";
import twilio from "twilio";
import { GPTLiveProvider } from "twilio-agent-connect";
import { registerThreeWayTrial, threeWayTrialSettings } from "../src/three-way-trial.mjs";

const caller = "+12025550101";
const called = "+12025550102";
const target = "+12025550103";
const app = "AP" + "a".repeat(32);
const routeKey = "f".repeat(32);
const parent = "CA" + "b".repeat(32);
const conference = "CF" + "c".repeat(32);
const agent = "CA" + "d".repeat(32);
const domain = "voice.example.test";
const secret = "placeholder-for-signatures";

test("the three-way trial admits only its signed test caller and joins the AI without ending the room on exit", async (t) => {
  const api = Fastify();
  t.after(() => api.close());
  await api.register(formbody);
  const settings = threeWayTrialSettings([app, caller, called, new Date(Date.now() + 60_000).toISOString(), routeKey].join(","));
  const pending = [];
  const trial = await registerThreeWayTrial(api, {
    settings,
    config: { handoffTarget: target, twilio: { publicDomain: domain, authToken: secret, callerIdOptions: [called] } },
    client: () => ({
      conferences(sid) {
        assert.equal(sid, conference);
        return { participants: { async create(options) { pending.push(options); } } };
      },
    }),
    log() {},
  });
  api.post("/twiml", async (request) => trial.inbound(request) || "normal path");
  function post(url, params, sign = true) {
    return api.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(sign && { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + domain + url, params) }),
      },
    });
  }
  const inbound = { CallSid: parent, From: caller, To: called };
  assert.equal((await post("/twiml", inbound, false)).body, "normal path");
  assert.equal((await post("/twiml", { ...inbound, From: target })).body, "normal path");
  const room = await post("/twiml", inbound);
  assert.match(room.body, /<Conference/);
  assert.match(room.body, /<Hangup\/>/);
  assert.doesNotMatch(room.body, /<Redirect/);
  const eventUrl = new URL(room.body.match(/statusCallback="([^"]*)"/)[1]).pathname;
  const id = eventUrl.split("/").at(-1);
  const event = { CallSid: parent, ConferenceSid: conference, ParticipantLabel: "caller", StatusCallbackEvent: "participant-join" };
  assert.equal((await post(eventUrl, event, false)).statusCode, 403);
  assert.equal((await post(eventUrl, event)).statusCode, 204);
  assert.equal((await post(eventUrl, event)).statusCode, 204);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].to, "app:" + app);
  assert.equal(pending[0].endConferenceOnExit, false);
  assert.equal((await post("/three-way-trial/agent?trial=wrong", { CallSid: agent })).statusCode, 404);
  assert.match((await post("/three-way-trial/agent?trial=" + routeKey, { CallSid: agent })).body, /<Connect><Stream[^>]+\/><\/Connect><Hangup\/>/);
  assert.equal((await post("/twiml", { ...inbound, CallSid: "CA" + "e".repeat(32) })).body, "normal path");
});

test("the live trial announces a failed screening call once, including a status callback that arrives first", { timeout: 5000 }, async (t) => {
  const api = Fastify();
  let socket;
  t.after(async () => { socket?.terminate(); await api.close(); });
  await api.register(formbody);
  const ownerSid = "CA" + "9".repeat(32);
  const model = Promise.withResolvers();
  const ring = Promise.withResolvers();
  const leg = Promise.withResolvers();
  const prompts = [];
  t.mock.method(GPTLiveProvider.prototype, "connectModel", async function (id) { model.resolve({ provider: this, id }); });
  t.mock.method(GPTLiveProvider.prototype, "modelSend", (_id, event) => { if (event.content) prompts.push(event.content); });
  const trial = await registerThreeWayTrial(api, {
    settings: { app, caller, called, expiresAt: Date.now() + 60_000, routeKey },
    config: {
      handoffTarget: target,
      openaiKey: "test-key",
      models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
      twilio: { publicDomain: domain, authToken: secret, callerIdOptions: [called] },
    },
    client: () => ({
      conferences: () => ({ participants: { async create() {} } }),
      calls: Object.assign(() => ({ async update() {} }), {
        create(options) { ring.resolve(options); return leg.promise; },
      }),
    }),
    log() {},
  });
  api.post("/twiml", async (request) => trial.inbound(request) || "normal path");

  function post(url, params, sign = true) {
    return api.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(sign && { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + domain + url, params) }),
      },
    });
  }
  const callerResponse = await post("/twiml", { CallSid: parent, From: caller, To: called });
  const eventPath = new URL(callerResponse.body.match(/statusCallback="([^"]*)"/)[1]).pathname;
  await post(eventPath, { CallSid: parent, ConferenceSid: conference, ParticipantLabel: "caller", StatusCallbackEvent: "participant-join" });
  const agentResponse = await post("/three-way-trial/agent?trial=" + routeKey, { CallSid: agent });
  const audioUrl = agentResponse.body.match(/<Stream url="([^"]*)"/)[1];
  socket = await api.injectWS(new URL(audioUrl).pathname, {
    headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, audioUrl, {}) },
  });
  socket.send(JSON.stringify({ event: "start", streamSid: "test-audio-stream", start: { callSid: agent } }));
  const { provider, id } = await model.promise;
  const modelSession = provider.channel.getConversationSession(id);
  await provider.dispatchModelEvent(id, modelSession, { type: "session.started" });
  await provider.dispatchModelEvent(id, modelSession, { type: "session.input_transcript.delta", delta: "Sarah from Kia Service" });
  const dial = await ring.promise;
  assert.equal(dial.to, target);
  assert.deepEqual(dial.statusCallbackEvent, ["completed"]);
  const statusPath = new URL(dial.statusCallback).pathname;
  const terminal = { CallSid: ownerSid, CallStatus: "failed" };
  assert.equal((await post(statusPath, terminal, false)).statusCode, 403);
  assert.equal((await post(statusPath, { ...terminal, CallStatus: "ringing" })).statusCode, 204);
  const failurePrompts = () => prompts.filter((text) => text.includes("I couldn't connect you to Phil"));
  assert.equal(failurePrompts().length, 0);
  assert.equal((await post(statusPath, terminal)).statusCode, 204);
  assert.equal(failurePrompts().length, 1);
  leg.resolve({ sid: ownerSid, status: "failed" });
  assert.equal((await post(statusPath, terminal)).statusCode, 204);
  assert.equal(failurePrompts().length, 1);
  assert.equal(socket.readyState, socket.OPEN, "the live message-taking stream stays open");
});

test("an unexpected audio close before Phil joins returns the caller to message-taking", async (t) => {
  const api = Fastify();
  let socket;
  t.after(async () => { socket?.terminate(); await api.close(); });
  await api.register(formbody);
  const ownerSid = "CA" + "8".repeat(32);
  const model = Promise.withResolvers();
  const updates = [];
  const idle = [];
  t.mock.method(GPTLiveProvider.prototype, "connectModel", async function (id) { model.resolve({ provider: this, id }); });
  t.mock.method(GPTLiveProvider.prototype, "modelSend", () => {});
  const trial = await registerThreeWayTrial(api, {
    settings: { app, caller, called, expiresAt: Date.now() + 60_000, routeKey },
    config: {
      handoffTarget: target,
      openaiKey: "test-key",
      models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
      twilio: { publicDomain: domain, authToken: secret, callerIdOptions: [called] },
    },
    client: () => ({
      conferences: () => ({ participants: { async create() {} } }),
      calls: Object.assign((sid) => ({
        async update(options) { updates.push({ sid, ...options }); },
      }), {
        async create() { return { sid: ownerSid, status: "queued" }; },
      }),
    }),
    onIdle(callSid) { idle.push(callSid); },
    log() {},
  });
  api.post("/twiml", async (request) => trial.inbound(request) || "normal path");
  function post(url, params) {
    return api.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + domain + url, params),
      },
    });
  }
  const callerResponse = await post("/twiml", { CallSid: parent, From: caller, To: called });
  const eventPath = new URL(callerResponse.body.match(/statusCallback="([^"]*)"/)[1]).pathname;
  await post(eventPath, { CallSid: parent, ConferenceSid: conference, ParticipantLabel: "caller", StatusCallbackEvent: "participant-join" });
  const agentResponse = await post("/three-way-trial/agent?trial=" + routeKey, { CallSid: agent });
  const audioUrl = agentResponse.body.match(/<Stream url="([^"]*)"/)[1];
  socket = await api.injectWS(new URL(audioUrl).pathname, {
    headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, audioUrl, {}) },
  });
  socket.send(JSON.stringify({ event: "start", streamSid: "test-audio-stream", start: { callSid: agent } }));
  const { provider, id } = await model.promise;
  const modelSession = provider.channel.getConversationSession(id);
  await provider.dispatchModelEvent(id, modelSession, { type: "session.started" });
  await provider.dispatchModelEvent(id, modelSession, { type: "session.input_transcript.delta", delta: "Sarah from Kia Service" });
  await new Promise((resolve) => setImmediate(resolve));
  socket.terminate();
  for (let i = 0; i < 20 && (idle.length < 1 || updates.length < 2); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(idle, [parent]);
  assert.deepEqual(updates, [
    { sid: ownerSid, status: "completed" },
    { sid: parent, url: "https://voice.example.test/twiml?handoff_fallback=1", method: "POST" },
  ]);
});

test("a caller who hangs up cancels an owner leg that is still being dialed", async (t) => {
  const api = Fastify();
  let socket;
  t.after(async () => { socket?.terminate(); await api.close(); });
  await api.register(formbody);
  const ownerSid = "CA" + "7".repeat(32);
  const model = Promise.withResolvers();
  let releaseDial;
  const updates = [];
  const idle = [];
  t.mock.method(GPTLiveProvider.prototype, "connectModel", async function (id) { model.resolve({ provider: this, id }); });
  t.mock.method(GPTLiveProvider.prototype, "modelSend", () => {});
  const trial = await registerThreeWayTrial(api, {
    settings: { app, caller, called, expiresAt: Date.now() + 60_000, routeKey },
    config: {
      handoffTarget: target,
      openaiKey: "test-key",
      models: { live: "gpt-live-1", delegate: "gpt-5.6-terra", voice: "marin" },
      twilio: { publicDomain: domain, authToken: secret, callerIdOptions: [called] },
    },
    client: () => ({
      conferences: () => ({ participants: { async create() {} } }),
      calls: Object.assign((sid) => ({
        async update(options) { updates.push({ sid, ...options }); },
      }), {
        create() { return new Promise((resolve) => { releaseDial = () => resolve({ sid: ownerSid, status: "queued" }); }); },
      }),
    }),
    onIdle(callSid) { idle.push(callSid); },
    log() {},
  });
  api.post("/twiml", async (request) => trial.inbound(request) || "normal path");
  function post(url, params) {
    return api.inject({
      method: "POST", url, payload: new URLSearchParams(params).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, "https://" + domain + url, params),
      },
    });
  }
  const callerResponse = await post("/twiml", { CallSid: parent, From: caller, To: called });
  const eventPath = new URL(callerResponse.body.match(/statusCallback="([^"]*)"/)[1]).pathname;
  await post(eventPath, { CallSid: parent, ConferenceSid: conference, ParticipantLabel: "caller", StatusCallbackEvent: "participant-join" });
  const agentResponse = await post("/three-way-trial/agent?trial=" + routeKey, { CallSid: agent });
  const audioUrl = agentResponse.body.match(/<Stream url="([^"]*)"/)[1];
  socket = await api.injectWS(new URL(audioUrl).pathname, {
    headers: { "x-twilio-signature": twilio.getExpectedTwilioSignature(secret, audioUrl, {}) },
  });
  socket.send(JSON.stringify({ event: "start", streamSid: "test-audio-stream", start: { callSid: agent } }));
  const { provider, id } = await model.promise;
  const modelSession = provider.channel.getConversationSession(id);
  await provider.dispatchModelEvent(id, modelSession, { type: "session.started" });
  await provider.dispatchModelEvent(id, modelSession, { type: "session.input_transcript.delta", delta: "Sarah from Kia Service" });
  for (let i = 0; i < 10 && !releaseDial; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await post(eventPath, {
    CallSid: parent, ConferenceSid: conference, ParticipantLabel: "caller", StatusCallbackEvent: "participant-leave",
  })).statusCode, 204);
  assert.deepEqual(idle, [parent]);
  releaseDial();
  for (let i = 0; i < 10 && updates.length < 1; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(updates, [{ sid: ownerSid, status: "completed" }]);
});

