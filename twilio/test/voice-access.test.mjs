import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GPTLiveProvider, TACConfig, VoiceChannel } from "twilio-agent-connect";
import { assertVoiceAccess } from "../src/voice-access.mjs";

const refused = (status) => new Error(`Unexpected server response: ${status}`);
const fast = { apiKey: "sk-test", timeoutMs: 20, retryMs: 1 };

test("a working key opens one connection, sends nothing and closes it", async () => {
  const seen = [];
  let closed = 0;
  await assertVoiceAccess({ ...fast, open: async (url, headers) => {
    seen.push([url, headers.Authorization]);
    return { close: () => closed++, send: () => assert.fail("nothing may be sent") };
  } });
  assert.deepEqual(seen, [["wss://api.openai.com/v1/live/sessions", "Bearer sk-test"]]);
  assert.equal(closed, 1);
});

test("a refused key stops at once; other failures get a second try", async () => {
  for (const [error, tries, message] of [
    [refused(401), 1, /rejected the server's API key/], [refused(403), 1, /permissions/], [refused(429), 2, /credit, spending limit/],
    [refused(503), 2, /answered with an error \(503\)/], [new Error("ENOTFOUND"), 2, /couldn't be reached/],
  ]) {
    let count = 0;
    await assert.rejects(assertVoiceAccess({ ...fast, open: async () => { count++; throw error; } }), (e) => {
      assert.match(e.message, message);
      assert.match(e.message, /nobody's phone rang/);
      assert.doesNotMatch(e.message, /sk-test/);
      return true;
    });
    assert.equal(count, tries);
  }
  let count = 0;
  await assertVoiceAccess({ ...fast, open: async () => { if (++count === 1) throw refused(503); return { close() {} }; } });
  assert.equal(count, 2);
});

test("a connection that opens after the timeout is still closed", async () => {
  let closed = 0;
  await assert.rejects(assertVoiceAccess({ ...fast, open: () => new Promise((resolve) => setTimeout(() => resolve({ close: () => closed++ }), 40)) }), /couldn't be reached/);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(closed, 2);
});

test("placeCall never dials when OpenAI rejects the key, and works once it is accepted", async (t) => {
  process.env.CALLWRIGHT_RESULTS_DIR = mkdtempSync(path.join(tmpdir(), "voice-access-"));
  process.env.OPENAI_API_KEY = "offline";
  const from = "+12025550113", to = "+12025550112", domain = "voice.invalid";
  t.mock.method(TACConfig, "fromEnv", () => new TACConfig({
    accountSid: "AC" + "a".repeat(32), authToken: "test", apiKey: "SK" + "b".repeat(32),
    apiSecret: "offline", phoneNumber: from, phoneNumbers: [from], voicePublicDomain: domain,
  }));
  let accepted = false;
  t.mock.method(GPTLiveProvider.prototype, "openModelSocket", async () => { if (!accepted) throw refused(401); return { close() {} }; });
  const dial = t.mock.method(VoiceChannel.prototype, "initiateOutboundConversation", async () => ({ callSid: "CA" + "4".repeat(32) }));
  const { createGptLiveProvider } = await import("../src/provider.mjs");
  const provider = await createGptLiveProvider({
    models: { live: "gpt-live-1", delegate: "test", voice: "marin" }, port: 0,
    twilio: { authToken: "test", publicDomain: domain, callerIdOptions: [from], callFrom: from },
  }, { log() {} });
  t.after(() => provider.fastify.close());
  const job = { call_type: "general_inquiry", target: { business_name: "Cafe", phone_number: to }, principal: { anonymous: true },
    request: { summary: "Ask about Sunday hours", opening_ask: "Are you open on Sunday?" } };
  await assert.rejects(provider.placeCall({ job, dialTo: to }), /rejected the server's API key/);
  assert.equal(dial.mock.callCount(), 0);
  assert.equal(provider.isBusy(), false);
  accepted = true;
  assert.equal((await provider.placeCall({ job, dialTo: to })).call_id, "CA" + "4".repeat(32));
});
