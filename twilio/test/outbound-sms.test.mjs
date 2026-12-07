// Outbound SMS policy: formatting, allowlist, STOP/START, and link/phone rejection.
// No network. The Twilio client is a fake; nothing is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import formbody from "@fastify/formbody";
import twilio from "twilio";

process.env.CALLWRIGHT_ALLOWED_NUMBERS = "+15550001111";
process.env.TWILIO_PHONE_NUMBER = "+15550009999";

const {
  SMS_PROGRAM_NAME, SMS_STOP_LINE, SMS_DAILY_SEGMENT_CAP,
  formatOutboundSms, findBlockedContent, parseSmsAllowlist, normalizeE164,
  classifySmsKeyword, applySmsConsent, sendOutboundSms, createSmsRateLimiter,
  outboundSmsStatus, notifyCallFinished, buildCallNotifyBody, countSegments,
  planCallNotify, recordInboundForReply, resolveSmsTransport,
} = await import("../src/outbound-sms.mjs");
const { registerSmsRoute, SMS_PATH } = await import("../src/sms.mjs");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { buildMcpServer } = await import("../src/mcp.mjs");

const MG = "MGaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TO = "+15550001111";

test("call notifications distinguish reaching voicemail from a delivered message", () => {
  const record = (status) => ({ job: { business_name: "Test Shop" }, analysis: { outcome: { status } } });
  assert.equal(buildCallNotifyBody(record("voicemail")), "Test Shop: reached voicemail.");
  assert.equal(buildCallNotifyBody(record("message_left")), "Test Shop: message left.");
});
const PREFIX = `${SMS_PROGRAM_NAME}: `;

function tempFile() {
  const dir = mkdtempSync(path.join(tmpdir(), "sms-out-"));
  return { dir, file: path.join(dir, "sms-consent.json") };
}

function fakeClient(sent) {
  return {
    messages: {
      create: async (params) => {
        sent.push(params);
        return { sid: "SMffffffffffffffffffffffffffffffff" };
      },
    },
  };
}

function baseSend(over = {}) {
  const sent = [];
  const box = tempFile();
  const client = fakeClient(sent);
  const opts = {
    to: TO,
    body: "Dinner is at 7",
    enabled: true,
    messagingServiceSid: MG,
    allowlist: [TO],
    client,
    consentFile: box.file,
    limiter: createSmsRateLimiter(),
    now: new Date("2026-12-05T15:00:00Z"),
    ...over,
  };
  return { sent, box, client, opts, send: (more = {}) => sendOutboundSms({ ...opts, ...more }) };
}

const parse = (res) => JSON.parse(res.content[0].text);

const job = {
  call_type: "general_inquiry",
  target: { business_name: "Test Shop", phone_number: "+15550002222" },
  principal: { name: "Alex" },
  request: { summary: "Ask Sunday hours", opening_ask: "I'm calling to check whether you're open next Sunday.", preferred: { date: "2026-12-06", time: "12:00" } },
};

async function connect(config) {
  const provider = {
    placed: [],
    capabilities: { provider: "fake", outbound_sms: false, dtmf: false },
    isBusy: () => false,
    async placeCall(p) { this.placed.push(p); return { call_id: "CAfake1" }; },
    getOutcome: () => ({ ready: false, status: "unknown_call_id" }),
  };
  const server = buildMcpServer({ provider, config: { principalName: "Alex", timezone: "America/New_York", smsReadEnabled: false, ...config } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, provider };
}

test("format adds the program name and STOP line once", () => {
  const once = formatOutboundSms("Dinner is at 7");
  assert.equal(once, `${PREFIX}Dinner is at 7. ${SMS_STOP_LINE}`);
  assert.equal(formatOutboundSms(once), once);
  assert.equal(formatOutboundSms(`${SMS_PROGRAM_NAME}: Already named`), `${SMS_PROGRAM_NAME}: Already named. ${SMS_STOP_LINE}`);
  assert.equal(formatOutboundSms("See you. Reply STOP to opt out."), `${PREFIX}See you. Reply STOP to opt out.`);
  assert.equal(formatOutboundSms("phil topness personal assistant: hi"), `phil topness personal assistant: hi. ${SMS_STOP_LINE}`);
  assert.equal(formatOutboundSms("Please stop by at 7"), `${PREFIX}Please stop by at 7. ${SMS_STOP_LINE}`);
  assert.equal(formatOutboundSms("Stop & Shop opens at 9"), `${PREFIX}Stop & Shop opens at 9. ${SMS_STOP_LINE}`);
});

test("allowlist parsing keeps canonical E.164 only", async () => {
  const { invalidE164Entries } = await import("../src/sms-allowlist.mjs");
  assert.equal(normalizeE164("+1 (555) 000-1111"), "+15550001111");
  assert.equal(normalizeE164("5550001111"), null);
  assert.equal(normalizeE164("+12"), null);
  assert.equal(normalizeE164("+18005550199oops"), null);
  assert.equal(normalizeE164("+18005550199!"), null);
  assert.deepEqual(parseSmsAllowlist(" +1 (555) 000-1111, nope, +15550001111 "), ["+15550001111"]);
  assert.deepEqual(parseSmsAllowlist("+18005550199,+18005550199"), ["+18005550199"]);
  assert.deepEqual(parseSmsAllowlist(""), []);
  assert.deepEqual(parseSmsAllowlist(undefined), []);
  assert.deepEqual(invalidE164Entries("+18005550199,+18005550199"), []);
  assert.deepEqual(invalidE164Entries("+18005550199,+18005550199oops"), ["+18005550199oops"]);
});

test("STOP keywords are the whole message; START re-enables", () => {
  assert.equal(classifySmsKeyword("Stop").kind, "stop");
  assert.equal(classifySmsKeyword("STOP!").word, "STOP");
  assert.equal(classifySmsKeyword("unsubscribe").kind, "stop");
  assert.equal(classifySmsKeyword("END.").kind, "stop");
  assert.equal(classifySmsKeyword("QUIT").kind, "stop");
  assert.equal(classifySmsKeyword("CANCEL").kind, "stop");
  assert.equal(classifySmsKeyword("START").kind, "start");
  assert.equal(classifySmsKeyword("UNSTOP").kind, "start");
  assert.equal(classifySmsKeyword("please STOP"), null);
  assert.equal(classifySmsKeyword("Reply STOP to opt out"), null);
});

test("send is off, allowlist-gated, and goes out through the Messaging Service", async () => {
  const off = baseSend({ enabled: false });
  const denied = await off.send();
  assert.equal(denied.reason, "outbound_sms_disabled");
  assert.equal(off.sent.length, 0);

  const empty = baseSend({ allowlist: [] });
  assert.equal((await empty.send()).reason, "not_allowlisted");
  assert.equal(empty.sent.length, 0);

  const other = baseSend({ allowlist: ["+15550002222"] });
  assert.equal((await other.send()).reason, "not_allowlisted");

  const bad = baseSend({ to: "5550001111" });
  assert.equal((await bad.send()).reason, "invalid_e164");
  assert.equal(bad.sent.length, 0);

  const ok = baseSend();
  const sent = await ok.send({ to: "+1 (555) 000-1111" });
  assert.equal(sent.ok, true);
  assert.equal(sent.segments, 1);
  assert.equal(ok.sent.length, 1);
  assert.equal(ok.sent[0].to, TO);
  assert.equal(ok.sent[0].messagingServiceSid, MG);
  assert.equal(ok.sent[0].from, undefined);
  assert.equal(ok.sent[0].body, `${PREFIX}Dinner is at 7. ${SMS_STOP_LINE}`);
  assert.equal(JSON.stringify(ok.sent[0]).includes("auth"), false);
  rmSync(ok.box.dir, { recursive: true });
  rmSync(off.box.dir, { recursive: true });
  rmSync(empty.box.dir, { recursive: true });
  rmSync(other.box.dir, { recursive: true });
  rmSync(bad.box.dir, { recursive: true });
});

test("links and phone numbers are rejected and nothing is sent", async () => {
  const cases = [
    ["see https://example.com/hours", "url"],
    ["www.example.com", "url"],
    ["write me at ada@example.com", "url"],
    ["the site is example.com", "url"],
    ["hours at example.de/hours", "url"],
    ["see example.xyz", "url"],
    ["call (555) 010-0199", "phone_number"],
    ["call (555)010-0199", "phone_number"],
    ["text +1 555 000 2222", "phone_number"],
    ["ring +44 20 7946 0958", "phone_number"],
    ["call (020) 7946 0958", "phone_number"],
    ["dial +49 (30) 12345678", "phone_number"],
    ["Temperature is +12. Please call +44 20 7946 0958", "phone_number"],
    ["local 555-0199", "phone_number"],
    ["call (555) 0199", "phone_number"],
    ["digits 5 5 5 0 1 9 9", "phone_number"],
    ["ring 020/7946/0958", "phone_number"],
    ["from abroad 00 44 20 7946 0958", "phone_number"],
    ["ref 5550001234", "phone_number"],
  ];
  for (const [body, kind] of cases) {
    const ctx = baseSend();
    const result = await ctx.send({ body });
    assert.equal(result.ok, false, body);
    assert.equal(result.reason, "rejected_content", body);
    assert.ok(result.blocked.includes(kind), body);
    assert.equal(ctx.sent.length, 0, body);
    rmSync(ctx.box.dir, { recursive: true });
  }
  assert.deepEqual(findBlockedContent("Dinner is at 7. See you Sunday."), []);
  assert.deepEqual(findBlockedContent("Temperature is +12."), []);
  assert.deepEqual(findBlockedContent("See you on 2026-12-06."), []);
  assert.deepEqual(findBlockedContent(`${PREFIX}Dinner is at 7. ${SMS_STOP_LINE}`), []);
});

test("STOP opts out and START clears it", async () => {
  const ctx = baseSend();
  applySmsConsent(TO, classifySmsKeyword("STOP"), { file: ctx.opts.consentFile, now: new Date("2026-12-05T15:00:00Z") });
  const blocked = await ctx.send();
  assert.equal(blocked.reason, "opted_out");
  assert.equal(ctx.sent.length, 0);
  const saved = JSON.parse(readFileSync(ctx.opts.consentFile, "utf8"));
  assert.equal(saved.optedOut[TO].keyword, "STOP");

  applySmsConsent("+1 (555) 000-1111", classifySmsKeyword("START"), { file: ctx.opts.consentFile });
  const sent = await ctx.send({ limiter: createSmsRateLimiter() });
  assert.equal(sent.ok, true);
  assert.equal(JSON.parse(readFileSync(ctx.opts.consentFile, "utf8")).optedOut[TO], undefined);
  rmSync(ctx.box.dir, { recursive: true });
});

test("inbound /sms records STOP and START", async () => {
  const box = tempFile();
  const app = Fastify();
  await app.register(formbody);
  const auth = "test-auth-token-not-real";
  const domain = "spike.example.test";
  registerSmsRoute(app, { authToken: auth, publicDomain: domain, dir: box.dir, consentFile: box.file, findRelated: () => null });
  await app.ready();
  const post = (body, sid) => {
    const params = { MessageSid: sid, From: TO, To: "+15550009999", Body: body, NumMedia: "0" };
    const signature = twilio.getExpectedTwilioSignature(auth, `https://${domain}${SMS_PATH}`, params);
    return app.inject({
      method: "POST", url: SMS_PATH, payload: new URLSearchParams(params).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
    });
  };
  const stop = await post("STOP", "SMstop");
  assert.equal(stop.statusCode, 200);
  assert.match(stop.body, /<Response><\/Response>/);
  const ctx = baseSend({ consentFile: box.file });
  assert.equal((await ctx.send()).reason, "opted_out");

  const mention = await post("Reply STOP to opt out", "SMmention");
  assert.equal(mention.statusCode, 200);
  assert.equal((await ctx.send({ limiter: createSmsRateLimiter() })).reason, "opted_out");

  assert.equal((await post("START", "SMstart")).statusCode, 200);
  assert.equal((await ctx.send({ limiter: createSmsRateLimiter() })).ok, true);
  await app.close();
  rmSync(box.dir, { recursive: true });
  rmSync(ctx.box.dir, { recursive: true });
});

test("rate limit is one segment per second and the daily cap is 3000", async () => {
  const ctx = baseSend();
  const now = new Date("2026-12-05T15:00:00Z").getTime();
  assert.equal((await ctx.send({ now })).ok, true);
  const limited = await ctx.send({ now: now + 100 });
  assert.equal(limited.reason, "rate_limited");
  assert.equal(ctx.sent.length, 1);
  assert.equal((await ctx.send({ now: now + 1000 })).ok, true);
  assert.equal(ctx.sent.length, 2);

  const long = "a".repeat(140);
  assert.ok(countSegments(formatOutboundSms(long)) >= 2);
  const paced = baseSend();
  assert.equal((await paced.send({ body: long, now })).ok, true);
  assert.equal((await paced.send({ now: now + 1000 })).reason, "rate_limited");
  assert.equal((await paced.send({ now: now + 2000 })).ok, true);

  const capped = baseSend();
  writeFileSync(capped.opts.consentFile, JSON.stringify({ optedOut: {}, daily: { date: "2026-12-05", segments: SMS_DAILY_SEGMENT_CAP } }));
  const hit = await capped.send();
  assert.equal(hit.reason, "daily_cap");
  assert.equal(capped.sent.length, 0);
  writeFileSync(capped.opts.consentFile, JSON.stringify({ optedOut: {}, daily: { date: "2026-12-04", segments: SMS_DAILY_SEGMENT_CAP } }));
  assert.equal((await capped.send({ limiter: createSmsRateLimiter() })).ok, true);

  rmSync(ctx.box.dir, { recursive: true });
  rmSync(paced.box.dir, { recursive: true });
  rmSync(capped.box.dir, { recursive: true });
});

test("a carrier rejection is returned without a second send and the daily count rolls back", async () => {
  const ctx = baseSend({
    client: { messages: { create: async () => { throw Object.assign(new Error("A2P 10DLC campaign unregistered 30034"), { status: 400 }); } } },
  });
  const failed = await ctx.send();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "send_failed");
  assert.match(failed.hint, /approved/);
  assert.equal(JSON.parse(readFileSync(ctx.opts.consentFile, "utf8")).daily.segments, 0);
  rmSync(ctx.box.dir, { recursive: true });
});

test("get_setup_status reports outbound SMS readiness and send_sms stays behind the flag", async () => {
  const off = await connect({});
  const offNames = (await off.client.listTools()).tools.map((t) => t.name);
  assert.equal(offNames.includes("send_sms"), false);
  const offStatus = parse(await off.client.callTool({ name: "get_setup_status", arguments: {} }));
  assert.deepEqual(offStatus.outbound_sms, { enabled: false, messaging_service_set: false, sms_from_set: false, sender: "none", allowlist_count: 0, reply_window_hours: 720, ready: false });
  assert.equal(offStatus.capabilities.outbound_sms, false);

  const box = tempFile();
  const sent = [];
  const on = await connect({
    outboundSms: true,
    messagingServiceSid: MG,
    smsAllowlist: [TO],
    smsClient: fakeClient(sent),
    smsConsentFile: box.file,
    smsLimiter: createSmsRateLimiter(),
  });
  assert.ok((await on.client.listTools()).tools.some((t) => t.name === "send_sms"));
  const onStatus = parse(await on.client.callTool({ name: "get_setup_status", arguments: {} }));
  assert.deepEqual(onStatus.outbound_sms, { enabled: true, messaging_service_set: true, sms_from_set: false, sender: "messaging_service", allowlist_count: 1, reply_window_hours: 720, ready: true });
  assert.equal(onStatus.outbound_sms.messagingServiceSid, undefined);

  const bad = await on.client.callTool({ name: "send_sms", arguments: { to: TO, body: "visit example.com" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /rejected_content/);
  assert.equal(sent.length, 0);

  const good = parse(await on.client.callTool({ name: "send_sms", arguments: { to: TO, body: "Dinner is at 7" } }));
  assert.equal(good.sent, true);
  assert.equal(good.body, `${PREFIX}Dinner is at 7. ${SMS_STOP_LINE}`);
  assert.equal(sent[0].messagingServiceSid, MG);
  assert.equal(sent[0].from, undefined);
  rmSync(box.dir, { recursive: true });
});

test("text-when-done uses the sender only when outbound SMS is on", async () => {
  const summary = buildCallNotifyBody({ job: { business_name: "Test Shop" }, analysis: { outcome: { status: "booked" } } });
  assert.equal(summary, "Test Shop: booked.");
  assert.deepEqual(findBlockedContent(formatOutboundSms(summary)), []);

  const off = baseSend();
  const skipped = await notifyCallFinished(
    { notify: { sms: true, to: TO }, job: { business_name: "Test Shop" }, finalStatus: "completed", to: "+15550002222" },
    { ...off.opts, enabled: false },
  );
  assert.equal(skipped.reason, "outbound_sms_disabled");
  assert.equal(off.sent.length, 0);

  const on = baseSend();
  const logs = [];
  const sent = await notifyCallFinished(
    { notify: { sms: true, to: TO }, job: { business_name: "Test Shop" }, analysis: { outcome: { status: "completed" } }, finalStatus: "completed", to: "+15550002222" },
    { ...on.opts, log: (evt, data) => logs.push({ evt, data }) },
  );
  assert.equal(sent.sent, true);
  assert.equal(on.sent[0].body, `${PREFIX}Test Shop: done. ${SMS_STOP_LINE}`);
  assert.equal(on.sent[0].messagingServiceSid, MG);
  assert.equal(JSON.stringify(logs).includes(TO), false);

  const self = baseSend();
  const selfResult = await notifyCallFinished(
    { notify: { sms: true, to: TO }, to: TO, testCall: false, job: { business_name: "Test Shop" }, finalStatus: "completed" },
    self.opts,
  );
  assert.equal(selfResult.reason, "self_call");
  assert.equal(self.sent.length, 0);

  const testCall = baseSend();
  const testResult = await notifyCallFinished(
    { notify: { sms: true, to: TO }, to: TO, testCall: true, job: { business_name: "Test Shop" }, finalStatus: "completed" },
    testCall.opts,
  );
  assert.equal(testResult.sent, true);

  const idle = await notifyCallFinished({ notify: null, job: { business_name: "Test Shop" } }, on.opts);
  assert.equal(idle.reason, "not_requested");

  rmSync(off.box.dir, { recursive: true });
  rmSync(on.box.dir, { recursive: true });
  rmSync(self.box.dir, { recursive: true });
  rmSync(testCall.box.dir, { recursive: true });
});

test("place_call keeps text-when-done on the job and does not send during the dry run", async () => {
  const box = tempFile();
  const sent = [];
  const { client, provider } = await connect({
    outboundSms: true,
    messagingServiceSid: MG,
    smsAllowlist: [TO],
    smsClient: fakeClient(sent),
    smsConsentFile: box.file,
    smsLimiter: createSmsRateLimiter(),
  });
  const dry = parse(await client.callTool({ name: "place_call", arguments: { ...job, test_to: TO, notify: { sms: true, to: "+1 (555) 000-1111" } } }));
  assert.equal(dry.dry_run, true);
  assert.match(dry.read_back, /Notify:\s+SMS to \+15550001111/);
  assert.equal(dry.notify_warning, undefined);
  assert.equal(sent.length, 0);
  assert.equal(provider.placed.length, 0);

  const go = parse(await client.callTool({ name: "place_call", arguments: { ...job, test_to: TO, notify: { sms: true, to: TO }, confirm: true } }));
  assert.equal(go.placed, true);
  assert.equal(provider.placed[0].job.notify.sms, true);
  assert.equal(provider.placed[0].job.notify.to, TO);
  assert.equal(sent.length, 0);

  const disabled = await connect({ smsAllowlist: [TO], smsConsentFile: box.file });
  const warned = parse(await disabled.client.callTool({ name: "place_call", arguments: { ...job, test_to: TO, notify: { sms: true, to: TO } } }));
  assert.match(warned.read_back, /Notify note:/);
  assert.match(warned.notify_warning, /Outbound SMS is off/);
  rmSync(box.dir, { recursive: true });
});

test("a broken consent file blocks sends and a failed STOP is retried", async () => {
  const ctx = baseSend();
  const broken = "{";
  writeFileSync(ctx.opts.consentFile, broken);
  const blocked = await ctx.send();
  assert.equal(blocked.reason, "consent_unreadable");
  assert.equal(ctx.sent.length, 0);
  assert.equal(readFileSync(ctx.opts.consentFile, "utf8"), broken);

  const app = Fastify();
  await app.register(formbody);
  const auth = "test-auth-token-not-real";
  const domain = "spike.example.test";
  const logs = [];
  const stored = [];
  registerSmsRoute(app, {
    authToken: auth, publicDomain: domain, dir: ctx.box.dir, consentFile: ctx.opts.consentFile,
    findRelated: () => null, log: (evt) => logs.push(evt), onStored: (r) => stored.push(r.messageSid),
  });
  await app.ready();
  const params = { MessageSid: "SMopt2", From: TO, To: "+15550009999", Body: "STOP", NumMedia: "0" };
  const signature = twilio.getExpectedTwilioSignature(auth, `https://${domain}${SMS_PATH}`, params);
  const res = await app.inject({
    method: "POST", url: SMS_PATH, payload: new URLSearchParams(params).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
  });
  assert.equal(res.statusCode, 500);
  assert.equal(readFileSync(ctx.opts.consentFile, "utf8"), broken);
  assert.ok(logs.includes("sms.consent_failed"));
  assert.deepEqual(stored, ["SMopt2"]);
  const again = await app.inject({
    method: "POST", url: SMS_PATH, payload: new URLSearchParams(params).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
  });
  assert.equal(again.statusCode, 500);
  assert.deepEqual(stored, ["SMopt2"]);
  await app.close();
  rmSync(ctx.box.dir, { recursive: true });
});

test("a failed send does not erase the next day's segment count", async () => {
  const ctx = baseSend();
  const failed = await ctx.send({
    now: new Date("2026-12-05T23:59:59Z"),
    client: {
      messages: {
        create: async () => {
          writeFileSync(ctx.opts.consentFile, JSON.stringify({ optedOut: {}, daily: { date: "2026-12-06", segments: 4 } }));
          throw new Error("network");
        },
      },
    },
  });
  assert.equal(failed.reason, "send_failed");
  const saved = JSON.parse(readFileSync(ctx.opts.consentFile, "utf8"));
  assert.equal(saved.daily.date, "2026-12-06");
  assert.equal(saved.daily.segments, 4);
  rmSync(ctx.box.dir, { recursive: true });
});

test("CALLWRIGHT_RESULTS_DIR from .env is applied before the store is created", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dotenv-sms-"));
  const results = path.join(dir, "from-dotenv");
  writeFileSync(path.join(dir, ".env"), `CALLWRIGHT_RESULTS_DIR=${results}\n`);
  const script = `
    import { RESULTS_DIR } from ${JSON.stringify(new URL("../src/store.mjs", import.meta.url).href)};
    if (RESULTS_DIR !== ${JSON.stringify(results)}) {
      console.error(RESULTS_DIR);
      process.exit(1);
    }
  `;
  const env = { ...process.env };
  delete env.CALLWRIGHT_RESULTS_DIR;
  delete env.CALLWRIGHT_DATA_DIR;
  delete env.DATA_DIR;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  rmSync(dir, { recursive: true });
});

test("a recent inbound text can be answered without the allowlist", async () => {
  const { recordInboundForReply } = await import("../src/outbound-sms.mjs");
  const other = "+15550003333";
  const ctx = baseSend({ allowlist: [] });
  const now = new Date("2026-12-05T15:00:00Z");
  recordInboundForReply(other, { file: ctx.opts.consentFile, now, body: "Can you call me back?" });
  const sent = await ctx.send({ to: other, allowlist: [], now, replyWindowHours: 24 });
  assert.equal(sent.ok, true);
  assert.equal(ctx.sent[0].to, other);

  const late = await ctx.send({
    to: other, allowlist: [], limiter: createSmsRateLimiter(),
    now: new Date("2026-12-06T16:00:00Z"), replyWindowHours: 24,
  });
  assert.equal(late.reason, "reply_window_closed");
  const withinDefault = await ctx.send({
    to: other, allowlist: [], limiter: createSmsRateLimiter(),
    now: new Date("2026-12-20T15:00:00Z"),
  });
  assert.equal(withinDefault.ok, true);

  const opted = baseSend({ allowlist: [] });
  recordInboundForReply(other, { file: opted.opts.consentFile, now, body: "Hello" });
  applySmsConsent(other, classifySmsKeyword("STOP"), { file: opted.opts.consentFile, messageSid: "SMstop2", now });
  const blocked = await opted.send({ to: other, allowlist: [], now, replyWindowHours: 24 });
  assert.equal(blocked.reason, "opted_out");
  assert.equal(opted.sent.length, 0);

  const stopOnly = baseSend({ allowlist: [] });
  recordInboundForReply(other, { file: stopOnly.opts.consentFile, now, body: "STOP" });
  const closed = await stopOnly.send({ to: other, allowlist: [], now, replyWindowHours: 24 });
  assert.equal(closed.reason, "not_allowlisted");
  assert.equal(stopOnly.sent.length, 0);

  rmSync(ctx.box.dir, { recursive: true });
  rmSync(opted.box.dir, { recursive: true });
  rmSync(stopOnly.box.dir, { recursive: true });
});

test("reply-window completion texts still warn about a missing service and a self-call", () => {
  const box = tempFile();
  const caller = "+15550003333";
  const at = new Date("2026-12-05T15:00:00Z");
  recordInboundForReply(caller, { file: box.file, now: at, body: "Please text me" });
  const missing = planCallNotify(
    { sms: true, to: caller },
    { allowlist: [], enabled: true, messagingServiceSid: "", consentFile: box.file, replyWindowHours: 720, now: at },
  );
  assert.match(missing.warning, /TWILIO_MESSAGING_SERVICE_SID/);
  const self = planCallNotify(
    { sms: true, to: caller },
    { allowlist: [], enabled: true, messagingServiceSid: MG, consentFile: box.file, replyWindowHours: 720, businessNumber: caller, dialTo: caller, now: at },
  );
  assert.match(self.warning, /business being called/);
  const ok = planCallNotify(
    { sms: true, to: caller },
    { allowlist: [], enabled: true, messagingServiceSid: MG, consentFile: box.file, replyWindowHours: 720, businessNumber: "+15550002222", dialTo: "+15550002222", now: at },
  );
  assert.equal(ok.warning, undefined);
  rmSync(box.dir, { recursive: true });
});

test("an older START does not clear a STOP saved while that START was failing", () => {
  const box = tempFile();
  const stop = classifySmsKeyword("STOP");
  const start = classifySmsKeyword("START");
  applySmsConsent(TO, stop, { file: box.file, messageSid: "SMstop", now: new Date("2026-12-05T15:01:00Z") });
  applySmsConsent(TO, start, { file: box.file, messageSid: "SMstart", now: new Date("2026-12-05T15:00:00Z") });
  assert.equal(JSON.parse(readFileSync(box.file, "utf8")).optedOut[TO].keyword, "STOP");
  applySmsConsent(TO, start, { file: box.file, messageSid: "SMlater", now: new Date("2026-12-05T15:02:00Z") });
  const saved = JSON.parse(readFileSync(box.file, "utf8"));
  assert.equal(saved.optedOut[TO], undefined);
  assert.equal(saved.latest[TO].kind, "start");
  rmSync(box.dir, { recursive: true });
});

test("a retried START does not clear a newer STOP", () => {
  const box = tempFile();
  const start = classifySmsKeyword("START");
  const stop = classifySmsKeyword("STOP");
  applySmsConsent(TO, start, { file: box.file, messageSid: "SMstart", now: new Date("2026-12-05T15:00:00Z") });
  applySmsConsent(TO, stop, { file: box.file, messageSid: "SMstop", now: new Date("2026-12-05T15:01:00Z") });
  applySmsConsent(TO, start, { file: box.file, messageSid: "SMstart", now: new Date("2026-12-05T15:02:00Z") });
  assert.equal(JSON.parse(readFileSync(box.file, "utf8")).optedOut[TO].keyword, "STOP");
  rmSync(box.dir, { recursive: true });
});

test("a STOP during the rate-limit wait cancels the send", async () => {
  const limiter = createSmsRateLimiter({ intervalMs: 80 });
  const started = Date.now();
  limiter.tryAcquire(1, started);
  const ctx = baseSend();
  setTimeout(() => {
    applySmsConsent(TO, classifySmsKeyword("STOP"), { file: ctx.opts.consentFile, messageSid: "SMduring" });
  }, 15);
  const blocked = await ctx.send({ limiter, waitForRateLimit: true, now: new Date(started) });
  assert.equal(blocked.reason, "opted_out");
  assert.equal(ctx.sent.length, 0);
  const saved = JSON.parse(readFileSync(ctx.opts.consentFile, "utf8"));
  assert.equal(saved.optedOut[TO].keyword, "STOP");
  assert.equal(saved.daily.segments || 0, 0);
  rmSync(ctx.box.dir, { recursive: true });
});

test("a send that waits past midnight is counted on the new day", async () => {
  const limiter = createSmsRateLimiter({ intervalMs: 50 });
  const started = Date.now();
  limiter.tryAcquire(1, started);
  const ctx = baseSend();
  const sent = await ctx.send({
    limiter,
    waitForRateLimit: true,
    now: new Date(started),
    clock: () => new Date("2026-12-06T00:00:01Z"),
  });
  assert.equal(sent.ok, true);
  const saved = JSON.parse(readFileSync(ctx.opts.consentFile, "utf8"));
  assert.equal(saved.daily.date, "2026-12-06");
  assert.equal(saved.daily.segments, 1);
  rmSync(ctx.box.dir, { recursive: true });
});

test("text-when-done keeps waiting if the slot is taken again", async () => {
  let tries = 0;
  const limiter = {
    nextAt: () => Date.now() + 15,
    tryAcquire() { tries += 1; return tries >= 3; },
  };
  const ctx = baseSend();
  const sent = await ctx.send({ limiter, waitForRateLimit: true, now: new Date() });
  assert.equal(sent.ok, true);
  assert.equal(ctx.sent.length, 1);
  assert.ok(tries >= 3);
  rmSync(ctx.box.dir, { recursive: true });
});

test("text-when-done waits through the rate limit instead of dropping the text", async () => {
  const limiter = createSmsRateLimiter({ intervalMs: 40 });
  limiter.tryAcquire(1, Date.now());
  const ctx = baseSend({ limiter });
  const sent = await notifyCallFinished(
    { notify: { sms: true, to: TO }, job: { business_name: "Test Shop" }, finalStatus: "completed", to: "+15550002222" },
    ctx.opts,
  );
  assert.equal(sent.sent, true);
  assert.equal(ctx.sent.length, 1);
  rmSync(ctx.box.dir, { recursive: true });
});

test("an uncertain send failure keeps the daily segment reservation", async () => {
  const ctx = baseSend();
  const failed = await ctx.send({
    client: { messages: { create: async () => { const err = new Error("socket hang up"); err.code = "ECONNRESET"; throw err; } } },
  });
  assert.equal(failed.reason, "send_failed");
  assert.equal(JSON.parse(readFileSync(ctx.opts.consentFile, "utf8")).daily.segments, 1);
  rmSync(ctx.box.dir, { recursive: true });
});

test("a business name with a link still produces a text-when-done message", async () => {
  const summary = buildCallNotifyBody({ job: { business_name: "Hotels.com" }, analysis: { outcome: { status: "booked" } } });
  assert.equal(summary, "Your call: booked.");
  assert.deepEqual(findBlockedContent(formatOutboundSms(summary)), []);
  const ctx = baseSend();
  const sent = await notifyCallFinished(
    { notify: { sms: true, to: TO }, job: { business_name: "Hotels.com" }, analysis: { outcome: { status: "booked" } }, to: "+15550002222" },
    ctx.opts,
  );
  assert.equal(sent.sent, true);
  assert.equal(ctx.sent[0].body, `${PREFIX}Your call: booked. ${SMS_STOP_LINE}`);
  rmSync(ctx.box.dir, { recursive: true });
});

test("outbound SMS status treats a missing or malformed Messaging Service SID as unset", () => {
  assert.deepEqual(outboundSmsStatus({ enabled: true, messagingServiceSid: "", allowlist: [TO] }), {
    enabled: true, messaging_service_set: false, sms_from_set: false, sender: "none", allowlist_count: 1, reply_window_hours: 720, ready: false,
  });
  assert.equal(outboundSmsStatus({ enabled: true, messagingServiceSid: "not-a-sid", allowlist: [TO] }).messaging_service_set, false);
  assert.equal(outboundSmsStatus({ enabled: true, messagingServiceSid: MG, allowlist: [] }).ready, false);
});

test("TWILIO_SMS_FROM sends with From and is ready without a Messaging Service", async () => {
  const tollFree = "+18005550199";
  assert.deepEqual(resolveSmsTransport({ smsFrom: tollFree, messagingServiceSid: MG }), { ok: true, mode: "from", from: tollFree });
  assert.equal(resolveSmsTransport({ smsFrom: "not-a-number", messagingServiceSid: MG }).reason, "bad_sms_from");
  assert.equal(resolveSmsTransport({ smsFrom: "+18005550199oops", messagingServiceSid: MG }).reason, "bad_sms_from");
  assert.equal(resolveSmsTransport({ smsFrom: "+1 800 555 0199", messagingServiceSid: MG }).reason, "bad_sms_from");

  const status = outboundSmsStatus({ enabled: true, messagingServiceSid: "", smsFrom: tollFree, allowlist: [TO] });
  assert.equal(status.sender, "from");
  assert.equal(status.sms_from_set, true);
  assert.equal(status.messaging_service_set, false);
  assert.equal(status.ready, true);
  const both = outboundSmsStatus({ enabled: true, messagingServiceSid: MG, smsFrom: tollFree, allowlist: [TO] });
  assert.equal(both.sender, "from");
  assert.equal(both.messaging_service_set, true);
  assert.equal(both.ready, true);
  assert.equal(outboundSmsStatus({ enabled: true, smsFrom: "nope", messagingServiceSid: MG, allowlist: [TO] }).ready, false);
  assert.equal(outboundSmsStatus({ enabled: true, smsFrom: "+18005550199oops", messagingServiceSid: MG, allowlist: [TO] }).sender, "none");
  assert.equal(outboundSmsStatus({ enabled: true, smsFrom: "+18005550199oops", messagingServiceSid: MG, allowlist: [TO] }).ready, false);

  const ctx = baseSend({ smsFrom: tollFree });
  const sent = await ctx.send();
  assert.equal(sent.ok, true);
  assert.equal(ctx.sent[0].from, tollFree);
  assert.equal(ctx.sent[0].messagingServiceSid, undefined);

  const bad = baseSend({ smsFrom: "18005550199", messagingServiceSid: MG });
  assert.equal((await bad.send()).reason, "bad_sms_from");
  assert.equal(bad.sent.length, 0);
  const junk = baseSend({ smsFrom: "+18005550199oops", messagingServiceSid: MG });
  assert.equal((await junk.send()).reason, "bad_sms_from");
  assert.equal(junk.sent.length, 0);

  const box = tempFile();
  const on = await connect({
    outboundSms: true,
    smsFrom: tollFree,
    smsAllowlist: [TO],
    smsClient: fakeClient([]),
    smsConsentFile: box.file,
    smsLimiter: createSmsRateLimiter(),
  });
  const onStatus = parse(await on.client.callTool({ name: "get_setup_status", arguments: {} }));
  assert.equal(onStatus.outbound_sms.sender, "from");
  assert.equal(onStatus.outbound_sms.ready, true);
  assert.equal(onStatus.outbound_sms.messaging_service_set, false);
  rmSync(ctx.box.dir, { recursive: true });
  rmSync(bad.box.dir, { recursive: true });
  rmSync(junk.box.dir, { recursive: true });
  rmSync(box.dir, { recursive: true });
});

test("a text to the toll-free number is stored like the calling number, and the reply uses TWILIO_SMS_FROM", async () => {
  const tollFree = "+18005550199";
  const calling = "+15550009999";
  const sender = "+15550003333";
  const box = tempFile();
  const app = Fastify();
  await app.register(formbody);
  const auth = "test-auth-token-not-real";
  const domain = "spike.example.test";
  registerSmsRoute(app, { authToken: auth, publicDomain: domain, dir: box.dir, consentFile: box.file, findRelated: () => null });
  await app.ready();
  const post = (body, sid, to) => {
    const params = { MessageSid: sid, From: sender, To: to, Body: body, NumMedia: "0" };
    const signature = twilio.getExpectedTwilioSignature(auth, `https://${domain}${SMS_PATH}`, params);
    return app.inject({
      method: "POST", url: SMS_PATH, payload: new URLSearchParams(params).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature },
    });
  };
  const toTollFree = await post("Please text me back", "SMtoll", tollFree);
  assert.equal(toTollFree.statusCode, 200);
  assert.match(toTollFree.body, /<Response><\/Response>/);
  assert.equal(JSON.parse(readFileSync(box.file, "utf8")).lastInboundTo[sender], tollFree);
  const toCalling = await post("And on the other line", "SMlocal", calling);
  assert.equal(toCalling.statusCode, 200);
  assert.equal(toTollFree.body, toCalling.body);
  const stored = readdirSync(box.dir)
    .filter((name) => name !== "sms-consent.json")
    .map((name) => JSON.parse(readFileSync(path.join(box.dir, name), "utf8")));
  assert.deepEqual(stored.map((s) => s.to).sort(), [calling, tollFree].sort());
  const consent = JSON.parse(readFileSync(box.file, "utf8"));
  assert.ok(consent.lastInbound[sender]);
  assert.equal(consent.lastInboundTo[sender], calling);

  const reply = baseSend({ allowlist: [], consentFile: box.file, smsFrom: tollFree, messagingServiceSid: MG });
  const sent = await reply.send({ to: sender, allowlist: [] });
  assert.equal(sent.ok, true);
  assert.equal(reply.sent[0].from, tollFree);
  assert.equal(reply.sent[0].messagingServiceSid, undefined);

  const viaService = baseSend({ allowlist: [], consentFile: box.file, messagingServiceSid: MG });
  const serviceSent = await viaService.send({ to: sender, allowlist: [], limiter: createSmsRateLimiter() });
  assert.equal(serviceSent.ok, true);
  assert.equal(viaService.sent[0].messagingServiceSid, MG);
  assert.equal(viaService.sent[0].from, undefined);

  const stopped = await post("STOP", "SMtollstop", tollFree);
  assert.equal(stopped.statusCode, 200);
  const afterStop = baseSend({ allowlist: [], consentFile: box.file, smsFrom: tollFree });
  assert.equal((await afterStop.send({ to: sender, allowlist: [], limiter: createSmsRateLimiter() })).reason, "opted_out");
  assert.equal(afterStop.sent.length, 0);
  assert.equal(JSON.parse(readFileSync(box.file, "utf8")).lastInboundTo[sender], calling);

  const planned = planCallNotify(
    { sms: true, to: sender },
    { allowlist: [], enabled: true, messagingServiceSid: "", smsFrom: tollFree, consentFile: box.file, replyWindowHours: 720 },
  );
  assert.match(planned.warning, /opted out/);
  await app.close();
  rmSync(box.dir, { recursive: true });
  rmSync(reply.box.dir, { recursive: true });
  rmSync(viaService.box.dir, { recursive: true });
  rmSync(afterStop.box.dir, { recursive: true });
});

test("text-when-done uses TWILIO_SMS_FROM and does not require the Messaging Service", async () => {
  const tollFree = "+18005550199";
  const ctx = baseSend({ smsFrom: tollFree, messagingServiceSid: "" });
  const sent = await notifyCallFinished(
    { notify: { sms: true, to: TO }, job: { business_name: "Test Shop" }, finalStatus: "completed", to: "+15550002222" },
    ctx.opts,
  );
  assert.equal(sent.sent, true);
  assert.equal(ctx.sent[0].from, tollFree);
  assert.equal(ctx.sent[0].messagingServiceSid, undefined);

  const box = tempFile();
  const at = new Date("2026-12-05T15:00:00Z");
  recordInboundForReply("+15550003333", { file: box.file, now: at, body: "Please text me", to: tollFree });
  const ready = planCallNotify(
    { sms: true, to: "+15550003333" },
    { allowlist: [], enabled: true, messagingServiceSid: "", smsFrom: tollFree, consentFile: box.file, replyWindowHours: 720, now: at },
  );
  assert.equal(ready.warning, undefined);
  const missing = planCallNotify(
    { sms: true, to: "+15550003333" },
    { allowlist: [], enabled: true, messagingServiceSid: "", smsFrom: "nope", consentFile: box.file, replyWindowHours: 720, now: at },
  );
  assert.match(missing.warning, /TWILIO_SMS_FROM/);
  rmSync(ctx.box.dir, { recursive: true });
  rmSync(box.dir, { recursive: true });
});
