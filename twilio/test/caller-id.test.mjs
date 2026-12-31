import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TACConfig, VoiceChannel } from "twilio-agent-connect";
import { callerIdConfig } from "../src/caller-id.mjs";
import { KEYPAD_TEST_NUMBER } from "../src/phone-menu.mjs";
import { option, replayedMenu, retestMenu, retestVoicemail } from "./fixtures/fireline.mjs";
import { mgm } from "./fixtures/hotels.mjs";
import { tucson, objective } from "./fixtures/tucson.mjs";

const primary = "+15550009999";
const tollFree = "+18005550199";
const numberEnv = { TWILIO_PHONE_NUMBER: primary, TWILIO_EXTRA_NUMBERS: tollFree };

test("an invalid configured caller ID fails with a message that does not echo the value", () => {
  assert.throws(() => callerIdConfig({ ...numberEnv, TWILIO_CALL_FROM: "bad-value" }), {
    message: /^TWILIO_CALL_FROM must be an E\.164 number/,
  });
  assert.throws(() => callerIdConfig({ ...numberEnv, TWILIO_CALL_FROM: "+15550001234" }), {
    message: /^TWILIO_CALL_FROM must be a served number/,
  });
  assert.throws(() => callerIdConfig({ ...numberEnv, TWILIO_PHONE_NUMBER: "bad-value" }), {
    message: /^TWILIO_PHONE_NUMBER must be an E\.164 number/,
  });
  assert.equal(callerIdConfig({}).callFrom, undefined);
});

test("the provider passes the selected caller ID to Twilio, prompts with it, and saves it", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "caller-id-"));
  process.env.CALLWRIGHT_RESULTS_DIR = dir;
  process.env.OPENAI_API_KEY = "test-openai-placeholder";
  process.env.CALLWRIGHT_MAX_CALL_MS = "70000";
  delete process.env.CALLWRIGHT_DEFAULT_CALLBACK;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { config } = await import("../src/config.mjs");
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const { toOutcome } = await import("../src/mcp.mjs");
  const job = JSON.parse(readFileSync(new URL("../jobs/01-simple-inquiry.json", import.meta.url), "utf8"));
  const inquiry = { ...job, request: {
    goal_type: "information", summary: "Ask whether they are open today.",
    opening_ask: "Are you open today?",
    success_when: [{ key: "open_today", criterion: "Find out whether they are open today.", capture: "boolean" }],
  } };
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    authToken: "test-auth-placeholder",
    apiKey: "SKaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    apiSecret: "test-api-placeholder",
    phoneNumber: primary,
    phoneNumbers: [primary, tollFree],
    voicePublicDomain: "voice.example.test",
  }));

  let finishCall;
  let reportStatus;
  let reportAmd;
  let channel;
  const mediaSessions = new Map();
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function (handler) {
    channel = this;
    finishCall = handler;
  });
  t.mock.method(VoiceChannel.prototype, "onCallStatus", (handler) => { reportStatus = handler; });
  t.mock.method(VoiceChannel.prototype, "onAmd", (handler) => { reportAmd = handler; });
  const endCall = t.mock.method(VoiceChannel.prototype, "endCall", async () => true);
  t.mock.method(VoiceChannel.prototype, "getConversationSession", (id) => mediaSessions.get(id));
  const createCall = t.mock.fn(async () => ({ sid: `CAfake${createCall.mock.callCount()}` }));
  const updateCall = t.mock.fn(async () => {});
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({
    calls: Object.assign((sid) => ({ update: (change) => updateCall(sid, change) }), { create: createCall }),
  }));
  const dial = t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation");
  // Twilio must not hang up before the call's own time limit. Other modes keep their caps.
  const navigation = { ...job, request: { ...job.request, summary: objective, opening_ask: objective }, scenario_details: { phone_menu_mode: "navigate" } };
  for (const [silentIvrV2, callJob, timeLimit, cap = "70000"] of [
    [true, navigation, 315],
    [false, navigation, 225],
    [true, { ...navigation, scenario_details: { phone_menu_mode: "navigate", phone_menu_sequence: "1234" } }, 225],
    [true, inquiry, 85],
    [true, job, 85],
    [true, job, 14400, null],
  ]) {
    const provider = await createGptLiveProvider({ ...config, silentIvrV2, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    if (cap === null) delete process.env.CALLWRIGHT_MAX_CALL_MS;
    const { call_id } = await provider.placeCall({ job: callJob, dialTo: callJob.target.phone_number });
    process.env.CALLWRIGHT_MAX_CALL_MS = "70000";
    assert.equal(dial.mock.calls.at(-1).arguments[0].callOptions.timeLimit, timeLimit);
    assert.equal(createCall.mock.calls.at(-1).arguments[0].timeLimit, timeLimit);
    await reportStatus({ callSid: call_id, callStatus: "no-answer" });
    await provider.fastify.close();
  }
  for (const [defaultFrom, fromNumber, expected, callJob] of [
    [undefined, undefined, primary, job],
    [tollFree, undefined, tollFree, job],
    [tollFree, primary, primary, inquiry],
  ]) {
    const twilio = callerIdConfig({ ...numberEnv, TWILIO_CALL_FROM: defaultFrom });
    const provider = await createGptLiveProvider({ ...config, twilio }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: callJob, dialTo: callJob.target.phone_number, fromNumber });
      const [options] = dial.mock.calls.at(-1).arguments;
      const [callParams] = createCall.mock.calls.at(-1).arguments;
      assert.equal(callParams.from, expected);
      assert.doesNotMatch(options.sessionConfig.instructions, /Listen silently until Callwright/);
      assert.doesNotMatch(options.sessionConfig.instructions, /If they can't or won't|You must also confirm: the date, the time/);
      assert.ok(options.sessionConfig.delegation.responses.tools.some(tool => tool.name === "inquiry_transfer"));
      assert.ok(options.sessionConfig.instructions.includes(`**${expected}**`));
      assert.equal(provider.getLiveTranscript().call_id, call_id);
      assert.equal(provider.getLiveTranscript(call_id).status, "ringing");

      if (callJob === inquiry) {
        assert.match(options.sessionConfig.instructions, /open_today: Find out whether they are open today/);
        await reportStatus({ callSid: call_id, callStatus: "no-answer" });
        const { record } = provider.getOutcome(call_id);
        assert.equal(record.analysis.outcome.status, "no_answer");
        assert.equal(record.analysis.goals[0].status, "unverified");
      } else if (expected === primary) {
        const transcript = [{ role: "assistant", text: "Are you open Sunday?" }];
        const metadata = { transcript };
        mediaSessions.set(call_id, { metadata });
        assert.equal(provider.getLiveTranscript(call_id).status, "connected");
        assert.deepEqual(provider.getLiveTranscript(call_id).transcript, transcript);
        transcript.push({ role: "user", text: "Yes." });
        assert.equal(provider.getLiveTranscript(call_id).transcript.at(-1).text, "Yes.");

        let analyzed;
        const response = new Promise((resolve) => { analyzed = resolve; });
        const fetchMock = t.mock.method(globalThis, "fetch", () => response);
        const finishing = finishCall({ callSid: call_id, metadata });
        mediaSessions.delete(call_id);
        const wrappingUp = provider.getLiveTranscript(call_id);
        assert.equal(wrappingUp.status, "wrapping_up");
        assert.deepEqual(wrappingUp.transcript, transcript);
        // The line is free, but a restart now would lose the result.
        assert.deepEqual([provider.isBusy(), provider.hasLiveCall()], [false, true]);
        analyzed({ ok: true, json: async () => ({ output_text: '{"status":"completed","call_successful":true}' }) });
        await finishing;
        fetchMock.mock.restore();
        assert.equal(provider.hasLiveCall(), false);
        const ended = provider.getLiveTranscript(call_id);
        assert.equal(ended.status, "ended");
        assert.deepEqual(ended.transcript, transcript);
        assert.equal(ended.outcome.status, "completed");
      } else {
        await finishCall({ callSid: call_id });
      }
      assert.equal(provider.getOutcome(call_id).record.from, expected);
    } finally {
      await provider.fastify.close();
    }
  }

  await t.test("only the assistant that placed a call can hang it up, and a failed hang-up can be retried", async () => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const before = updateCall.mock.callCount(), sdkHangups = endCall.mock.callCount();
      const requests = () => updateCall.mock.calls.slice(before).map((c) => c.arguments);
      assert.deepEqual(await provider.hangUp("CAnone", "claude"), { status: "not_found" });
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number, placedBy: "claude" });
      assert.deepEqual(await provider.hangUp(call_id, "grok"), { status: "not_found" });
      assert.deepEqual(await provider.hangUp("CAother", "claude"), { status: "not_found" });
      assert.deepEqual(requests(), []);
      // Two overlapping requests are one attempt. When it fails the call stays live.
      updateCall.mock.mockImplementationOnce(async () => { throw Error("Twilio is unreachable"); });
      assert.deepEqual(await Promise.all([provider.hangUp(call_id, "claude"), provider.hangUp(call_id, "claude")]), [{ status: "failed" }, { status: "failed" }]);
      assert.equal(requests().length, 1);
      assert.equal(provider.isBusy(), true);
      assert.equal(provider.hasLiveCall(), true);
      assert.deepEqual(await provider.hangUp(call_id, "claude"), { status: "ended" });
      assert.deepEqual(requests(), [[call_id, { status: "completed" }], [call_id, { status: "completed" }]]);
      assert.equal(endCall.mock.callCount(), sdkHangups, "the SDK's endCall drops the session even when Twilio refuses");
      await reportStatus({ callSid: call_id, callStatus: "completed" });
      assert.ok(provider.getOutcome(call_id).record.events.some(({ evt }) => evt === "hangup.requested"));
      assert.deepEqual(await provider.hangUp(call_id, "claude"), { status: "not_found" });
    } finally { await provider.fastify.close(); }
  });

  await t.test("hanging up before Twilio dials frees the line, though no callback follows", async () => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number, placedBy: "claude" });
      // A client that throws at once must not leave the failed attempt in place.
      const getClient = t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => { throw Error("no client"); });
      assert.deepEqual(await provider.hangUp(call_id, "claude"), { status: "failed" });
      getClient.mock.mockImplementation(() => ({ calls: () => ({ update: async () => ({ status: "canceled" }) }) }));
      assert.deepEqual(await provider.hangUp(call_id, "claude"), { status: "ended" });
      getClient.mock.restore();
      assert.equal(provider.isBusy(), false);
      assert.equal(provider.getOutcome(call_id).record.finalStatus, "canceled");
    } finally { await provider.fastify.close(); }
  });

  await t.test("an answered call that drops before media frees the line", async () => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      await reportStatus({ callSid: call_id, callStatus: "completed" });
      assert.equal(provider.getOutcome(call_id).ready, true);
      const next = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      await reportStatus({ callSid: next.call_id, callStatus: "no-answer" });
    } finally { await provider.fastify.close(); }
  });

  await t.test("the transcript is on disk before analysis returns, and the call still reads as in progress", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { getCall } = await import("../src/store.mjs");
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      let respond;
      st.mock.method(globalThis, "fetch", (_url, { signal }) => {
        assert.ok(signal, "analysis needs a time limit");
        return new Promise((resolve) => { respond = resolve; });
      });
      const transcript = [{ role: "user", text: "Yes, open until five." }];
      const finishing = finishCall({ callSid: call_id, metadata: { transcript } });
      assert.deepEqual(getCall(call_id).transcript, transcript);
      assert.equal(provider.getOutcome(call_id).ready, false);
      assert.match(getCall(call_id).analysis.outcome.reason, /interrupted/);
      respond({ ok: true, json: async () => ({ output_text: '{"status":"completed","call_successful":true}' }) });
      await finishing;
      assert.equal(getCall(call_id).analysisPending, undefined);
      assert.equal(provider.getOutcome(call_id).ready, true);
    } finally { await provider.fastify.close(); }
  });

  for (const [label, constraint, signal] of [
    ["at the carrier signal", undefined, "machine_end_beep"],
    ["when no carrier signal arrives", undefined, undefined],
    ["when the caller also rules out a message", "Do not leave a voicemail.", "machine_end_beep"],
  ]) await t.test("on_voicemail hang_up with menu listening ends silently " + label, async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    let callId;
    try {
      const declined = { ...inquiry, overrides: { on_voicemail: "hang_up" }, ...(constraint && { constraints: [constraint] }) };
      const { call_id } = await provider.placeCall({ job: declined, dialTo: job.target.phone_number });
      callId = call_id;
      const voice = channel.provider;
      const played = st.mock.method(voice, "twilioSend", () => {});
      const model = st.mock.method(voice, "modelSend", () => {});
      const quote = "Please leave a message after the tone.";
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const { input } = JSON.parse(opts.body);
        const { current_incoming_transcript: text = "", authorized_objective: goal = "" } = JSON.parse(input[1].content);
        // The selector prompt drops voicemail when the objective rules it out, unless told it only means hang up.
        const allowed = !goal.includes("Do not leave a voicemail.") || /only to hang up/.test(input[0].content);
        const result = !text.includes(quote) ? { action: "wait" } : allowed ? { action: "voicemail", quote } : { action: "stop" };
        return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
      });
      const session = { metadata: { streamSid: "MZdeclined" } };
      const advance = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
      await voice.dispatchModelEvent(call_id, session, { type: "session.started" });
      await voice.dispatchModelEvent(call_id, session, { type: "session.input_transcript.delta", delta: "You have reached Alex. " + quote });
      const before = endCall.mock.callCount();
      await advance(2000);
      assert.equal(endCall.mock.callCount(), before, "an invitation alone does not end the call");
      if (signal) await reportAmd({ callSid: call_id, answeredBy: signal, isMachine: true });
      else await advance(1500);
      assert.equal(endCall.mock.callCount(), before + 1);
      await voice.dispatchModelEvent(call_id, session, { type: "session.output_audio.delta", delta: "AAAAAA==" });
      assert.equal(played.mock.callCount(), 0, "stay silent while the hang-up completes");
      assert.ok(!model.mock.calls.some(c => /recording now|Prepare the voicemail message/.test(c.arguments[1]?.content || "")));
    } finally {
      if (callId) await finishCall({ callSid: callId });
      await provider.fastify.close();
    }
    const { record } = provider.getOutcome(callId);
    assert.ok(record.events.some(e => e.evt === "hangup.voicemail_declined"));
  });

  // Rome, 2026-12-31: the carrier reported a voicemail beep on a call where two people had answered.
  for (const when of ["before the person is recognised", "after the person is recognised", "after a transfer"]) await t.test("on_voicemail hang_up ignores a false voicemail signal " + when, async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    let callId;
    try {
      const { call_id } = await provider.placeCall({ job: { ...inquiry, overrides: { on_voicemail: "hang_up" } }, dialTo: job.target.phone_number });
      callId = call_id;
      const voice = channel.provider;
      st.mock.method(voice, "twilioSend", () => {});
      const model = st.mock.method(voice, "modelSend", () => {});
      const quote = "Buongiorno, sono Silvia, posso esserle utile?";
      st.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ output_text: JSON.stringify({ action: "human", quote }) }) }));
      const session = { metadata: { streamSid: "MZrome" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const advance = async ms => { for (let i = 0; i < ms; i += 500) { t.mock.timers.tick(500); await new Promise(setImmediate); } };
      const beep = () => reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
      const before = endCall.mock.callCount();
      await emit("session.started");
      await emit("session.input_transcript.delta", quote);
      await emit("session.output_audio.delta", "AAAAAA==");
      await emit("session.output_transcript.delta", "Salve! Sono un assistente di intelligenza artificiale. Avete una Peloton?");
      if (when.startsWith("before")) await beep();
      await advance(3000);
      if (when === "after the person is recognised") await beep();
      await advance(8000);
      await emit("session.input_transcript.delta", "Guest Relations, Stefania, come posso aiutarla?");
      if (when === "after a transfer") await beep();
      await emit("session.output_audio.delta", "AAAAAA==");
      await emit("session.output_transcript.delta", "Salve! Avete una Peloton?");
      await advance(20000);
      assert.equal(endCall.mock.callCount(), before);
      assert.equal(provider.isBusy(), true);
      assert.ok(!model.mock.calls.some(c => /voicemail|answered after a menu/i.test(c.arguments[1]?.content || "")));
    } finally {
      if (callId) await finishCall({ callSid: callId });
      await provider.fastify.close();
    }
    const { record } = provider.getOutcome(callId);
    assert.ok(!record.events.some(e => e.evt.startsWith("hangup.")));
    assert.equal(toOutcome(record).end_reason, undefined);
  });

  await t.test("a lost voice connection is recorded as the reason the call ended", async () => {
    for (const [closing, expected] of [[false, "voice_connection_lost"], [true, undefined]]) {
      const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
      try {
        const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
        const voice = channel.provider;
        let closed = 0;
        voice.calls.set(call_id, { twilioWs: { close: () => closed++ }, modelWs: null });
        if (closing) voice.closingCalls.add(call_id);   // the phone side went first
        voice.endCallFromModel(call_id);
        assert.equal(closed, 1);
        await finishCall({ callSid: call_id });
        assert.equal(toOutcome(provider.getOutcome(call_id).record).end_reason, expected);
      } finally { await provider.fastify.close(); }
    }
  });

  for (const [kind, base] of [["goal-scored", inquiry], ["legacy", job]]) await t.test("on_voicemail hang_up ends the call without a message: " + kind, async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const declined = { ...base, overrides: { on_voicemail: "hang_up" }, scenario_details: { ...job.scenario_details, phone_menu_mode: "off" } };
      const { call_id } = await provider.placeCall({ job: declined, dialTo: job.target.phone_number });
      const instructions = dial.mock.calls.at(-1).arguments[0].sessionConfig.instructions;
      assert.match(instructions, /Do not leave a message/);
      const voice = channel.provider;
      const model = st.mock.method(voice, "modelSend", () => {});
      await voice.dispatchModelEvent(call_id, { metadata: { streamSid: "MZvm" } }, { type: "session.started" });
      endCall.mock.resetCalls();
      await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep" });
      assert.deepEqual(endCall.mock.calls.map(c => c.arguments), [[call_id]]);
      const played = st.mock.method(voice, "twilioSend", () => {});
      await voice.dispatchModelEvent(call_id, { metadata: { streamSid: "MZvm" } }, { type: "session.output_audio.delta", delta: "AAAAAA==" });
      assert.equal(played.mock.callCount(), 0);
      assert.ok(!model.mock.calls.some(c => /voicemail/i.test(c.arguments[1]?.content || "")));
      endCall.mock.resetCalls();
      await finishCall({ callSid: call_id });
      assert.equal(provider.getOutcome(call_id).record.analysis.outcome.status, "voicemail");
    } finally { await provider.fastify.close(); }
  });

  await t.test("a goodbye in a finished call does not hang up the next call", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const first = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const say = (id, type, delta) => voice.dispatchModelEvent(id, { metadata: { streamSid: "MZ" + id } }, { type, delta });
      await say(first.call_id, "session.started");
      await say(first.call_id, "session.output_transcript.delta", "Thanks, goodbye!");
      await say(first.call_id, "session.input_transcript.delta", "Bye.");
      let respond;
      st.mock.method(globalThis, "fetch", () => new Promise((resolve) => { respond = resolve; }));
      const finishing = finishCall({ callSid: first.call_id, metadata: { transcript: [{ role: "user", text: "Bye." }] } });

      // The line is free while the first call is still being analyzed.
      const second = await provider.placeCall({ job, dialTo: job.target.phone_number });
      await say(second.call_id, "session.started");
      endCall.mock.resetCalls();
      t.mock.timers.tick(6000);
      assert.deepEqual(endCall.mock.calls.map(c => c.arguments), []);

      respond({ ok: true, json: async () => ({ output_text: '{"status":"completed","call_successful":true}' }) });
      await finishing;
      await reportStatus({ callSid: second.call_id, callStatus: "completed" });
      await finishCall({ callSid: second.call_id });
      const { record } = provider.getOutcome(second.call_id);
      assert.equal(record.hangupAtEnd.armed, false);
    } finally { await provider.fastify.close(); }
  });

  await t.test("an inbound call while an outbound call is being dialed gets the busy reply", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      let answer;
      dial.mock.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      const placing = provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      while (!answer) await new Promise(setImmediate);
      const params = { CallSid: "CA" + "9".repeat(32), From: "+12025550188", To: primary };
      const url = "/twiml";
      const { default: twilioSdk } = await import("twilio");
      const reply = await provider.fastify.inject({ method: "POST", url, payload: new URLSearchParams(params).toString(), headers: {
        host: "voice.example.test", "x-forwarded-proto": "https", "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": twilioSdk.getExpectedTwilioSignature("test-auth-placeholder", "https://voice.example.test" + url, params),
      } });
      assert.match(reply.body, /on another call right now/);
      answer({ callSid: "CAdialed" });
      const { call_id } = await placing;
      assert.equal(provider.getLiveTranscript().call_id, call_id);
      await reportStatus({ callSid: call_id, callStatus: "no-answer" });
    } finally { await provider.fastify.close(); }
  });

  await t.test("SF end_call suppresses a new spoken summary while the closing audio drains", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const send = st.mock.method(voice, "twilioSend", () => {});
      const model = st.mock.method(voice, "modelSend", () => {});
      const session = { metadata: { streamSid: "MZclose" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const close = outcome => voice.handleFunctionCall(call_id, {
        name: "end_call", call_id: outcome, arguments: JSON.stringify({ outcome }),
      });
      await emit("session.started");
      await close("referred");
      await emit("session.output_transcript.delta", "Bye.");
      await emit("session.output_audio.delta", "AAAAAA==");
      assert.equal(send.mock.callCount(), 1);
      const timer = st.mock.method(globalThis, "setTimeout", () => {});
      await close("unavailable");
      await close("unavailable");
      assert.equal(timer.mock.callCount(), 1);
      const disconnect = timer.mock.calls[0].arguments[0];
      timer.mock.restore();
      assert.equal(JSON.parse(model.mock.calls.at(-2).arguments[1].item.output).ok, true);
      await emit("session.input_transcript.delta", "Bye-bye.");
      await emit("session.output_transcript.delta", "Okay, hang on just a second. They couldn't confirm whether");
      await emit("session.output_audio.delta", "AAAAAA==");
      assert.equal(send.mock.callCount(), 1);
      assert.deepEqual(session.metadata.transcript.map(x => x.text), ["Bye.", "Bye-bye."]);
      endCall.mock.mockImplementationOnce(async () => false);
      await disconnect();
      assert.deepEqual(endCall.mock.calls.at(-1).arguments, [call_id]);
      const retry = st.mock.method(globalThis, "setTimeout", () => {});
      await close("unavailable");
      retry.mock.restore();
      assert.equal(retry.mock.callCount(), 1);
      await retry.mock.calls[0].arguments[0]();
      assert.equal(endCall.mock.callCount(), 2);
      endCall.mock.resetCalls();
      await finishCall({ callSid: call_id });
      assert.deepEqual(provider.getOutcome(call_id).record.events.map(e => e.evt).filter(e => /^hangup\.(end|request)/.test(e)),
        ["hangup.end_call", "hangup.request_failed", "hangup.end_call"]);
    } finally { await provider.fastify.close(); }
  });

  for (const mode of ["auto", "inquiry"]) await t.test("Palace music suppresses Hello and respects the shorter call cap in " + mode, async () => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const job = { ...inquiry, scenario_details: { phone_menu_mode: mode } };
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const ws = new EventEmitter();
      const sent = [];
      voice.calls.set(call_id, { twilioWs: ws, modelWs: { readyState: 1, send: data => sent.push(JSON.parse(data)) } });
      await voice.dispatchModelEvent(call_id, { metadata: { streamSid: "MZhold" } }, { type: "session.started" });
      endCall.mock.mockImplementationOnce(async () => false);
      const frame = JSON.stringify({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 52).toString("base64") } });
      for (let elapsed = 0; elapsed < 70000; elapsed += 20) {
        ws.emit("message", frame);
        t.mock.timers.tick(20);
      }
      await finishCall({ callSid: call_id });
      const { events } = provider.getOutcome(call_id).record;
      assert.ok(!events.some(e => e.evt === "outbound.hello_nudged"));
      assert.equal(events.filter(e => e.evt === "outbound.sustained_audio").length, 1);
      assert.ok(!sent.some(e => e.content?.includes("Hello?")));
      // A refused automatic hang-up is recorded too.
      assert.deepEqual(events.map(e => e.evt).filter(e => e.startsWith("hangup.")), ["hangup.max_duration", "hangup.request_failed"]);
    } finally { endCall.mock.resetCalls(); await provider.fastify.close(); }
  });

  // A configured cap still applies to ordinary calls, but not to one that connects the owner.
  for (const [hybrid, capMs] of [[false, 70000], [true, 4 * 3600000]]) await t.test("a quiet hold ends at its cap, hybrid " + hybrid, async st => {
    st.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ output_text: JSON.stringify({ action: "wait", quote: "" }) }) }));
    const provider = await createGptLiveProvider({ ...config, handoffTarget: "+12025550111", handoffScreenFirst: true,
      twilio: { ...callerIdConfig(numberEnv), authToken: "test-auth-placeholder", publicDomain: "voice.example.test" } }, { log: () => {}, checkVoice: async () => {} });
    try {
      const startedAt = Date.now();
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number, placedBy: "default", hybrid });
      const session = { metadata: { streamSid: "MZcap" } };
      await channel.provider.dispatchModelEvent(call_id, session, { type: "session.started" });
      await channel.provider.dispatchModelEvent(call_id, session, { type: "session.input_transcript.delta", delta: "Please hold." });
      t.mock.timers.tick(startedAt + capMs - 1000 - Date.now());
      assert.equal(endCall.mock.callCount(), 0);
      t.mock.timers.tick(1500);
      assert.deepEqual(endCall.mock.calls.map(c => c.arguments), [[call_id]]);
      await finishCall({ callSid: call_id });
      const ended = provider.getOutcome(call_id).record.events.filter(e => e.evt.startsWith("hangup."));
      assert.deepEqual(ended.map(({ evt, maxMs }) => [evt, maxMs]), [["hangup.max_duration", capMs]]);
    } finally { endCall.mock.resetCalls(); await provider.fastify.close(); }
  });

  await t.test("Palace timeout distinguishes incoming media and attempted model writes from text", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const ws = new EventEmitter();
      const sent = [];
      voice.calls.set(call_id, { twilioWs: ws, modelWs: { readyState: 1, send: data => sent.push(JSON.parse(data).type) } });
      await voice.dispatchModelEvent(call_id, { metadata: { streamSid: "MZtest" } }, { type: "session.started" });
      const payload = "AAAAAA==";
      for (const track of ["inbound", "outbound", "inbound"]) {
        ws.emit("message", JSON.stringify({ event: "media", media: { track, payload } }));
      }
      voice.modelSend(call_id, { type: "session.input_audio.append", audio: payload });
      t.mock.timers.tick(4000);
      t.mock.timers.tick(16000);
      assert.ok(sent.includes("session.input_audio.append"));
      await finishCall({ callSid: call_id });
      endCall.mock.resetCalls();
      const { record } = provider.getOutcome(call_id);
      const timeout = record.events.find(e => e.evt === "hangup.outbound_silent");
      assert.equal(record.events.filter(e => e.evt === "outbound.hello_nudged").length, 1);
      assert.equal(timeout.silentMs, 20000);
      assert.equal(record.talkOverAudio.callerTimeline, undefined);
      assert.deepEqual(record.inputAudio, { inboundFrames: 2, appendAttempts: 1, socketNotOpen: 0, transcriptDeltas: 0 });
    } finally { await provider.fastify.close(); }
  });

  // Two owner recordings. Offsets from carrier beep and speech spans in ms
  // extracted from outbound 20 ms frames. No personal audio or names stored.
  for (const sample of [
    { preview: -4709, decisionMs: 1337, lastText: 173, voiceMs: 860, oldFirst: 2124, spans: [[0,2100],[2820,5040],[5540,6920]] },
    { preview: -4827, decisionMs: 1243, lastText: 305, voiceMs: 775, oldFirst: 5451, spans: [[0,2340],[2760,4400],[5160,6160]] },
    { preview: -4399, decisionMs: 995, lastText: 331, voiceMs: 860, oldFirst: 5467, spans: [[0,2680],[3260,4800],[5320,6440]], pickup: true },
  ]) await t.test(`voicemail replay from +${sample.oldFirst}ms: intact greeting under two seconds`, async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    let callId;
    try {
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      callId = call_id;
      const voice = channel.provider;
      const sent = [], instructions = [];
      const ws = new EventEmitter();
      voice.calls.set(call_id, { twilioWs: ws });
      const speech = () => ws.emit("message", JSON.stringify({ event: "media", media: { payload: "AAAAAA==" } }));
      st.mock.method(voice, "twilioSend", (_, frame) => sent.push({ frame, at: Date.now() }));
      st.mock.method(voice, "modelSend", (_, e) => instructions.push({ text: e.content, at: Date.now() }));
      const quote = "At the tone, please record your message.";
      const greeting = "Your call has been forwarded to voicemail. The person you're trying to reach is not available. ";
      const checks = [];
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const input = JSON.parse(JSON.parse(opts.body).input[1].content);
        const text = input.current_incoming_transcript ?? "";
        if (text.includes(quote)) {
          const check = Promise.withResolvers();
          checks.push({ check, at: Date.now() });
          await check.promise;
        }
        const result = text.includes(quote) ? { action: "voicemail", quote } : { action: "wait" };
        return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
      });
      const session = { metadata: { streamSid: "MZvoicemail" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const hear = text => emit("session.input_transcript.delta", text);
      const advance = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
      await emit("session.started");
      const beep = Date.now() + 500 - sample.preview;
      await hear(greeting + "At the tone, ");
      await advance(500);
      await advance(750);
      await hear("please record ");
      await advance(750);
      await hear("your message.");
      await advance(500);
      speech();
      await advance(500);
      speech();
      await hear(" When you have");
      // Simulate ongoing audio and delayed transcript fragments. Each new
      // model request incurs the full recorded turnaround independently.
      while (Date.now() < beep - 200) {
        await advance(200);
        speech();
        if (Date.now() - beep >= -1100 && Date.now() - beep < -900) await hear(" finished recording, you may");
        for (const { check, at } of checks) if (Date.now() >= at + sample.decisionMs) check.resolve();
      }
      await advance(beep - Date.now());
      assert.equal(sent.length, 0);
      assert.ok(!instructions.some(i => i.text.includes("recording now")));
      await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
      await advance(sample.lastText);
      await hear(" hang up");
      assert.equal(checks.length, 2, "start recheck on the final transcript without waiting for the next 500 ms tick");
      const start = instructions.find(i => i.text.includes("recording now"));
      assert.ok(start, "start preparing at the beep");
      assert.ok(start.at >= beep);
      await advance(150);
      await advance(start.at + sample.voiceMs - Date.now());
      const audio = (loud) => emit("session.output_audio.delta", loud ? "AAAAAA==" : "/////w==");
      assert.equal(checks.length, 2);
      const final = checks[1];
      for (let ms = 0; ms < sample.spans.at(-1)[1]; ms += 20) {
        if (Date.now() < final.at + sample.decisionMs) assert.equal(sent.length, 0);
        else if (!final.done) {
          final.done = true;
          final.check.resolve();
          await advance(0);
        }
        await audio(sample.spans.some(([a,b]) => ms >= a && ms < b));
        t.mock.timers.tick(20);
      }
      assert.equal(sent[0].frame.media.payload, "AAAAAA==");
      assert.equal(sent.length, sample.spans.at(-1)[1] / 20);
      assert.ok(sent[0].at - beep < 2000);
      speech();
      await hear(" hang up");
      await hear(" [beep]");
      assert.equal(sent.at(-1).frame.event, "media");
      if (sample.pickup) {
        const before = endCall.mock.callCount();
        await emit("session.output_transcript.delta", "This is a voicemail audio test. No action is needed. If");
        await advance(1000);
        for (let i = 0; i < 10; i++) { speech(); await advance(20); }
        await hear("Hi, this is Alex. Can you hear me?");
        assert.equal(sent.at(-1).frame.event, "clear");
        assert.match(instructions.at(-1).text, /answer their question/i);
        await advance(4500);
        assert.equal(endCall.mock.callCount(), before);
      }
    } finally {
      if (callId) await finishCall({ callSid: callId });
      await provider.fastify.close();
    }
  });

  await t.test("Kia: the post-menu pause cannot expire into a partial voicemail", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const named = { ...inquiry, principal: { ...inquiry.principal, name: "Alex Example" },
        scenario_details: { ...inquiry.scenario_details, opening_disclosure: "on_request" } };
      const { call_id } = await provider.placeCall({ job: named, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const send = st.mock.method(voice, "twilioSend", () => {});
      const instructions = st.mock.method(voice, "modelSend", () => {});
      const menu = "Press 1 for service, press 2 for sales, or press 3 for parts.";
      const frames = [];
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
        send(frame, cb) { frames.push(JSON.parse(frame)); cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      const quote = "Please leave a message after the tone.";
      const decision = Promise.withResolvers();
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const text = JSON.parse(JSON.parse(opts.body).input[1].content).current_incoming_transcript;
        const result = text === menu
          ? { action: "press", quote: "press 3 for parts.", destination: "parts", keys: "3", route: "direct" }
          : await decision.promise;
        return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
      });
      const session = { metadata: { streamSid: "MZkia" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const advance = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
      await emit("session.started");
      await emit("session.input_transcript.delta", menu);
      await advance(2000);
      assert.equal(frames[0].dtmf.digits, "3");
      socket.emit("message", JSON.stringify(frames[1]));
      await advance(11000);
      await emit("session.input_transcript.delta", quote + " Press the pound key to end recording.");
      await advance(2308); // AMD at 27.933s, pause started at 14.625s
      await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
      await advance(1773);
      // Kia outgoing recording from first audible suffix, 20ms speech flags only.
      const envelope = "111111100011111111111110000111000001111111111110000000000000000000000011111111111101111111";
      for (const [i, loud] of [...envelope].entries()) {
        if (i === 46) {
          decision.resolve({ action: "voicemail", quote });
          await new Promise(setImmediate);
          await emit("session.output_transcript.delta", " for Alex.");
        }
        await emit("session.output_audio.delta", loud === "1" ? "AAAAAA==" : "/////w==");
        t.mock.timers.tick(20);
      }
      assert.equal(send.mock.callCount(), 0);
      assert.deepEqual(session.metadata.transcript.map(t => t.role), ["user"]);
      await advance(1500);
      const messages = instructions.mock.calls.map(c => c.arguments[1].content).filter(s => s.includes("recording now"));
      assert.equal(messages.length, 1);
      assert.match(messages[0], /Start from the beginning.*Hi, I'm calling on behalf of Alex Example/);
      assert.doesNotMatch(messages[0], /AI assistant/);
      await emit("session.output_transcript.delta", "Hi, I'm calling on behalf of Alex Example.");
      await emit("session.output_audio.delta", "AAAAAA==");
      assert.equal(send.mock.callCount(), 1);
      await finishCall({ callSid: call_id });
    } finally {
      await provider.fastify.close();
    }
  });

  for (const [label, tail, human] of [
    ["receptionist", "Hi, this is Anna. May I assist you?", true],
    ["continued IVR", "For more information, press two.", false],
    ["voicemail", "Hi, this is Anna. Please leave a message after the tone. Press pound to finish.", false],
  ]) await t.test("Hilton interrupted menu: " + label, async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const frames = [], replies = [], checks = [];
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
        send(frame, cb) { frames.push(JSON.parse(frame)); cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      st.mock.method(voice, "twilioSend", (_, frame) => replies.push(frame.media?.payload));
      const instructions = st.mock.method(voice, "modelSend", () => {});
      const route = "For any other inquiry, press zero.";
      const combined = "To reserve between one and twenty five guest rooms per night with no " + tail;
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const body = JSON.parse(opts.body);
        const text = JSON.parse(body.input[1].content).current_incoming_transcript;
        let result = { action: "wait" };
        if (text === route) result = { action: "press", keys: "0", quote: route, destination: "any other inquiry", route: "direct" };
        if (text === combined) {
          const choices = body.text.format.schema.properties.action.enum;
          checks.push(choices);
          result = choices.includes("incomplete") ? { action: "incomplete" }
            : human ? { action: "human", quote: tail } : { action: "wait" };
        }
        return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
      });
      const session = { metadata: { streamSid: "MZhilton" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const advance = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
      await emit("session.started");
      await emit("session.input_transcript.delta", route);
      await advance(2000);
      assert.equal(frames[0].dtmf.digits, "0");
      socket.emit("message", JSON.stringify(frames[1]));
      await emit("session.input_transcript.delta", combined);
      await emit("session.output_transcript.delta", "Hi there.");
      const audio = ["AAAAAA==", "EBAQEA=="];
      for (const payload of audio) await emit("session.output_audio.delta", payload);
      assert.deepEqual(replies, audio);
      await advance(2000);
      await advance(1000);
      await advance(2000);
      assert.deepEqual(replies, audio);
      assert.equal(checks.filter(c => c.includes("human") && !c.includes("press")).length, 1);
      assert.equal(frames.filter(f => f.dtmf).length, 1);
      assert.ok(!instructions.mock.calls.some(c => c.arguments[1].content?.includes("Respond now")));
      // Only a person is told to expect the opening.
      assert.equal(instructions.mock.calls.some(c => c.arguments[1].content?.includes("say it now, even if you already said it to the recording")), human);
      await finishCall({ callSid: call_id });
      const { events } = provider.getOutcome(call_id).record;
      const queued = events.find(e => e.evt === "phone_menu.tone_queued");
      assert.equal(queued.digit, "0");
      assert.equal(queued.key, undefined);
      assert.equal(queued.tone, 1);
      assert.equal(events.find(e => e.evt === "phone_menu.playback_mark").tone, queued.tone);
    } finally {
      await provider.fastify.close();
    }
  });

  for (const greeting of ["Hello, how may I help you?", "Hola"]) for (const early of [false, true]) await t.test("Fireline: a goodbye said to the menu does not end the call, and a live greeting gets the opening: " + greeting + ", before the menu is recognized=" + early, async (st) => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const send = st.mock.method(voice, "twilioSend", () => {});
      const instructions = st.mock.method(voice, "modelSend", () => {});
      const ends = endCall.mock.callCount();
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const text = JSON.parse(JSON.parse(opts.body).input[1].content).current_incoming_transcript;
        const result = text === replayedMenu ? { action: "menu", quote: text.slice(-50) } : { action: "human", quote: text };
        return { ok: true, json: async () => ({ output_text: JSON.stringify(result) }) };
      });
      const session = { metadata: { streamSid: "MZmenu" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      await emit("session.started");
      await emit("session.input_transcript.delta", replayedMenu);
      const recognize = async () => {
        t.mock.timers.tick(1000);
        await new Promise(setImmediate);
      };
      if (!early) await recognize();
      for (const phrase of ["Thank you so much, have a great day.", "Mm-hmm."]) {
        await emit("session.output_transcript.delta", phrase);
        await emit("session.output_audio.delta", "AAAAAA==");
        await new Promise(setImmediate);
      }
      if (early) await recognize();
      assert.equal(send.mock.callCount(), 2);
      t.mock.timers.tick(5000);
      await new Promise(setImmediate);
      assert.equal(endCall.mock.callCount(), ends);
      assert.equal(instructions.mock.callCount(), 0);
      t.mock.timers.tick(5000);
      await new Promise(setImmediate);
      await emit("session.input_transcript.delta", greeting);
      t.mock.timers.tick(2000);
      await new Promise(setImmediate);
      assert.equal(endCall.mock.callCount(), ends);
      assert.equal(instructions.mock.callCount(), 1);
      assert.match(instructions.mock.calls[0].arguments[1].content, /say it now, even if you already said it to the recording/);
      // The new opening is slow to start. The old goodbye must not end the call meanwhile.
      t.mock.timers.tick(8000);
      await new Promise(setImmediate);
      assert.equal(endCall.mock.callCount(), ends);
      await finishCall({ callSid: call_id });
    } finally {
      await provider.fastify.close();
    }
  });

  await t.test("the first receptionist reply reaches Twilio immediately, even with automatic routing available", async (st) => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const frames = [];
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
        send(frame, cb) { frames.push(JSON.parse(frame)); cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      st.mock.method(voice, "twilioSend", (_id, frame) => frames.push(frame));
      const instructions = st.mock.method(voice, "modelSend", () => {});
      const session = { metadata: { streamSid: "MZauto" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const hear = (text) => emit("session.input_transcript.delta", text);
      const audio = Buffer.alloc(160).toString("base64");
      const quote = "For office hours, press two.";
      let resolveDecision;
      let menuChecks = 0;
      st.mock.method(globalThis, "fetch", async (_url, opts) => {
        if (JSON.parse(opts.body).text.format.name !== "phone_menu_decision") {
          return { ok: true, json: async () => ({ output_text: '{"status":"completed"}' }) };
        }

        // The separate check for a recorded answer never touches the reply or the key.
        if (JSON.parse(JSON.parse(opts.body).input[1].content).segments) return { ok: false, status: 500, json: async () => ({}) };
        menuChecks++;
        const { current_incoming_transcript: prompt } = JSON.parse(JSON.parse(opts.body).input[1].content);
        if (prompt !== quote && prompt !== "For weekend hours press 1.") {
          const action = prompt.startsWith("Hello") ? "human" : "wait";
          return { ok: true, json: async () => ({ output_text: JSON.stringify({ action, quote: prompt }) }) };
        }
        await new Promise(resolve => { resolveDecision = resolve; });
        const keys = prompt === quote ? "2" : "1";
        return { ok: true, json: async () => ({ output_text: JSON.stringify({ action: "press", keys, inputMode: "keypad", quote: prompt, destination: prompt === quote ? "office hours" : "weekend hours" }) }) };
      });
      await emit("session.started");
      await hear("Thank you for calling Example Services. How can I help you today?");
      await emit("session.output_audio.delta", audio);
      assert.deepEqual(frames, [{ event: "media", streamSid: "MZauto", media: { payload: audio } }]);
      t.mock.timers.tick(2000);
      await new Promise(setImmediate);
      assert.equal(menuChecks, 1);
      await hear(quote);
      await reportAmd({ callSid: call_id, answeredBy: "machine_end_silence", isMachine: true });
      assert.equal(instructions.mock.callCount(), 0);
      t.mock.timers.tick(2000);
      assert.equal(menuChecks, 2);
      await emit("session.output_audio.delta", audio);
      assert.equal(frames[1].media.payload, audio);
      resolveDecision();
      await new Promise(setImmediate);
      assert.equal(menuChecks, 2);
      assert.deepEqual(frames.map(f => f.event), ["media", "media", "clear", "dtmf", "mark"]); // The key does not wait behind our speech.
      assert.equal(frames[3].dtmf.digits, "2");
      socket.emit("message", JSON.stringify(frames[4]));
      await hear("For weekend hours press 1.");
      t.mock.timers.tick(2000);
      assert.equal(menuChecks, 3);
      await hear("Hello, how may I help you?");
      resolveDecision();
      await new Promise(setImmediate);
      t.mock.timers.tick(2500);
      await new Promise(setImmediate);
      await emit("session.output_audio.delta", audio);
      assert.equal(menuChecks, 4);
      assert.deepEqual(frames.map(f => f.event), ["media", "media", "clear", "dtmf", "mark", "media"]);
      await finishCall({ callSid: call_id });
      const events = provider.getOutcome(call_id).record.events;
      assert.ok(!events.some(e => e.evt === "phone_menu.monitor_result"));
      assert.equal(events.find(e => e.reason === "queued").proposal.digit, "2");
      assert.equal(events.find(e => e.reason === "queued").proposal.afterSpeech, true);
      assert.equal(events.find(e => e.reason === "queued").proposal.inputMode, "keypad");
      const before = menuChecks;
      const off = { ...job, scenario_details: { phone_menu_mode: "off" } };
      const { call_id: offId } = await provider.placeCall({ job: off, dialTo: job.target.phone_number });
      const offSession = { metadata: { streamSid: "MZoff" } };
      await voice.dispatchModelEvent(offId, offSession, { type: "session.started" });
      await voice.dispatchModelEvent(offId, offSession, { type: "session.input_transcript.delta", delta: quote });
      t.mock.timers.tick(3000);
      assert.equal(menuChecks, before);
      await finishCall({ callSid: offId });
    } finally {
      await provider.fastify.close();
    }
  });

  await t.test("the older inquiry name uses the menu model and resumes the call brief after a live greeting", async (st) => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const menuJob = { ...job, scenario_details: { phone_menu_mode: "inquiry" } };
      const { call_id } = await provider.placeCall({ job: menuJob, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const frames = [];
      const sent = st.mock.fn((payload, callback) => {
        frames.push(JSON.parse(payload));
        callback();
      });
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send: sent });
      st.mock.method(voice, "getWebSocket", () => socket);
      const voiceInstruction = st.mock.method(voice, "modelSend", () => {});
      const session = { metadata: { streamSid: "MZfixture" } };
      await voice.dispatchModelEvent(call_id, session, { type: "session.started" });
      const hear = async (delta, id = call_id) => {
        await voice.dispatchModelEvent(id, id === call_id ? session : { metadata: {} }, {
          type: "session.input_transcript.delta", delta,
        });
      };

      const decide = st.mock.method(globalThis, "fetch", async (_url, options) => {
        const request = JSON.parse(options.body);
        if (request.text.format.name !== "phone_menu_decision") {
          return { ok: true, json: async () => ({ output_text: '{"status":"completed","call_successful":true}' }) };
        }
        const { current_incoming_transcript: text, approved_destination: destination } = JSON.parse(request.input[1].content);
        assert.equal(destination, undefined);
        assert.match(JSON.parse(request.input[1].content).authorized_objective, /open this Sunday/);
        if (text === "Hours desk, hello?") {
          return { ok: true, json: async () => ({ output_text: JSON.stringify({ action: "human", quote: text }) }) };
        }
        assert.equal(text, "Para consultar el horario, pulse dos.");
        return { ok: true, json: async () => ({ output_text: JSON.stringify({ action: "press", keys: "2", quote: text, inputMode: "keypad", destination: "horario" }) }) };
      });

      assert.equal(provider.capabilities.dtmf, true);
      await hear("Press 2 for office hours.", "CAstale");
      await hear("Para consultar el horario,");
      t.mock.timers.tick(500);
      assert.equal(decide.mock.callCount(), 0);
      await hear(" pulse dos.");
      t.mock.timers.tick(2000);
      await new Promise(setImmediate);
      assert.equal(decide.mock.callCount(), 1);
      assert.deepEqual(frames[0], {
        event: "dtmf", streamSid: "MZfixture", dtmf: { digits: "2" },
      });
      const marker = frames[1];
      assert.deepEqual(marker, { event: "mark", streamSid: "MZfixture", mark: { name: "callwright-keypad" } });
      socket.emit("message", JSON.stringify({ ...marker, streamSid: "MZother" }));
      assert.equal(socket.listenerCount("message"), 1);
      socket.emit("message", JSON.stringify(marker));
      assert.equal(socket.listenerCount("message"), 0);
      // A carrier mistake on the menu cannot authorize voicemail.
      await reportAmd({ callSid: call_id, answeredBy: "machine_end_silence", isMachine: true });
      assert.equal(voiceInstruction.mock.callCount(), 0);
      await hear("Hours desk, hello?");
      t.mock.timers.tick(2000);
      await new Promise(setImmediate);
      assert.match(voiceInstruction.mock.calls.at(-1).arguments[1].content, /say it now, even if you already said it to the recording/);
      assert.equal(endCall.mock.callCount(), 0);
      assert.equal(sent.mock.callCount(), 2);
      await finishCall({ callSid: call_id });
      await hear(" Press 2 for office hours.");
      assert.equal(sent.mock.callCount(), 2);
      assert.equal(provider.getOutcome(call_id).record.events.filter(({ evt }) => evt === "phone_menu.tone_queued").length, 1);
      assert.equal(provider.getOutcome(call_id).record.events.filter(({ evt }) => evt === "phone_menu.playback_mark").length, 1);

      const prompt = "Press any key on your keypad and you will hear it played back";
      const echoJob = { ...job, scenario_details: { phone_keypad_prompt: prompt, phone_keypad_digit: "1" } };
      const { call_id: echoId } = await provider.placeCall({ job: echoJob, dialTo: KEYPAD_TEST_NUMBER });
      const echoSession = { metadata: { streamSid: "MZecho" } };
      await voice.dispatchModelEvent(echoId, echoSession, { type: "session.started" });
      assert.equal(dial.mock.calls.at(-1).arguments[0].sessionConfig.delegation.responses.tool_choice, "none");
      await voice.dispatchModelEvent(echoId, echoSession, { type: "session.input_transcript.delta", delta: prompt.replace(/ back$/, "") });
      await reportAmd({ callSid: echoId, answeredBy: "machine_end_silence", isMachine: true });
      assert.equal(endCall.mock.callCount(), 0);
      await voice.dispatchModelEvent(echoId, echoSession, { type: "session.output_transcript.delta", delta: "One." });
      await voice.dispatchModelEvent(echoId, echoSession, { type: "session.output_audio.delta", delta: "AAAAAA==" });
      assert.equal(sent.mock.callCount(), 2);
      await voice.dispatchModelEvent(echoId, echoSession, { type: "session.input_transcript.delta", delta: " back." });
      assert.deepEqual(echoSession.metadata.transcript, [{ role: "user", text: `${prompt}.` }]);
      assert.equal(sent.mock.callCount(), 2);
      await voice.dispatchModelEvent(echoId, echoSession, { type: "session.input_transcript.delta", delta: " Press the star key to hear this menu again. Press the hash key to end the call" });
      assert.deepEqual(frames[2], {
        event: "dtmf", streamSid: "MZecho", dtmf: { digits: "WWWW1" },
      });
      socket.emit("message", JSON.stringify(frames[3]));
      assert.equal(socket.listenerCount("message"), 0);
      await reportAmd({ callSid: echoId, answeredBy: "machine_end_silence", isMachine: true });
      t.mock.timers.tick(11999);
      assert.equal(endCall.mock.callCount(), 0);
      t.mock.timers.tick(1);
      assert.deepEqual(endCall.mock.calls[0].arguments, [echoId]);
      await finishCall({ callSid: echoId });
      assert.ok(provider.getOutcome(echoId).record.events.some(({ evt }) => evt === "hangup.keypad_test_complete"));

      for (const [answerDelay, connectedTime, reason] of [
        [0, 55000, "hangup.keypad_test_timeout"],
        [20000, 50000, "hangup.max_duration"],
      ]) {
        const before = endCall.mock.callCount();
        const { call_id } = await provider.placeCall({ job: echoJob, dialTo: KEYPAD_TEST_NUMBER });
        t.mock.timers.tick(answerDelay);
        await voice.dispatchModelEvent(call_id, { metadata: {} }, { type: "session.started" });
        t.mock.timers.tick(connectedTime - 1);
        assert.equal(endCall.mock.callCount(), before);
        t.mock.timers.tick(1);
        assert.deepEqual(endCall.mock.calls.at(-1).arguments, [call_id]);
        await finishCall({ callSid: call_id });
        assert.ok(provider.getOutcome(call_id).record.events.some(({ evt }) => evt === reason));
      }
      const { call_id: regularId } = await provider.placeCall({ job: echoJob, dialTo: job.target.phone_number });
      assert.equal(dial.mock.calls.at(-1).arguments[0].sessionConfig.delegation.responses.tool_choice, "auto");
      await finishCall({ callSid: regularId });
    } finally {
      await provider.fastify.close();
    }
  });

  for (const ending of ["recording", "person"]) await t.test("an automatic call ends with a " + ending, async st => {
    endCall.mock.resetCalls();
    const provider = await createGptLiveProvider({ ...config, silentIvrV2: true, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: inquiry, dialTo: job.target.phone_number });
      assert.equal(dial.mock.calls.at(-1).arguments[0].callOptions.timeLimit, 85);
      const voice = channel.provider;
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send(_, cb) { cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      st.mock.method(voice, "modelSend", () => {});
      let scorings = 0;
      const none = { action: "wait", key: "", route: "", access: "none", transition: "unclear", offer: 0, evidence: 0, progress: "missing", answer: "" };
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const body = JSON.parse(opts.body);
        let d;
        if (body.text.format.name === "call_analysis") {
          scorings++;
          const goals = JSON.parse(body.input[1].content.match(/^Goals: (.*)$/m)[1]);
          d = { goals: goals.map(({ key, capture }) => ({ key, status: "met", value: capture === "boolean" ? true : capture ? ["19:00"] : null, reason: "Heard." })),
            follow_up: false, voicemail: false, call_summary: "Heard it.", booked_date: null, booked_time: null, confirmation_ref: null };
        } else if (body.text.format.name === "phone_menu_decision" && !JSON.parse(body.input[1].content).segments) {
          const quote = JSON.parse(body.input[1].content).current_incoming_transcript;
          d = ending === "person" ? { action: "human", quote } : { action: "wait", quote };
        } else d = ending === "person" ? { ...none, scene: "person" }
          : { ...none, scene: "recording", progress: "complete", answer: "Yes, tables are free.",
            evidence: JSON.parse(body.input[1].content).segments.at(-1).id };
        return { ok: true, json: async () => ({ output_text: JSON.stringify(d) }) };
      });
      const session = { metadata: { streamSid: "MZone" } };
      voice.calls.set(call_id, { twilioWs: socket });
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const pass = async (ticks) => { for (let i = 0; i < ticks; i++) { t.mock.timers.tick(500); await new Promise(setImmediate); } };
      await emit("session.started");
      await emit("session.input_transcript.delta", ending === "person" ? "Hello, this is Sam." : "We have tables free tonight.");
      await pass(3);
      if (ending === "recording") await emit("session.input_transcript.delta", " Please come by.");
      await pass(8);
      assert.equal(endCall.mock.callCount(), ending === "recording" ? 1 : 0);
      await finishCall({ callSid: call_id, metadata: session.metadata });
      const { record } = provider.getOutcome(call_id);
      assert.equal(record.events.some(e => e.evt === "hangup.recorded_answer"), ending === "recording");
      assert.equal(scorings, 1);
      assert.equal(record.analysis.outcome.successful, true);
      assert.ok(record.analysis.goals.length && record.analysis.goals.every(g => g.status === "met"));
      assert.equal(record.analysis.custom_analysis_data.recorded_answer, ending === "recording" ? "Yes, tables are free." : undefined);
      assert.equal(record.analysis.outcome.status, ending === "recording" ? "completed" : "info_gathered");
    } finally { endCall.mock.resetCalls(); await provider.fastify.close(); }
  });

  await t.test("silent V2 saves an answer that a later check drops in the private record only", async st => {
    const provider = await createGptLiveProvider({ ...config, silentIvrV2: true, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const nav = { ...job, request: { ...job.request, summary: objective, opening_ask: objective }, scenario_details: { phone_menu_mode: "navigate" } };
      const { call_id } = await provider.placeCall({ job: nav, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send(_, cb) { cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      const dropped = "Unsupported forecast";
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const { phase } = JSON.parse(JSON.parse(opts.body).input[1].content);
        const d = phase === "live"
          ? { scene: "recording", action: "wait", progress: "complete", answer: dropped, evidence: 1 }
          : { scene: "recording", action: "wait", progress: "partial", answer: "", evidence: 0 };
        return { ok: true, json: async () => ({ output_text: JSON.stringify(d) }) };
      });
      const session = { metadata: { streamSid: "MZdropped" } };
      voice.calls.set(call_id, { twilioWs: socket });
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      await emit("session.started");
      await emit("session.input_transcript.delta", "The forecast for Tucson.");
      t.mock.timers.tick(1000);
      await new Promise(setImmediate);
      await emit("session.input_transcript.delta", " Correction,");
      await finishCall({ callSid: call_id });
      const { record } = provider.getOutcome(call_id);
      assert.deepEqual(record.navigationDiscardedAnswers.map(d => [d.stage, d.reason, d.answer]),
        [["provisional", "unresolved", dropped]]);
      assert.equal(record.analysis.outcome.status, "failed");
      assert.doesNotMatch(JSON.stringify([record.events, record.analysis]), /Unsupported forecast/);
    } finally { await provider.fastify.close(); }
  });

  await t.test("silent V2 observes playback, stays muted and saves a final answer after disconnect", async st => {
    const provider = await createGptLiveProvider({ ...config, silentIvrV2: true, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const nav = { ...job, request: { ...job.request, summary: objective, opening_ask: objective }, scenario_details: { phone_menu_mode: "navigate" } };
      const { call_id } = await provider.placeCall({ job: nav, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const frames = [], requests = [];
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
        send(frame, cb) { frames.push(JSON.parse(frame)); cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      const answer = "Tucson today high 71, tonight low 42.";
      const first = { scene: "menu", action: "press", key: "2", route: "desert", access: "public",
        transition: "initial", offer: 1, evidence: 0, progress: "missing", answer: "" };
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const body = JSON.parse(opts.body);
        const input = JSON.parse(body.input[1].content);
        requests.push({input, actions:body.text.format.schema.properties.action?.enum});
        const d = input.phase === "final"
          ? { ...first, scene: "recording", action: "wait", key: "", route: "", access: "none",
              offer: 0, transition: "same", progress: "complete", answer, evidence: 4 }
          : input.tones?.length ? { ...first, key: "1", route: "Tucson", transition: "new", offer: 3 } : first;
        return { ok: true, json: async () => ({ output_text: JSON.stringify(d) }) };
      });
      const session = { metadata: { streamSid: "MZtestV2" } };
      voice.calls.set(call_id, { twilioWs: socket });
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      const tick = async () => { t.mock.timers.tick(1000); await new Promise(setImmediate); };
      await emit("session.started");
      for (const track of ["inbound","outbound"]) {
        socket.emit("message", JSON.stringify({event:"media",media:{track,payload:Buffer.alloc(160,255).toString("base64")}}));
      }
      await emit("session.input_transcript.delta", "For lower elevation and desert forecasts press two.");
      await emit("session.output_audio.delta", "AAAAAA==");
      await tick();
      assert.equal(requests[0]?.input.phase, "live");
      assert.deepEqual(frames.map(f=>f.event), ["dtmf","mark"]);
      await emit("session.input_transcript.delta", " For mountain forecasts press three.");
      socket.emit("message", JSON.stringify({...frames[1],streamSid:"wrong"}));
      await tick();
      assert.equal(requests.length, 1);
      await emit("session.input_transcript.delta", " For Tucson press one.");
      socket.emit("message", JSON.stringify(frames[1]));
      await tick();
      assert.equal(requests[1].input.tones[0].playedThrough, 3);
      assert.deepEqual(frames.map(f=>f.event), ["dtmf","mark","dtmf","mark"]);
      assert.deepEqual(frames.filter(f=>f.dtmf).map(f=>f.dtmf.digits), ["2","1"]);
      socket.emit("message", JSON.stringify(frames[3]));
      await emit("session.input_transcript.delta", answer);
      await finishCall({ callSid: call_id });
      assert.deepEqual(requests.map(q=>q.input.phase), ["live","live","final"]);
      assert.deepEqual(requests[2].actions, ["wait"]);
      const { record } = provider.getOutcome(call_id);
      assert.equal(record.analysis.custom_analysis_data.recorded_answer, answer);
      assert.equal(record.analysis.outcome.successful, true);
      assert.equal(record.events.filter(e=>e.evt==="phone_menu.playback_mark").length, 2);
      assert.deepEqual(record.navigationProposals.map(p=>[p.request,p.digit,p.route,p.reason,p.segments]),[
        [1,"2","desert","queued",requests[0].input.segments],
        [2,"1","Tucson","queued",requests[1].input.segments],
      ]);
      assert.equal(record.navigationProposals[1].expectedTransition,"new");
      assert.equal(record.navigationProposals[1].sentThrough,1);
      assert.ok(record.events.every(e=>!e.segments && !e.route && !e.navigationProposals));
      assert.deepEqual(record.talkOverAudio.callerTimeline, [
        {startMs:0, receivedMs:20, nearSilentMs:20, loudMs:0, transcriptDeltas:4},
      ]);
      assert.ok(!record.events.some(e=>e.evt==="hangup.menu_navigation_complete" || e.evt==="phone_menu.monitor_result"));
      assert.equal(frames.length,4);
    } finally { await provider.fastify.close(); }
  });

  await t.test("Tucson queues a public menu digit and correlates the mark", async st => {
    const provider = await createGptLiveProvider({ ...config, silentIvrV2: false, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const nav = { ...job, request: { ...job.request, summary: objective, opening_ask: objective }, scenario_details: { phone_menu_mode: "navigate" } };
      const { call_id } = await provider.placeCall({ job: nav, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const frames = [];
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
        send(frame, cb) { frames.push(JSON.parse(frame)); cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      st.mock.method(globalThis, "fetch", async (_, opts) => {
        const request = JSON.parse(opts.body);
        const selector = request.text.format.schema.required.includes("progress");
        const evidence = JSON.parse(request.input[1].content);
        assert.equal(selector ? evidence.current : evidence.current_incoming_transcript, tucson);
        return { ok: true, json: async () => ({ output_text: JSON.stringify(selector ? {
          state: "menu", ending: "options", mapping: "unique", progress: "open", answer: "",
          destination: "desert forecasts", keys: "2",
        } : { action: "restricted", destination: "", keys: "", quote: "" }) }) };
      });
      const session = { metadata: { streamSid: "MZnav" } };
      await voice.dispatchModelEvent(call_id, session, { type: "session.started" });
      const split = tucson.indexOf(" two.");
      for (const delta of [tucson.slice(0, split), " ", tucson.slice(split + 1)]) {
        await voice.dispatchModelEvent(call_id, session, { type: "session.input_transcript.delta", delta });
      }
      t.mock.timers.tick(1000);
      await new Promise(setImmediate);
      assert.equal(frames[0]?.dtmf.digits, "2");
      socket.emit("message", JSON.stringify(frames[1]));
      await finishCall({ callSid: call_id });
      const { record } = provider.getOutcome(call_id);
      const queued = record.events.find(e => e.evt === "phone_menu.tone_queued");
      const monitor = record.events.find(e => e.evt === "phone_menu.monitor_result");
      assert.equal(monitor.proposal.verification, "verifier_declined");
      assert.equal(queued.digit, "2");
      assert.equal(queued.tone, 1);
      assert.equal(record.events.find(e => e.evt === "phone_menu.playback_mark").tone, queued.tone);
    } finally {
      await provider.fastify.close();
    }
  });

  for (const [destination, announcement, response] of [
    ["second menu", replayedMenu, "For sales press three. For billing press four."],
    ["voicemail", retestMenu, retestVoicemail],
  ]) await t.test(`silent inspection reaches ${destination} after one confirmed keypress`, async (st) => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const inspection = { ...job, scenario_details: { phone_menu_mode: "inspect", phone_menu_key: "2", phone_menu_prompt: option } };
      const { call_id } = await provider.placeCall({ job: inspection, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const frames = [];
      const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1,
        send(frame, cb) { frames.push(JSON.parse(frame)); cb?.(); } });
      st.mock.method(voice, "getWebSocket", () => socket);
      st.mock.method(voice, "twilioSend", (_id, frame) => frames.push(frame));
      const instructions = st.mock.method(voice, "modelSend", () => {});
      const session = { metadata: { streamSid: "MZsilent" } };
      const emit = (type, delta) => voice.dispatchModelEvent(call_id, session, { type, delta });
      await emit("session.started");
      await emit("session.input_transcript.delta", announcement);
      await emit("session.output_audio.delta", "AAAAAA==");
      t.mock.timers.tick(2000);
      await new Promise(setImmediate);
      assert.deepEqual(frames.map(f => f.event), ["dtmf", "mark"]);
      assert.equal(frames[0].dtmf.digits, "2");
      socket.emit("message", JSON.stringify(frames[1]));
      await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
      const classify = st.mock.method(globalThis, "fetch", async (_, opts) => {
        const request = JSON.parse(opts.body);
        assert.equal(JSON.parse(request.input[1].content).current_incoming_transcript, response);
        assert.ok(!request.text.format.schema.properties.action.enum.includes("press"));
        const action = destination === "voicemail" ? "voicemail" : "menu";
        return { ok: true, json: async () => ({ output_text: JSON.stringify({ action, quote: response }) }) };
      });
      await emit("session.input_transcript.delta", response);
      await emit("session.output_audio.delta", "AAAAAA==");
      t.mock.timers.tick(2000);
      await new Promise(setImmediate);
      t.mock.timers.tick(1000);
      assert.equal(classify.mock.callCount(), 1);
      assert.equal(frames.length, 2);
      assert.equal(instructions.mock.callCount(), 0);
      assert.deepEqual(endCall.mock.calls.at(-1).arguments, [call_id]);
      await finishCall({ callSid: call_id });
      const { record } = provider.getOutcome(call_id);
      assert.equal(record.analysis.outcome.status, "completed");
      if (destination === "voicemail") {
        assert.equal(record.analysis.outcome.successful, true);
        assert.equal(record.analysis.custom_analysis_data.destination, "voicemail");
        assert.match(record.analysis.outcome.reason, /reached voicemail/i);
      }
      assert.equal(record.latency.speechDeltas, 0);
      assert.equal(record.events.find(e => e.evt === "phone_menu.decision_result").reason, "queued");
    } finally {
      await provider.fastify.close();
    }
  });

  await t.test("auto ends the call once after two confirmed MGM passes", async st => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const session = { metadata: { streamSid: "MZloop" } };
      const before = endCall.mock.callCount();
      st.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({
        output_text: JSON.stringify(JSON.parse(body).text.format.name === "call_progress" ? { state: "stuck" }
          : { action: "menu", quote: mgm.split(".")[0] }),
      }) }));
      const emit = (type, delta) => channel.provider.dispatchModelEvent(call_id, session, { type, delta });
      await emit("session.started");
      await emit("session.input_transcript.delta", mgm);
      t.mock.timers.tick(1000);
      await new Promise(setImmediate);
      assert.equal(endCall.mock.callCount(), before);
      await emit("session.input_transcript.delta", " " + mgm);
      t.mock.timers.tick(1000);
      await new Promise(setImmediate);
      t.mock.timers.tick(1500);
      // The loop is checked against a queue, then given time for new words.
      await new Promise(setImmediate);
      for (let i = 0; i < 7; i++) t.mock.timers.tick(500);
      assert.equal(endCall.mock.callCount(), before + 1);
      assert.deepEqual(endCall.mock.calls.at(-1).arguments, [call_id]);
      await finishCall({ callSid: call_id });
      assert.ok(provider.getOutcome(call_id).record.events.some(e => e.evt === "hangup.phone_menu_loop"));
    } finally {
      await provider.fastify.close();
    }
  });

  await t.test("a call whose voice never starts is ended at Twilio", async () => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      updateCall.mock.resetCalls();
      t.mock.timers.tick(69000);
      await new Promise(setImmediate);
      assert.equal(updateCall.mock.callCount(), 0);
      updateCall.mock.mockImplementationOnce(async () => { throw new Error("Twilio is unavailable"); });
      t.mock.timers.tick(5000);
      await new Promise(setImmediate);
      assert.equal(updateCall.mock.callCount(), 1);
      updateCall.mock.mockImplementationOnce(async () => ({ status: "canceled" }));
      t.mock.timers.tick(31000);
      await new Promise(setImmediate);
      // Tried again, and a call canceled before it was dialed frees the line without a callback.
      assert.deepEqual(updateCall.mock.calls.map(c => c.arguments), Array(2).fill([call_id, { status: "completed" }]));
      for (let i = 0; i < 20 && !provider.getOutcome(call_id).ready; i++) await new Promise(setImmediate);
      assert.equal(provider.getOutcome(call_id).ready, true);
      assert.ok(provider.getOutcome(call_id).record.events.some(e => e.evt === "hangup.max_duration"));
    } finally {
      await provider.fastify.close();
    }
  });

  // The Fairmont and Hilton Berlin calls of 2026-12-31: one was cut off while waiting, one never ended.
  for (const [state, line, endsAt, evt] of [
    ["waiting", "We are presently assisting other guests and will be with you momentarily. ", null],
    ["stuck", "Für alle anderen Anfragen wählen Sie die Drei. ", 240000, "hangup.no_progress"],
    ["silence", null, 600000, "hangup.dead_line"],
  ]) await t.test("without a set cap a call lasts as long as it gets somewhere: " + state, async st => {
    const cap = process.env.CALLWRIGHT_MAX_CALL_MS;
    delete process.env.CALLWRIGHT_MAX_CALL_MS;
    endCall.mock.resetCalls();
    st.mock.method(globalThis, "fetch", async (_, { body }) => ({ ok: true, json: async () => ({
      output_text: JSON.stringify(JSON.parse(body).text.format.name === "call_progress"
        ? { state: state === "silence" ? "unclear" : state } : { action: "wait", quote: "" }),
    }) }));
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {}, checkVoice: async () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider, ws = new EventEmitter();
      const session = { metadata: { streamSid: "MZhold" } };
      voice.calls.set(call_id, { twilioWs: ws, modelWs: { readyState: 1, send() {} } });
      const said = delta => voice.dispatchModelEvent(call_id, session, { type: "session.input_transcript.delta", delta });
      await voice.dispatchModelEvent(call_id, session, { type: "session.started" });
      await said("Thank you for calling. ");
      const media = byte => JSON.stringify({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, byte).toString("base64") } });
      const loud = media(0x20), quiet = media(0xff);
      let ended;
      for (let ms = 1000; ms <= 45 * 60000 && !ended; ms += 1000) {
        ws.emit("message", line ? loud : quiet);
        if (line && ms % 20000 === 0) await said(line);
        t.mock.timers.tick(1000);
        await new Promise(setImmediate);
        if (endCall.mock.callCount()) ended = ms;
      }
      if (endsAt) assert.ok(ended >= endsAt && ended <= endsAt + 5000, String(ended));
      else assert.equal(ended, undefined);
      await finishCall({ callSid: call_id });
      const { events } = provider.getOutcome(call_id).record;
      assert.deepEqual(events.filter(e => e.evt.startsWith("hangup.")).map(e => e.evt), evt ? [evt] : []);
    } finally {
      process.env.CALLWRIGHT_MAX_CALL_MS = cap;
      endCall.mock.resetCalls();
      await provider.fastify.close();
    }
  });
});
