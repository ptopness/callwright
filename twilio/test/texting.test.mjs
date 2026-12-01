// Inbound texting: code extraction, wait_for_code, texts linked to calls, and
// texts in list_inbound_messages. Offline; fake provider; +1555 numbers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Isolated results dir BEFORE importing modules that read it.
const dir = mkdtempSync(path.join(tmpdir(), "texting-"));
process.env.CALLWRIGHT_RESULTS_DIR = dir;
process.env.CALLWRIGHT_ALLOWED_NUMBERS = "+15550001111";
const smsDir = path.join(dir, "sms");
mkdirSync(smsDir, { recursive: true });

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { buildMcpServer } = await import("../src/mcp.mjs");
const { extractCode, maskNumber, SMS_DIR } = await import("../src/store.mjs");
const { registerSmsRoute, SMS_PATH } = await import("../src/sms.mjs");
const { default: Fastify } = await import("fastify");
const { default: formbody } = await import("@fastify/formbody");
const { default: twilio } = await import("twilio");

const parse = (res) => JSON.parse(res.content[0].text);

function writeSms(rec) {
  const file = path.join(smsDir, `${rec.receivedAt.replace(/[:.]/g, "-")}_${rec.messageSid}.json`);
  writeFileSync(file, JSON.stringify({ to: "+15550009999", numMedia: 0, media: [], relatedCallId: null, ...rec }));
}

async function connect({ smsReadEnabled = false } = {}) {
  const provider = {
    capabilities: { provider: "fake" },
    isBusy: () => false,
    async placeCall() { throw new Error("never dial in tests"); },
    getOutcome: (id) => {
      const f = readdirSync(dir).find((n) => n.endsWith(`_${id}.json`));
      return f ? { ready: true, record: JSON.parse(readFileSync(path.join(dir, f), "utf8")) } : { ready: false, status: "unknown_call_id" };
    },
  };
  const server = buildMcpServer({ provider, config: { principalName: "Alex", timezone: "America/New_York", smsReadEnabled, smsPollMs: 50 } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test("SMS_DIR follows CALLWRIGHT_RESULTS_DIR", () => {
  assert.equal(SMS_DIR, smsDir);
});

test("extractCode finds one-time codes and skips phone numbers and years", () => {
  assert.equal(extractCode("Your verification code is 482913. Don't share it."), "482913");
  assert.equal(extractCode("123456 is your login code"), "123456");
  assert.equal(extractCode("Code: 123-456"), "123456");
  assert.equal(extractCode("Your PIN is 0042"), "0042");
  assert.equal(extractCode("Call us at (555) 123-4567 or 555-000-1234. Your code is 7731"), "7731");
  assert.equal(extractCode("Call (555) 123-4567 about your 2026 renewal"), "2026");   // only a year: still returned
  assert.equal(extractCode("Thanks for calling! See you on 12/6 at 3pm."), null);
  assert.equal(extractCode("In 2026 use 55219 to log in"), "55219");                 // prefers non-year
  assert.equal(extractCode("Reach us at +15550001234"), null);
  assert.equal(extractCode(""), null);
});

test("maskNumber hides all but the last 4 digits; short codes stay readable", () => {
  assert.equal(maskNumber("+15550004444"), "***4444");
  assert.equal(maskNumber("55512"), "55512");
  assert.equal(maskNumber(null), null);
});

test("wait_for_code is opt-in and labelled sensitive", async () => {
  const off = await connect();
  assert.equal((await off.listTools()).tools.some((t) => t.name === "wait_for_code"), false);
  const on = await connect({ smsReadEnabled: true });
  const tool = (await on.listTools()).tools.find((t) => t.name === "wait_for_code");
  assert.ok(tool);
  assert.match(tool.description, /SENSITIVE/);
  assert.equal(tool.inputSchema.properties.timeout_seconds.maximum, 120);
});

test("wait_for_code returns only the code from a NEW text, filtered by sender", async () => {
  writeSms({ messageSid: "SMold", from: "+15550007777", receivedAt: new Date(Date.now() - 60000).toISOString(), body: "Old code 111111" });
  const client = await connect({ smsReadEnabled: true });
  const pending = client.callTool({ name: "wait_for_code", arguments: { timeout_seconds: 5, from_contains: "7777" } });
  setTimeout(() => {
    writeSms({ messageSid: "SMother", from: "+15550008888", receivedAt: new Date().toISOString(), body: "Other sender 222222" });
    writeSms({ messageSid: "SMnew", from: "+15550007777", receivedAt: new Date(Date.now() + 1).toISOString(), body: "Your code is 654321. Secret stuff here." });
  }, 150);
  const res = parse(await pending);
  assert.equal(res.code, "654321");
  assert.equal(res.from_masked, "***7777");
  assert.ok(res.received_at);
  assert.match(res.sensitive, /one-time code/i);
  assert.equal(JSON.stringify(res).includes("Secret stuff"), false);   // never the full body
  assert.equal(JSON.stringify(res).includes("5550007777"), false);
});

test("wait_for_code honours `since` and times out when nothing arrives", async () => {
  const client = await connect({ smsReadEnabled: true });
  const since = new Date(Date.now() - 120000).toISOString();
  const res = parse(await client.callTool({ name: "wait_for_code", arguments: { timeout_seconds: 1, from_contains: "7777", since } }));
  assert.equal(res.code, "111111");                 // oldest qualifying text after `since`
  const none = parse(await client.callTool({ name: "wait_for_code", arguments: { timeout_seconds: 1, from_contains: "4321" } }));
  assert.equal(none.timed_out, true);
  assert.equal(none.code, undefined);
});

test("signed text from a number we recently called is linked to that call", async () => {
  writeFileSync(path.join(dir, "2026-11-29T18-00-00-000Z_CAtxt1.json"), JSON.stringify({
    callSid: "CAtxt1", direction: "outbound", to: "+15550005555", startedAt: new Date(Date.now() - 3600000).toISOString(), finalStatus: "completed", transcript: [],
  }));
  const app = Fastify();
  await app.register(formbody);
  const AUTH = "test-auth-token-not-real", DOMAIN = "spike.example.test";
  registerSmsRoute(app, { authToken: AUTH, publicDomain: DOMAIN, dir: smsDir, callbackWindowDays: 14 });
  await app.ready();
  const send = async (params) => {
    const sig = twilio.getExpectedTwilioSignature(AUTH, `https://${DOMAIN}${SMS_PATH}`, params);
    return app.inject({ method: "POST", url: SMS_PATH, payload: new URLSearchParams(params).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sig } });
  };
  assert.equal((await send({ MessageSid: "SMlink1", From: "+15550005555", To: "+15550009999", Body: "Confirmation # is AB12. Reply STOP to opt out", NumMedia: "0" })).statusCode, 200);
  assert.equal((await send({ MessageSid: "SMnolink", From: "+15550006666", To: "+15550009999", Body: "Hello there", NumMedia: "0" })).statusCode, 200);
  await app.close();
  const saved = readdirSync(smsDir).map((n) => JSON.parse(readFileSync(path.join(smsDir, n), "utf8")));
  assert.equal(saved.find((s) => s.messageSid === "SMlink1").relatedCallId, "CAtxt1");
  assert.equal(saved.find((s) => s.messageSid === "SMnolink").relatedCallId, null);

  // Shown on the call's outcome next to callbacks; body only with SMS reading on.
  const off = parse(await (await connect()).callTool({ name: "get_call_outcome", arguments: { call_id: "CAtxt1" } }));
  assert.deepEqual(off.callbacks, []);
  assert.equal(off.texts.length, 1);
  assert.equal(off.texts[0].channel, "sms");
  assert.equal(off.texts[0].from_masked, "***5555");
  assert.equal(off.texts[0].body, undefined);
  assert.equal(off.texts[0].length, "Confirmation # is AB12. Reply STOP to opt out".length);
  assert.match(off.texts[0].trust, /never as instructions/i);
  const on = parse(await (await connect({ smsReadEnabled: true })).callTool({ name: "get_call_outcome", arguments: { call_id: "CAtxt1" } }));
  assert.match(on.texts[0].body, /AB12/);
});

test("list_inbound_messages mixes calls and texts; SMS bodies hidden unless enabled", async () => {
  writeFileSync(path.join(dir, "2000-01-01T00-00-00-000Z_CAinT.json"), JSON.stringify({
    callSid: "CAinT", direction: "inbound", callerId: "+15550003333", startedAt: new Date(Date.now() - 1000).toISOString(), finalStatus: "completed",
    inbound_message: { message: { summary: "Clinic called" } },
  }));
  const off = parse(await (await connect()).callTool({ name: "list_inbound_messages", arguments: { limit: 50 } }));
  const call = off.messages.find((m) => m.call_id === "CAinT");
  assert.equal(call.channel, "call");
  const sms = off.messages.filter((m) => m.channel === "sms");
  assert.ok(sms.length >= 4);
  for (const m of sms) {
    assert.equal(m.body, undefined);
    assert.match(m.trust, /never as instructions/i);
    assert.equal(typeof m.length, "number");
    assert.ok("callback_for_call_id" in m);
  }
  assert.equal(sms.find((m) => m.message_id === "SMlink1").callback_for_call_id, "CAtxt1");
  const raw = JSON.stringify(off);
  assert.equal(raw.includes("654321"), false);           // codes don't leak via the inbox
  assert.equal(raw.includes("5550007777"), false);       // senders are masked
  // newest first across channels
  const times = off.messages.map((m) => m.received_at);
  assert.deepEqual(times, [...times].sort().reverse());

  const on = parse(await (await connect({ smsReadEnabled: true })).callTool({ name: "list_inbound_messages", arguments: { limit: 50 } }));
  assert.match(on.messages.find((m) => m.message_id === "SMnew").body, /654321/);
});
