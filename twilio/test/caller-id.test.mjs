import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TACConfig, VoiceChannel } from "twilio-agent-connect";
import { callerIdConfig } from "../src/caller-id.mjs";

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
  delete process.env.CALLWRIGHT_DEFAULT_CALLBACK;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { config } = await import("../src/config.mjs");
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const job = JSON.parse(readFileSync(new URL("../jobs/01-simple-inquiry.json", import.meta.url), "utf8"));
  const inquiry = { ...job, request: {
    goal_type: "information", summary: "Ask whether they are open today.",
    opening_ask: "Are you open today?",
    success_when: [{ key: "open_today", criterion: "Find out whether they are open today.", capture: "boolean" }],
  } };
  t.mock.timers.enable({ apis: ["setInterval"] });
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
  let channel;
  const mediaSessions = new Map();
  t.mock.method(VoiceChannel.prototype, "onCallEnded", function (handler) {
    channel = this;
    finishCall = handler;
  });
  t.mock.method(VoiceChannel.prototype, "onCallStatus", (handler) => { reportStatus = handler; });
  t.mock.method(VoiceChannel.prototype, "getConversationSession", (id) => mediaSessions.get(id));
  const createCall = t.mock.fn(async () => ({ sid: `CAfake${createCall.mock.callCount()}` }));
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({ calls: { create: createCall } }));
  const dial = t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation");
  for (const [defaultFrom, fromNumber, expected, callJob] of [
    [undefined, undefined, primary, job],
    [tollFree, undefined, tollFree, job],
    [tollFree, primary, primary, inquiry],
  ]) {
    const twilio = callerIdConfig({ ...numberEnv, TWILIO_CALL_FROM: defaultFrom });
    const provider = await createGptLiveProvider({ ...config, twilio }, { log: () => {} });
    try {
      const { call_id } = await provider.placeCall({ job: callJob, dialTo: callJob.target.phone_number, fromNumber });
      const [options] = dial.mock.calls.at(-1).arguments;
      const [callParams] = createCall.mock.calls.at(-1).arguments;
      assert.equal(callParams.from, expected);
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
        analyzed({ ok: true, json: async () => ({ output_text: '{"status":"completed","call_successful":true}' }) });
        await finishing;
        fetchMock.mock.restore();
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

  await t.test("press_digit queues a DTMF frame on its own active outbound stream", async (st) => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {} });
    try {
      const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number });
      const voice = channel.provider;
      const sent = st.mock.fn((_payload, callback) => callback());
      const socket = { OPEN: 1, readyState: 1, send: sent };
      st.mock.method(voice, "getWebSocket", () => socket);
      const responses = st.mock.method(voice, "modelSend", () => {});
      const session = { metadata: { streamSid: "MZfixture" } };
      const press = async (digit, id = call_id) => {
        await voice.dispatchModelEvent(id, session, {
          type: "response.event",
          event: { type: "response.output_item.done", item: {
            type: "function_call", name: "press_digit", status: "completed",
            call_id: "fc_fixture", arguments: JSON.stringify({ digit }),
          } },
        });
        return JSON.parse(responses.mock.calls.at(-2).arguments[1].item.output);
      };

      assert.equal(provider.capabilities.dtmf, true);
      assert.deepEqual(await press("2"), { ok: true, queued: true });
      assert.deepEqual(JSON.parse(sent.mock.calls[0].arguments[0]), {
        event: "dtmf", streamSid: "MZfixture", dtmf: { digits: "2" },
      });
      for (const invalid of ["23", "2\n", 2, "A"]) {
        assert.match((await press(invalid)).error, /Choose one keypad digit/);
      }
      assert.match((await press("#", "CAstale")).error, /No active outbound/);
      socket.readyState = 3;
      assert.match((await press("*")).error, /media stream is unavailable/);
      assert.equal(sent.mock.callCount(), 1);
      socket.readyState = 1;
      socket.send = (_payload, callback) => callback(new Error("Socket closed during send"));
      assert.match((await press("#")).error, /Could not send/);
      await finishCall({ callSid: call_id });
      assert.match((await press("0")).error, /No active outbound/);
    } finally {
      await provider.fastify.close();
    }
  });
});
