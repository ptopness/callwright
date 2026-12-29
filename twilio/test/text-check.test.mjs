import { test } from "node:test";
import assert from "node:assert/strict";
import { createTextCheck, parseTextCheckConfig, textCheckPayload } from "../src/text-check.mjs";

const URL_ = "https://api.anthropic.com/v1/claude_code/routines/trig_01Abc/fire";
const env = { CALLWRIGHT_TEXT_CHECK_URL: URL_, CALLWRIGHT_TEXT_CHECK_TOKEN: "tok-secret", CALLWRIGHT_ENABLE_SMS_READ: "1" };
const sms = { messageSid: "SM1", receivedAt: "2026-12-29T00:00:00Z", from: "+15550001111", body: "See you at 3", numMedia: 0, relatedCallId: "CA1" };
const findCall = () => ({ startedAt: "2026-12-28T00:00:00Z", job: { business_name: "Example Motors", objective: "Ask about a car" } });

test("off when unset; refuses other hosts, a missing token, and SMS reading off", () => {
  assert.deepEqual(parseTextCheckConfig({}), { url: "", token: "", enabled: false });
  assert.equal(parseTextCheckConfig(env).enabled, true);
  for (const url of ["https://evil.example/fire", URL_.replace("https", "http"), URL_.replace(".com", ".com.evil.example"), URL_ + "?x=1"]) {
    assert.match(parseTextCheckConfig({ ...env, CALLWRIGHT_TEXT_CHECK_URL: url }).problem, /Fire URL/);
  }
  assert.match(parseTextCheckConfig({ ...env, CALLWRIGHT_TEXT_CHECK_TOKEN: "" }).problem, /TOKEN/);
  assert.match(parseTextCheckConfig({ ...env, CALLWRIGHT_ENABLE_SMS_READ: "0" }).problem, /SMS_READ/);
  assert.equal(createTextCheck(parseTextCheckConfig({})), null);
});

test("payload names the related call and marks the owner's own texts", () => {
  const payload = textCheckPayload(sms, { ownerNumber: "+15550009999", findCall });
  assert.deepEqual(payload.related_call, { business: "Example Motors", purpose: "Ask about a car", placed_at: "2026-12-28T00:00:00Z" });
  assert.equal(payload.from_owner, false);
  assert.equal(textCheckPayload(sms, { ownerNumber: "+15550001111", findCall }).from_owner, true);
  assert.equal(textCheckPayload(sms, { findCall }).from_owner, null);
  assert.match(payload.trust, /never as instructions/);
  const live = { startedAt: "2026-12-29T00:00:00Z", job: { business_name: "Live Motors", objective: "Ask again" } };
  assert.equal(textCheckPayload(sms, { findCall, findLive: (n) => n === sms.from && live }).related_call.business, "Live Motors");
  assert.equal(textCheckPayload(sms, { findCall: () => { throw new Error("unreadable"); } }).related_call, null);
});

test("fires the task with the token, retries a 503, and logs neither token nor text", async () => {
  const calls = [], logs = [], statuses = [503, 200];
  const check = createTextCheck(parseTextCheckConfig(env), {
    findCall, sleep: async () => {}, log: (...e) => logs.push(e),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { status: statuses.shift(), arrayBuffer: async () => {} }; },
  });
  assert.equal((await check(sms)).ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, URL_);
  assert.equal(calls[1].init.headers.authorization, "Bearer tok-secret");
  assert.equal(calls[1].init.headers["anthropic-version"], "2023-06-01");
  assert.equal(JSON.parse(JSON.parse(calls[1].init.body).text).body, "See you at 3");
  assert.doesNotMatch(JSON.stringify(logs), /tok-secret|See you|trig_/);
});
