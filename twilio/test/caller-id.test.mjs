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
  process.env.CALLWRIGHT_HANGUP_DELAY_MS = "2500";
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
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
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
  t.mock.method(VoiceChannel.prototype, "getTwilioClientInternal", () => ({ calls: { create: createCall } }));
  const dial = t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation");
  for (const [defaultFrom, fromNumber, expected, callJob, reachesVoicemail] of [
    [undefined, undefined, primary, job],
    [tollFree, undefined, tollFree, job],
    [tollFree, primary, primary, inquiry],
    [tollFree, primary, primary, inquiry, true],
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

      if (reachesVoicemail) {
        assert.match(options.sessionConfig.instructions, /Call end_call immediately with reason "voicemail" and stay silent/);
        await reportAmd({ callSid: call_id, answeredBy: "machine_end_other", isMachine: true });
        assert.equal(endCall.mock.callCount(), 0);
        await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
        await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
        assert.deepEqual(endCall.mock.calls.map(({ arguments: args }) => args), [[call_id]]);
        await finishCall({ callSid: call_id });
        const { record } = provider.getOutcome(call_id);
        assert.equal(record.analysis.outcome.status, "voicemail");
        assert.equal(record.analysis.goals[0].value, null);
        assert.deepEqual(record.transcript, []);
      } else if (callJob === inquiry) {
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

  await t.test("agent-triggered voicemail hang-up is immediate and other end calls stay delayed", async () => {
    const provider = await createGptLiveProvider({ ...config, twilio: callerIdConfig(numberEnv) }, { log: () => {} });
    try {
      for (const [voicemailAction, reason, immediate] of [
        ["hang_up", "voicemail", true],
        ["hang_up", "finished", false],
        ["leave_message", "voicemail", false],
      ]) {
        const before = endCall.mock.callCount();
        const { call_id } = await provider.placeCall({ job, dialTo: job.target.phone_number, voicemailAction });
        const result = await channel.provider.runToolCall(call_id, "end_call", JSON.stringify({ reason }));
        assert.deepEqual(result, { ok: true });
        assert.equal(endCall.mock.callCount(), before + Number(immediate));
        if (immediate) {
          await reportAmd({ callSid: call_id, answeredBy: "machine_end_beep", isMachine: true });
        } else {
          t.mock.timers.tick(2499);
          assert.equal(endCall.mock.callCount(), before);
          t.mock.timers.tick(1);
        }
        assert.equal(endCall.mock.callCount(), before + 1);
        assert.deepEqual(endCall.mock.calls.at(-1).arguments, [call_id]);
        await finishCall({ callSid: call_id });
        const { record } = provider.getOutcome(call_id);
        assert.equal(record.analysis.outcome.status, immediate ? "voicemail" : "failed");
      }
    } finally {
      await provider.fastify.close();
    }
  });
});
