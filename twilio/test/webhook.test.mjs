// Outbound webhooks (issue #5) and test-call callback skipping. No external network:
// deliveries go to a fake fetch or a local HTTP server on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "wh-"));
process.env.CALLWRIGHT_RESULTS_DIR = dir;   // before importing store.mjs

const {
  parseWebhookConfig, createWebhookSender, signWebhook, verifyWebhookSignature,
  smsEvent, callEvent, UNTRUSTED_NOTE,
} = await import("../src/webhook.mjs");
const { findRecentOutboundTo } = await import("../src/store.mjs");

const SECRET = "s".repeat(32);
const cfg = { enabled: true, urls: ["https://hooks.example.test/in"], secret: SECRET };
const noSleep = async () => {};

function fakeFetch(statuses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const s = statuses[Math.min(calls.length - 1, statuses.length - 1)];
    if (s === "throw") throw new TypeError("fetch failed");
    return { status: s, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  fn.calls = calls;
  return fn;
}

test("config: off when unset; needs https and a long secret", () => {
  assert.equal(parseWebhookConfig({}).enabled, false);
  assert.equal(parseWebhookConfig({ CALLWRIGHT_WEBHOOK_URL: "https://a.test/x" }).enabled, false);           // no secret
  assert.match(parseWebhookConfig({ CALLWRIGHT_WEBHOOK_URL: "https://a.test/x", CALLWRIGHT_WEBHOOK_SECRET: "short" }).problem, /16\+/);
  assert.match(parseWebhookConfig({ CALLWRIGHT_WEBHOOK_URL: "http://a.test/x", CALLWRIGHT_WEBHOOK_SECRET: SECRET }).problem, /https/);
  assert.equal(parseWebhookConfig({ CALLWRIGHT_WEBHOOK_URL: "http://localhost:9999/x", CALLWRIGHT_WEBHOOK_SECRET: SECRET }).enabled, true);
  const two = parseWebhookConfig({ CALLWRIGHT_WEBHOOK_URL: "https://a.test/x, https://b.test/y", CALLWRIGHT_WEBHOOK_SECRET: SECRET });
  assert.equal(two.enabled, true);
  assert.equal(two.urls.length, 2);
});

test("no POST when the webhook isn't configured", async () => {
  const f = fakeFetch([200]);
  const sender = createWebhookSender(parseWebhookConfig({}), { fetchImpl: f });
  assert.equal(sender.enabled, false);
  assert.deepEqual(await sender.emit("sms.received", { body: "x" }), []);
  assert.equal(f.calls.length, 0);
});

test("signs timestamp.body with HMAC-SHA256 and the receiver can verify it", async () => {
  const f = fakeFetch([200]);
  const [res] = await createWebhookSender(cfg, { fetchImpl: f, sleep: noSleep }).emit("sms.received", { from: "+15550001111" });
  assert.equal(res.ok, true);
  const { headers, body } = f.calls[0].init;
  assert.equal(headers["x-callwright-signature"], signWebhook(SECRET, headers["x-callwright-timestamp"], body));
  // The combined t=...,v1=... header carries the same timestamp and HMAC.
  assert.equal(headers["callwright-signature"], `t=${headers["x-callwright-timestamp"]},v1=${headers["x-callwright-signature"]}`);
  assert.ok(verifyWebhookSignature({ secret: SECRET, timestamp: headers["x-callwright-timestamp"], signature: headers["x-callwright-signature"], rawBody: body }));
  assert.equal(verifyWebhookSignature({ secret: SECRET, timestamp: headers["x-callwright-timestamp"], signature: headers["x-callwright-signature"], rawBody: body + " " }), false);
  assert.equal(verifyWebhookSignature({ secret: "x".repeat(32), timestamp: headers["x-callwright-timestamp"], signature: headers["x-callwright-signature"], rawBody: body }), false);
  // Replays: an old timestamp fails even with a valid signature for it.
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  assert.equal(verifyWebhookSignature({ secret: SECRET, timestamp: old, signature: signWebhook(SECRET, old, body), rawBody: body }), false);
  const payload = JSON.parse(body);
  assert.equal(payload.event, "sms.received");
  assert.equal(payload.trust, UNTRUSTED_NOTE);
  assert.equal(headers["x-callwright-event"], "sms.received");
  assert.equal(headers["x-callwright-delivery"], payload.id);
});

test("retries 5xx and network errors, then succeeds", async () => {
  const f = fakeFetch([503, "throw", 200]);
  const logs = [];
  const [res] = await createWebhookSender(cfg, { fetchImpl: f, sleep: noSleep, log: (e, d) => logs.push([e, d]) }).emit("sms.received", { body: "Your code is 123456" });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.equal(f.calls.length, 3);
  // Logs: no secret, body, or URL path.
  const logged = JSON.stringify(logs);
  assert.doesNotMatch(logged, /123456|sss|\/in\b/);
  assert.match(logged, /hooks\.example\.test/);
});

test("gives up after 3 retries; doesn't retry other 4xx", async () => {
  const always500 = fakeFetch([500]);
  const [a] = await createWebhookSender(cfg, { fetchImpl: always500, sleep: noSleep }).emit("x", {});
  assert.equal(a.ok, false);
  assert.equal(always500.calls.length, 4);
  const unauthorized = fakeFetch([401]);
  const [b] = await createWebhookSender(cfg, { fetchImpl: unauthorized, sleep: noSleep }).emit("x", {});
  assert.equal(b.ok, false);
  assert.equal(unauthorized.calls.length, 1);
  const tooMany = fakeFetch([429, 200]);
  await createWebhookSender(cfg, { fetchImpl: tooMany, sleep: noSleep }).emit("x", {});
  assert.equal(tooMany.calls.length, 2);
});

test("a slow receiver times out and is retried", async () => {
  let n = 0;
  const server = http.createServer((req, res) => {
    n += 1;
    if (n === 1) return;                        // never answers: client times out
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const ok = verifyWebhookSignature({ secret: SECRET, timestamp: req.headers["x-callwright-timestamp"], signature: req.headers["x-callwright-signature"], rawBody: body });
      res.writeHead(ok ? 204 : 401).end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://localhost:${server.address().port}/hook`;
  try {
    const live = parseWebhookConfig({ CALLWRIGHT_WEBHOOK_URL: url, CALLWRIGHT_WEBHOOK_SECRET: SECRET });
    const [res] = await createWebhookSender(live, { timeoutMs: 200, sleep: noSleep }).emit("call.inbound.completed", { call_id: "CA1" });
    assert.equal(res.ok, true);                 // verified by the real receiver
    assert.equal(res.status, 204);
    assert.equal(res.attempts, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("sms.received hides the body unless SMS reading is enabled", () => {
  const s = { messageSid: "SM1", receivedAt: "2026-11-30T00:00:00Z", from: "+15550001111", body: "code 123456", numMedia: 0, relatedCallId: null };
  assert.equal(smsEvent(s, { includeBody: true }).body, "code 123456");
  const hidden = smsEvent(s, { includeBody: false });
  assert.equal(hidden.body, undefined);
  assert.match(hidden.body_hidden, /CALLWRIGHT_ENABLE_SMS_READ/);
  assert.equal(hidden.from, "+15550001111");
});

test("call events: inbound carries the message and transcript; outbound uses the outcome shape", () => {
  const inbound = { callSid: "CAin", direction: "inbound", callerId: "+15550003333", startedAt: "a", endedAt: "b", finalStatus: "completed", relatedCallId: "CAout", inbound_message: { message: { summary: "Rate is $189" } }, transcript: [{ role: "user", text: "hi" }] };
  const [name, data] = callEvent(inbound, { outcome: () => assert.fail("not for inbound") });
  assert.equal(name, "call.inbound.completed");
  assert.equal(data.from, "+15550003333");
  assert.equal(data.callback_for_call_id, "CAout");
  assert.equal(data.message.summary, "Rate is $189");
  assert.equal(data.transcript.length, 1);
  const [oname, odata] = callEvent({ callSid: "CAout", direction: "outbound" }, { outcome: (r) => ({ call_id: r.callSid, shaped: true }) });
  assert.equal(oname, "call.outbound.completed");
  assert.deepEqual(odata, { call_id: "CAout", shaped: true });
  assert.equal(callEvent({}, { outcome: () => ({}) }), null);
});

test("test calls (dialed to the owner's phone) are never callback matches", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  writeFileSync(path.join(dir, "2026-11-30T11-00-00-000Z_CAtest.json"), JSON.stringify({
    callSid: "CAtest", direction: "outbound", to: "+15550007777", testCall: true, startedAt: "2026-11-30T11:00:00Z",
  }));
  assert.equal(findRecentOutboundTo("+15550007777", { days: 14, now }), null);
  writeFileSync(path.join(dir, "2026-11-30T11-30-00-000Z_CAreal.json"), JSON.stringify({
    callSid: "CAreal", direction: "outbound", to: "+15550007777", testCall: false, startedAt: "2026-11-30T11:30:00Z",
  }));
  assert.equal(findRecentOutboundTo("+15550007777", { days: 14, now })?.callSid, "CAreal");
});
