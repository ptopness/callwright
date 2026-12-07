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
  t.mock.method(VoiceChannel.prototype, "onCallEnded", (handler) => { finishCall = handler; });
  t.mock.method(VoiceChannel.prototype, "onCallStatus", (handler) => { reportStatus = handler; });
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

      if (callJob === inquiry) {
        assert.match(options.sessionConfig.instructions, /open_today: Find out whether they are open today/);
        await reportStatus({ callSid: call_id, callStatus: "no-answer" });
        const { record } = provider.getOutcome(call_id);
        assert.equal(record.analysis.outcome.status, "no_answer");
        assert.equal(record.analysis.goals[0].status, "unverified");
      } else {
        await finishCall({ callSid: call_id });
      }
      assert.equal(provider.getOutcome(call_id).record.from, expected);
    } finally {
      await provider.fastify.close();
    }
  }
});
