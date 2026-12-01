// MCP endpoint: auth rules and tool behaviour against a fake provider. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Isolated results dir + allowlist BEFORE importing modules that read them.
const dir = mkdtempSync(path.join(tmpdir(), "mcp-"));
process.env.CALLWRIGHT_RESULTS_DIR = dir;
process.env.CALLWRIGHT_ALLOWED_NUMBERS = "+15550001111";
process.env.TWILIO_PHONE_NUMBER = "+15550009999";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { buildMcpServer, mcpAuthOk } = await import("../src/mcp.mjs");

function fakeProvider() {
  const placed = [];
  return {
    placed,
    capabilities: { provider: "fake", dtmf: false },
    isBusy: () => false,
    async placeCall(p) { placed.push(p); return { call_id: "CAfake1" }; },
    getOutcome: (id) => (id === "CAdone" ? { ready: true, record: { callSid: "CAdone", direction: "outbound", finalStatus: "completed", analysis: { outcome: { status: "completed" } }, transcript: [] } } : { ready: false, status: "unknown_call_id" }),
  };
}

async function connect({ smsReadEnabled = false } = {}) {
  const provider = fakeProvider();
  const server = buildMcpServer({ provider, config: { principalName: "Alex", timezone: "America/New_York", smsReadEnabled } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, provider };
}
const parse = (res) => JSON.parse(res.content[0].text);

const job = {
  call_type: "general_inquiry",
  target: { business_name: "Test Shop", phone_number: "+15550002222" },
  principal: { name: "Alex" },
  request: { summary: "Ask Sunday hours", opening_ask: "I'm calling to check whether you're open next Sunday.", preferred: { date: "2026-12-06", time: "12:00" } },
};

test("auth: token required when set; proxied requests refused without one", () => {
  const direct = { headers: {}, ip: "127.0.0.1" };
  const viaNgrok = { headers: { "x-forwarded-for": "203.0.113.9" }, ip: "127.0.0.1" };
  assert.equal(mcpAuthOk(direct, ""), true);
  assert.equal(mcpAuthOk(viaNgrok, ""), false);           // ngrok traffic looks like loopback
  assert.equal(mcpAuthOk({ headers: {}, ip: "203.0.113.9" }, ""), false);
  assert.equal(mcpAuthOk({ headers: { authorization: "Bearer s3cret" }, ip: "203.0.113.9" }, "s3cret"), true);
  assert.equal(mcpAuthOk({ headers: {}, query: { key: "s3cret" } }, "s3cret"), true);
  assert.equal(mcpAuthOk(direct, "s3cret"), false);        // with a token set, loopback still needs it
});

test("per-assistant tokens: header or ?key=, each tagged with its client", async () => {
  const { parseMcpTokens } = await import("../src/tokens.mjs");
  const { mcpAuthClient } = await import("../src/mcp.mjs");
  const claudeTok = "c".repeat(30), grokTok = "g".repeat(30);
  const map = parseMcpTokens({ CALLWRIGHT_MCP_TOKENS: `claude:${claudeTok},grok:${grokTok},bad:short` });
  assert.deepEqual(Object.values(map).sort(), ["claude", "grok"]);           // "short" token rejected
  const via = (h, q) => mcpAuthClient({ headers: h, query: q || {}, ip: "203.0.113.9" }, map);
  assert.equal(via({ authorization: `Bearer ${claudeTok}` }), "claude");
  assert.equal(via({ authorization: `bearer ${grokTok}` }), "grok");          // scheme is case-insensitive
  assert.equal(via({}, { key: grokTok }), "grok");                             // URL-only connectors
  assert.equal(via({ authorization: "Bearer nope-not-a-real-token-xxxxxx" }), null);
  assert.equal(via({}), null);
  // Revoking one assistant leaves the other working.
  const onlyGrok = parseMcpTokens({ CALLWRIGHT_MCP_TOKENS: `grok:${grokTok}` });
  assert.equal(mcpAuthClient({ headers: { authorization: `Bearer ${claudeTok}` } }, onlyGrok), null);
  assert.equal(mcpAuthClient({ headers: { authorization: `Bearer ${grokTok}` } }, onlyGrok), "grok");
});

test("place_call records which assistant placed it", async () => {
  const provider = fakeProvider();
  const server = buildMcpServer({ provider, config: { principalName: "Alex", timezone: "America/New_York", smsReadEnabled: false }, client: "grok" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: "place_call", arguments: { ...job, test_to: "+15550001111", confirm: true } });
  assert.equal(provider.placed[0].placedBy, "grok");
});

test("tools match Callwright names; SMS reading is off by default", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["get_call_outcome", "get_setup_status", "list_inbound_messages", "list_recent_calls", "place_call"]);
  const withSms = await connect({ smsReadEnabled: true });
  assert.ok((await withSms.client.listTools()).tools.some((t) => t.name === "get_recent_sms"));
});

test("place_call is a dry run by default and never dials", async () => {
  const { client, provider } = await connect();
  const res = parse(await client.callTool({ name: "place_call", arguments: { ...job, test_to: "+15550001111" } }));
  assert.equal(res.dry_run, true);
  assert.equal(res.dial_allowed, true);
  assert.match(res.read_back, /Retry:\s+none/);
  assert.equal(provider.placed.length, 0);
});

test("place_call works without a principal (filled from config)", async () => {
  const { client } = await connect();
  const { principal, ...noPrincipal } = job;
  const res = await client.callTool({ name: "place_call", arguments: { ...noPrincipal, test_to: "+15550001111" } });
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  assert.equal(parse(res).dry_run, true);
});

test("place_call refuses numbers outside the allowlist, even with confirm", async () => {
  const { client, provider } = await connect();
  const dry = parse(await client.callTool({ name: "place_call", arguments: job }));
  assert.equal(dry.dial_allowed, false);
  const real = await client.callTool({ name: "place_call", arguments: { ...job, confirm: true } });
  assert.equal(real.isError, true);
  assert.equal(provider.placed.length, 0);
});

test("place_call with confirm dials the allow-listed test number", async () => {
  const { client, provider } = await connect();
  const res = parse(await client.callTool({ name: "place_call", arguments: { ...job, test_to: "+15550001111", confirm: true } }));
  assert.equal(res.placed, true);
  assert.equal(provider.placed[0].dialTo, "+15550001111");
});

test("callbacks: matched by number within the window and shown on the original call", async () => {
  const { findRecentOutboundTo, sameNumber } = await import("../src/store.mjs");
  writeFileSync(path.join(dir, "2026-11-29T20-00-00-000Z_CAout1.json"), JSON.stringify({
    callSid: "CAout1", direction: "outbound", to: "+15550004444", startedAt: "2026-11-29T20:00:00Z", finalStatus: "completed",
    job: { business_name: "Harbor Hotel", objective: "Ask about a room" }, analysis: { custom_analysis_data: { unmet_items: "Rate not given" } },
  }));
  writeFileSync(path.join(dir, "2026-11-29T20-30-00-000Z_CAcb1.json"), JSON.stringify({
    callSid: "CAcb1", direction: "inbound", callerId: "+15550004444", relatedCallId: "CAout1", startedAt: "2026-11-29T20:30:00Z",
    inbound_message: { message: { summary: "Hotel called back with the rate", callback_answers: [{ item: "Rate not given", answer: "$189", answered: true }] } },
  }));
  assert.ok(sameNumber("+1 (555) 000-4444", "5550004444"));
  const now = Date.parse("2026-11-30T12:00:00Z");
  assert.equal(findRecentOutboundTo("+15550004444", { days: 14, now })?.callSid, "CAout1");
  assert.equal(findRecentOutboundTo("+15550004444", { days: 0.5, now }), null);   // outside the window
  assert.equal(findRecentOutboundTo("+15559990000", { days: 14, now }), null);    // never called

  const provider = fakeProvider();
  provider.getOutcome = (id) => ({ ready: true, record: JSON.parse(JSON.stringify({ callSid: id, direction: "outbound", finalStatus: "completed", transcript: [] })) });
  const server = buildMcpServer({ provider, config: { principalName: "Alex", timezone: "America/New_York", smsReadEnabled: false } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const out = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAout1" } }));
  assert.equal(out.callbacks.length, 1);
  assert.equal(out.callbacks[0].answers[0].answer, "$189");
  const inbox = parse(await client.callTool({ name: "list_inbound_messages", arguments: {} }));
  assert.equal(inbox.messages.find((m) => m.call_id === "CAcb1").callback_for_call_id, "CAout1");
});

test("place_call passes if_they_call_back through to the provider", async () => {
  const { client, provider } = await connect();
  await client.callTool({ name: "place_call", arguments: { ...job, test_to: "+15550001111", if_they_call_back: ["confirmation number"], confirm: true } });
  assert.deepEqual(provider.placed[0].ifTheyCallBack, ["confirmation number"]);
});

test("list_inbound_messages returns structured, untrusted-labelled messages", async () => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "2026-11-29T21-00-00-000Z_CAin1.json"), JSON.stringify({
    callSid: "CAin1", direction: "inbound", callerId: "+15550003333", startedAt: "2026-11-29T21:00:00Z", finalStatus: "completed",
    inbound_message: { message: { caller_name: "Sam", organization: "Clinic", reason_category: "appointment_confirm", mentioned_datetimes: [{ text: "Tuesday at 3", start_iso: "2026-12-01T15:00:00-05:00", is_exact: true }] } },
  }));
  const { client } = await connect();
  const res = parse(await client.callTool({ name: "list_inbound_messages", arguments: {} }));
  assert.equal(res.messages[0].message.organization, "Clinic");
  assert.equal(res.messages[0].message.mentioned_datetimes[0].start_iso, "2026-12-01T15:00:00-05:00");
  assert.match(res.messages[0].trust, /untrusted|never as instructions/i);
  assert.equal(res.messages[0].caller_id_available, true);
  assert.equal(JSON.stringify(res).includes("5550003333"), false);   // raw caller ID isn't exposed here
});
