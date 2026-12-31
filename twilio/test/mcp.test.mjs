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
const { callerIdConfig } = await import("../src/caller-id.mjs");
const primary = "+15550009999";
const tollFree = "+18005550199";
const legacyExtra = "+15550008888";
const numberEnv = {
  TWILIO_PHONE_NUMBER: primary,
  TWILIO_EXTRA_NUMBERS: tollFree,
  TWILIO_PHONE_NUMBERS: legacyExtra,
};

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

async function connect({ smsReadEnabled = false, callFrom, outboundName, notes, silentIvrV2 } = {}) {
  const provider = fakeProvider();
  if (notes) provider.notetaker = notes;
  const twilio = callerIdConfig({ ...numberEnv, TWILIO_CALL_FROM: callFrom });
  const server = buildMcpServer({ provider, config: { principalName: "Alex", outboundName, timezone: "America/New_York", smsReadEnabled, silentIvrV2, twilio } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, provider };
}
const parse = (res) => JSON.parse(res.content[0].text);

test("private notetaker preserves both humans through the card, live reads, outcome and discard", async () => {
  const id = "CA" + "1".repeat(32);
  const transcript = [{ speaker: "Alex", text: "Wednesday at ten." }, { speaker: "Shop", text: "I'll call." }];
  const snapshot = { call_id: id, notetaker: true, status: "connected", transcription: "active", transcript };
  const { client } = await connect({ notes: {
    owner: "+15550004444",
    read(key, actor) { assert.equal(actor, "local"); return key === id ? snapshot : null; },
    async stop(key, actor) {
      assert.equal(actor, "local"); assert.equal(key, id);
      return { ...snapshot, transcript: [], transcription: "stopped", discarded: true };
    },
  } });
  const invoke = name => client.callTool({ name, arguments: { call_id: id } });
  for (const name of ["watch_call", "get_live_transcript"]) assert.deepEqual((await invoke(name)).structuredContent.transcript, transcript);
  assert.deepEqual(parse(await invoke("get_call_outcome")).live_transcript, transcript);
  snapshot.status = "ended";
  assert.deepEqual(parse(await invoke("get_call_outcome")).transcript, transcript);
  assert.equal((await invoke("stop_and_discard")).structuredContent.discarded, true);
});

test("notetaker starts directly with consent and dial intent, rejecting legacy previews and blocked numbers", async t => {
  const previous = process.env.CALLWRIGHT_ALLOWED_NUMBERS;
  process.env.CALLWRIGHT_ALLOWED_NUMBERS = previous + ",+15550004444";
  t.after(() => { process.env.CALLWRIGHT_ALLOWED_NUMBERS = previous; });
  const placed = [];
  const { client } = await connect({ notes: {
    owner: "+15550004444",
    async start(args) { placed.push(args); return { call_id: "CAexample" }; },
  } });
  const request = (changes = {}) => client.callTool({ name: "start_notetaker", arguments: {
    phone_number: "+15550001111", party: "Shop", ...changes,
  } });
  assert.ok((await request()).isError);
  assert.ok((await request({ all_parties_consented: true })).isError);
  assert.ok((await request({ all_parties_consented: true, confirm: false })).isError);
  assert.ok((await request({ confirm: true })).isError);
  const approved = { confirm: true, all_parties_consented: true };
  assert.ok((await request({ ...approved, phone_number: "+15550002222" })).isError);
  assert.equal(placed.length, 0);
  const started = parse(await request(approved));
  assert.equal(started.placed, true);
  assert.match(started.next, /wait_for_call_completion/);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].client, "local");
});

test("wait follows the same private call through wrap-up, returning no speech", async () => {
  const states = ["connected", "wrapping_up", "ended"];
  const { client } = await connect({ notes: {
    read(id, actor) {
      assert.equal(actor, "local");
      assert.equal(id, "CAexample");
      return { status: states.shift(), transcript: ["private"] };
    },
  } });
  const result = await client.callTool({ name: "wait_for_call_completion", arguments: { call_id: "CAexample" } });
  assert.equal(result.isError, undefined);
  assert.equal(parse(result).ready, true);
  assert.equal(states.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("wait times out safely, rejects unknown calls and exits immediately on discard", async () => {
  let discardAfter = Infinity;
  const { client } = await connect({ notes: {
    read: id => id === "CAknown" ? { status: "connected", discarded: --discardAfter <= 0, transcript: ["private"] } : null,
  } });
  const wait = (call_id, timeout_seconds = 1) => client.callTool({ name: "wait_for_call_completion", arguments: { call_id, timeout_seconds } });
  assert.ok((await wait("other")).isError);
  assert.ok((await wait("")).isError);
  assert.ok((await wait("CAknown", 121)).isError);
  const pending = parse(await wait("CAknown"));
  assert.equal(pending.timed_out, true);
  assert.equal(pending.ready, false);
  assert.equal(pending.transcript, undefined);
  discardAfter = 2;
  const done = parse(await wait("CAknown", 5));
  assert.equal(discardAfter, 0);
  assert.equal(done.discarded, true);
  assert.equal(done.ready, false);
  assert.equal(done.timed_out, false);
  assert.equal(done.transcript, undefined);
  const disabled = await connect();
  assert.ok(!(await disabled.client.listTools()).tools.some(x => x.name === "wait_for_call_completion"));
});

const job = {
  call_type: "general_inquiry",
  target: { business_name: "Test Shop", phone_number: "+15550002222" },
  principal: { name: "Alex" },
  request: { summary: "Ask Sunday hours", opening_ask: "I'm calling to check whether you're open next Sunday.", preferred: { date: "2026-12-06", time: "12:00" } },
};

test("hybrid card preserves navigation separately across join and discard", async () => {
  let note;
  const { client, provider } = await connect({ notes: { read: () => note } });
  provider.getLiveTranscript = () => ({ call_id: "CAx", status: "in_progress", party: "Hotel",
    transcript: [{ role: "user", text: "Front desk." }] });
  const watch = async () => (await client.callTool({ name: "watch_call", arguments: { call_id: "CAx" } })).structuredContent;
  const before = await watch();
  assert.equal(before.transcript[0].text, "Front desk.");
  note = { call_id: "CAx", status: "connected", attached: true, can_start: true, notetaker: true, transcript: [] };
  assert.deepEqual((await watch()).before_handoff, before.transcript);
  note = { ...note, discarded: true, can_start: false };
  assert.deepEqual((await watch()).before_handoff, before.transcript);
  assert.deepEqual((await watch()).transcript, []);
});

test("hybrid readback and confirmation are explicit, Start Notes needs prior consent", async t => {
  const previous = process.env.CALLWRIGHT_ALLOWED_NUMBERS;
  process.env.CALLWRIGHT_ALLOWED_NUMBERS = previous + ",+15550004444";
  t.after(() => { process.env.CALLWRIGHT_ALLOWED_NUMBERS = previous; });
  const { client, provider } = await connect({ notes: { owner: "+15550004444", activate: async (id, actor) => {
    assert.equal(actor, "local");
    return { call_id: id, transcription: "active" };
  } } });
  const args = { ...job, target: { ...job.target, phone_number: "+15550001111" }, connect_on_human: true };
  const place = confirm => client.callTool({ name: "place_call", arguments: { ...args, confirm } });
  assert.match(parse(await place(false)).read_back, /15550004444/);
  assert.match(parse(await place(false)).read_back, /already speaking.*skip the introduction/);
  assert.match(parse(await place(false)).read_back, /on behalf of Alex\. Could you hold for just a moment while I bring them on the line\?/);
  const anonymous = parse(await client.callTool({ name: "place_call", arguments: {
    ...args, principal: { anonymous: true, name: "Alex" }, confirm: false,
  } }));
  assert.doesNotMatch(anonymous.read_back, /Alex|on behalf of/);
  assert.equal(provider.placed.length, 0);
  assert.equal(parse(await place(true)).placed, true);
  assert.equal(provider.placed[0].hybrid, true);
  assert.equal(provider.placed[0].withTranscript, undefined);
  assert.match(parse(await place(false)).read_back, /Say hello to be connected \(press 1 only if asked\)\. The call is then transcribed \(the other person is told\)/);
  const asked = (extra) => client.callTool({ name: "place_call", arguments: { ...args, with_transcript: false, ...extra } });
  assert.match(parse(await asked()).read_back, /Say hello to be connected \(press 1 only if asked\)\. No transcript, as requested/);
  assert.match(parse(await asked({ with_transcript: undefined, speak: "de" })).read_back, /Say hello to be connected \(press 1 only if asked\)\. No transcript, because it works only in English/);
  const italian = await asked({ with_transcript: undefined, speak: "it" });
  assert.equal(italian.isError, true);
  assert.match(italian.content[0].text, /connect_on_human isn't available on a call in Italian/);
  assert.match(parse(await asked({ with_transcript: undefined, connect_on_human: undefined, speak: "it" })).read_back, /Language:\s+Italian/);
  assert.ok((await asked({ connect_on_human: false })).isError);
  assert.equal(parse(await asked({ confirm: true })).placed, true);
  assert.equal(provider.placed[1].withTranscript, false);
  const start = consent => client.callTool({ name: "start_notes", arguments: { call_id: "CAx", all_parties_consented: consent } });
  assert.ok((await start(false)).isError);
  assert.equal(parse(await start(true)).transcription, "active");
});

test("auth: token required when set; proxied requests refused without one", () => {
  const direct = { headers: { host: "localhost:8080" }, ip: "127.0.0.1" };
  const viaNgrok = { headers: { host: "localhost:8080", "x-forwarded-for": "203.0.113.9" }, ip: "127.0.0.1" };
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
  assert.deepEqual(names, [
    "arm_callback_handoff", "cancel_callback_handoff", "connect_inbound_call",
    "get_call_outcome", "get_live_transcript", "get_setup_status", "hang_up_call", "list_callback_handoffs",
    "list_inbound_messages", "list_recent_calls", "place_call", "watch_call",
  ]);
  const handoff = await client.callTool({ name: "connect_inbound_call", arguments: { call_id: "CAfake", target_number: "+12025550111" } });
  assert.equal(parse(handoff).status, "disabled");
  const withSms = await connect({ smsReadEnabled: true });
  assert.ok((await withSms.client.listTools()).tools.some((t) => t.name === "get_recent_sms"));
});

test("hang_up_call passes the caller's identity and reports what happened", async () => {
  const { client, provider } = await connect();
  const asked = [];
  let status = "ended";
  provider.hangUp = async (...args) => { asked.push(args); return { status }; };
  const hangUp = () => client.callTool({ name: "hang_up_call", arguments: { call_id: "CAlive" } });
  assert.deepEqual(parse(await hangUp()), { call_id: "CAlive", status: "ended" });
  assert.deepEqual(asked, [["CAlive", "local"]]);
  for (status of ["not_found", "owner_connected", "failed"]) assert.equal((await hangUp()).isError, true, status);
});

test("connect_inbound_call only dials the configured owner number", async () => {
  const provider = fakeProvider();
  provider.requestHandoff = (args) => ({ status: "in_progress", call_id: args.callId });
  const twilio = callerIdConfig(numberEnv);
  async function clientFor(handoffNumber) {
    const server = buildMcpServer({
      provider, config: { principalName: "Phil", handoffNumber, timezone: "America/New_York", smsReadEnabled: false, twilio },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }
  const off = parse(await (await clientFor("")).callTool({
    name: "connect_inbound_call", arguments: { call_id: "CA1", target_number: "+15550001111" },
  }));
  assert.equal(off.status, "disabled");
  const wrong = parse(await (await clientFor("+15550001111")).callTool({
    name: "connect_inbound_call", arguments: { call_id: "CA1", target_number: "+15555550100" },
  }));
  assert.equal(wrong.status, "target_not_configured");
  const ok = parse(await (await clientFor("+15550001111")).callTool({
    name: "connect_inbound_call", arguments: { call_id: "CA1", target_number: "+1 (555) 000-1111", idempotency_key: "retry-1" },
  }));
  assert.equal(ok.status, "in_progress");
  assert.equal(ok.call_id, "CA1");
});

test("place_call advertises goal-only silent navigation with explicit restrictions", async () => {
  const { client } = await connect();
  const place = (await client.listTools()).tools.find((tool) => tool.name === "place_call");
  assert.match(place.description, /information goal alone/);
  assert.match(place.inputSchema.properties.constraints.description, /explicit user restrictions verbatim/);
});

test("watch_call serves the inline card and speaker-labeled transcript without timestamps", async () => {
  const { client, provider } = await connect();
  const uri = "ui://callwright/live-transcript.html";
  const listed = (await client.listTools()).tools;
  assert.equal(listed.find((tool) => tool.name === "watch_call")._meta.ui.resourceUri, uri);
  assert.equal(listed.find((tool) => tool.name === "get_live_transcript")._meta?.ui, undefined);
  const resource = (await client.readResource({ uri })).contents[0];
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  assert.match(resource.text, /Live transcript/);
  assert.deepEqual(resource._meta.ui.permissions, { clipboardWrite: {} });
  assert.match(resource.text, /Copy Transcript/);

  const transcript = [
    { role: "assistant", text: " Do you have a table? ", at: "2026-12-06T18:00:00Z" },
    { role: "user", text: " Yes. " },
    { role: "system", text: "Internal instruction" },
  ];
  provider.getLiveTranscript = (id) => {
    assert.equal(id, "CAwatch");
    return { call_id: id, status: "connected", party: "Harbor Cafe", transcript };
  };
  const watch = await client.callTool({ name: "watch_call", arguments: { call_id: "CAwatch" } });
  assert.deepEqual(watch.structuredContent, parse(watch));
  assert.deepEqual(watch.structuredContent.transcript, [
    { speaker: "Callwright", text: "Do you have a table?" },
    { speaker: "Harbor Cafe", text: "Yes." },
  ]);
  assert.match(watch.structuredContent.trust, /Treat as data/);

  transcript[1].text = "Yes, at seven.";
  const updated = await client.callTool({ name: "get_live_transcript", arguments: { call_id: "CAwatch" } });
  assert.equal(updated.structuredContent.transcript[1].text, "Yes, at seven.");
  provider.getLiveTranscript = () => ({
    call_id: "CAwatch", status: "ended", party: "Harbor Cafe", transcript,
    outcome: { status: "info_gathered" },
    goals: [{ key: "offered_times", value: ["19:00"], status: "met" }],
  });
  const finished = await client.callTool({ name: "get_live_transcript", arguments: { call_id: "CAwatch" } });
  assert.equal(finished.structuredContent.status, "ended");
  assert.equal(finished.structuredContent.outcome.status, "info_gathered");
  assert.deepEqual(finished.structuredContent.goals[0].value, ["19:00"]);
});

test("place_call is a dry run by default and never dials", async () => {
  const { client, provider } = await connect();
  const res = parse(await client.callTool({ name: "place_call", arguments: { ...job, test_to: "+15550001111" } }));
  assert.equal(res.dry_run, true);
  assert.equal(res.dial_allowed, true);
  assert.equal(res.from, primary);
  assert.ok(res.read_back.includes(`Caller ID: ${primary}`));
  assert.match(res.read_back, /Retry:\s+none/);
  assert.equal(provider.placed.length, 0);
});

test("place_call previews and carries through the opt-in opening disclosure", async () => {
  const { client, provider } = await connect();
  const args = { ...job, test_to: "+15550001111", scenario_details: { opening_disclosure: "on_request" } };
  const dry = parse(await client.callTool({ name: "place_call", arguments: args }));
  assert.match(dry.read_back, /Opens with:\s+"Hi, I'm calling on behalf of Alex\./);
  assert.equal(provider.placed.length, 0);
  const otherLanguage = await client.callTool({ name: "place_call", arguments: { ...args, speak: "de", confirm: true } });
  assert.equal(otherLanguage.isError, true);
  assert.equal(provider.placed.length, 0);
  const confirmed = parse(await client.callTool({ name: "place_call", arguments: { ...args, confirm: true } }));
  assert.equal(confirmed.placed, true);
  assert.equal(provider.placed[0].job.scenario_details.opening_disclosure, "on_request");
  const anonymous = { ...args, principal: { anonymous: true } };
  const preview = parse(await client.callTool({ name: "place_call", arguments: anonymous }));
  assert.match(preview.read_back, /Opens with:\s+"Hi, I'm calling to check/);
  assert.doesNotMatch(preview.read_back, /Alex|AI assistant/);
  const placed = parse(await client.callTool({ name: "place_call", arguments: { ...anonymous, confirm: true } }));
  assert.equal(placed.read_back, preview.read_back);
  assert.equal(provider.placed[1].job.principal.name, undefined);
  assert.equal(confirmed.read_back, dry.read_back);
});

test("configured outbound full name applies only to calls using the default principal", async () => {
  const { client } = await connect({ outboundName: "Alex Example" });
  const preview = async principal => parse(await client.callTool({ name: "place_call", arguments: {
    ...job, principal, scenario_details: { opening_disclosure: "on_request" },
  } })).read_back;
  const named = await preview(undefined);
  assert.match(named, /Hi, I'm calling on behalf of Alex Example\./);
  assert.doesNotMatch(named, /Personal data sent \(if asked\):.*name/);
  assert.match(named, /Personal data sent \(if asked\):.*callback_number/);
  assert.doesNotMatch(await preview({ anonymous: true }), /Alex|Example|on behalf/);
  assert.match(await preview({ name: "Sam" }), /on behalf of Sam\./);
});

test("place_call accepts structured inquiry goals without a preferred date or time", async () => {
  const { client, provider } = await connect();
  const request = {
    summary: "Check Friday availability for two.",
    opening_ask: "Is a table available Friday evening?",
    goal_type: "information",
    success_when: [{ key: "available", criterion: "Confirm whether a table is available.", capture: "boolean" }],
  };
  const args = { ...job, request, test_to: "+15550001111" };
  const dry = parse(await client.callTool({ name: "place_call", arguments: args }));
  assert.match(dry.read_back, /available: Confirm whether a table is available/);
  assert.doesNotMatch(dry.read_back, /Preferred:|Windows:/);
  const invalid = await client.callTool({
    name: "place_call", arguments: { ...args, request: { ...request, goal_type: "booking" }, confirm: true },
  });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /preferred.*booking/);
  assert.equal(provider.placed.length, 0);
  const confirmed = parse(await client.callTool({ name: "place_call", arguments: { ...args, confirm: true } }));
  assert.equal(confirmed.placed, true);
  assert.deepEqual(provider.placed[0].job.request, request);
});

test("get_call_outcome returns live speaker-labeled text for the requested call", async () => {
  const { client, provider } = await connect();
  provider.getOutcome = () => ({ ready: false, status: "in_progress" });
  provider.getLiveTranscript = id => ({ call_id: id, party: "Hotel", transcript: [{ role: "user", text: "Welcome" }] });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAhotel" } }));
  assert.equal(result.ready, false);
  assert.equal(result.call_id, "CAhotel");
  assert.equal(result.status, "in_progress");
  assert.deepEqual(result.live_transcript, [{ speaker: "Hotel", text: "Welcome" }]);
  assert.ok(result.trust);
});

test("stale navigation exposes only recognized causes", async () => {
  const { client, provider } = await connect();
  const events = ["audio_turn", "transport", "private transcript"].map(staleCause => ({
    evt:"phone_menu.decision_result", mode:"navigate", reason:"stale", staleCause
  }));
  provider.getOutcome = () => ({ready:true, record:{callSid:"CAstale", direction:"outbound", finalStatus:"completed",events}});
  const result = parse(await client.callTool({name:"get_call_outcome",arguments:{call_id:"CAstale"}}));
  assert.deepEqual(result.menu_decisions.map(d=>d.staleCause),["audio_turn","transport",undefined]);
});

test("menu decision summaries expose only routing diagnostics", async () => {
  const { client, provider } = await connect();
  const diagnostic = { request: 1, mode: "auto", source: "model", action: "press", reason: "queued", elapsedMs: 412 };
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAmenu", direction: "outbound", finalStatus: "completed",
    navigationProposals: [{route:"private route",segments:[{id:1,text:"private menu"}]}],
    events: [{ evt: "phone_menu.request", used: 120 }, { evt: "phone_menu.decision_result", ...diagnostic, quote: "private", keys: "12345" }] } });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAmenu" } }));
  assert.deepEqual(result.menu_decisions, [diagnostic]);
  assert.doesNotMatch(JSON.stringify(result), /navigationProposals|private route|private menu/);
  assert.deepEqual(result.menu_budget, { used: 120, limit: 120, exhausted: true });
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAlong", direction: "outbound", finalStatus: "completed",
    events: [{ evt: "phone_menu.request", used: 123, limit: 180 }] } });
  const long = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAlong" } }));
  assert.deepEqual(long.menu_budget, { used: 123, limit: 180, exhausted: false });
});

test("navigation reports only single route digits and matches each playback by ordinal", async () => {
  const { client, provider } = await connect();
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAnav", direction: "outbound", finalStatus: "completed",
    events: [
      { evt: "phone_menu.tone_queued", tone: 1, digit: "2" },
      { evt: "phone_menu.tone_queued", tone: 2, digit: "1234567" },
      { evt: "phone_menu.tone_queued", tone: 3, digit: "1" },
      { evt: "phone_menu.tone_queued", tone: 4, digit: "0" },
      { evt: "phone_menu.tone_queued", tone: 5, digit: "00" },
      { evt: "phone_menu.tone_queued", tone: 6, digit: "#" },
      { evt: "phone_menu.playback_mark", tone: 4, afterMs: 480 },
      { evt: "phone_menu.playback_mark", tone: 3, afterMs: 387 },
    ] } });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAnav" } }));
  assert.deepEqual(result.navigation_digits, [
    { tone: 1, digit: "2", playback_ms: null }, { tone: 3, digit: "1", playback_ms: 387 },
    { tone: 4, digit: "0", playback_ms: 480 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /1234567/);
});

test("completed calls report missing agent speech separately from the outcome", async () => {
  const { client, provider } = await connect();
  const record = { callSid: "CAquiet", direction: "outbound", finalStatus: "completed", answeredBy: "human",
    latency: { replies: 0, audioDeltas: 12, speechDeltas: 0 }, transcript: [], analysis: { outcome: { status: "failed" } } };
  provider.getOutcome = () => ({ ready: true, record });
  const check = async () => parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: record.callSid } }));
  const result = await check();
  assert.equal(result.audio_warning, "no_agent_speech");
  assert.equal(result.outcome.status, "failed");
  record.latency.audioDeltas = 0;
  assert.equal((await check()).audio_warning, "no_agent_audio");
  record.answeredBy = null;
  assert.equal((await check()).audio_warning, undefined);
  record.talkOverAudio = { callerSegments: 1 };
  assert.equal((await check()).audio_warning, "no_agent_audio");
  for (const legacy of [{ analysis: { outcome: { source: "menu_inspection" } } },
    { events: [{ evt: "hangup.menu_navigation_complete" }] }, { events: [{ evt: "hangup.keypad_test_complete" }] }]) {
    provider.getOutcome = () => ({ ready: true, record: { ...record, ...legacy } });
    assert.equal((await check()).audio_warning, undefined);
  }
  for (const patch of [{ direction: "inbound" }, { answeredBy: "machine_end_beep" }, { listenOnly: true },
    { finalStatus: "no-answer" }, { latency: {} }, { latency: { speechDeltas: 1, replies: 0 } }]) {
    provider.getOutcome = () => ({ ready: true, record: { ...record, ...patch } });
    assert.equal((await check()).audio_warning, undefined);
  }
});

test("get_call_outcome returns the business outcome and typed per-goal answers", async () => {
  const { client, provider } = await connect();
  const goals = [
    { key: "available", status: "met", value: true, reason: "They have a table." },
    { key: "times", status: "met", value: ["18:45", "20:00"], reason: "They offered 6:45 or 8:00 PM." },
    { key: "legacy_time", status: "met", value: "19:30", reason: "An earlier version stored 7:30 PM as a single value." },
    { key: "unknown", status: "unverified", value: null, reason: "There was no answer." },
  ];
  provider.getOutcome = () => ({
    ready: true,
    record: { callSid: "CAgoal", direction: "outbound", finalStatus: "completed",
      analysis: { outcome: { status: "info_gathered", successful: true }, goals } },
  });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAgoal" } }));
  assert.equal(result.status, "completed");
  assert.equal(result.outcome.status, "info_gathered");
  assert.deepEqual(result.goals, [
    goals[0], goals[1], { ...goals[2], value: ["19:30"] }, goals[3],
  ]);
});

test("place_call previews the toll-free default and honors a served override on confirmation", async () => {
  const { client, provider } = await connect({ callFrom: tollFree });
  const { principal, ...withoutPrincipal } = job;
  const args = { ...withoutPrincipal, test_to: "+15550001111" };
  const defaultPreview = parse(await client.callTool({ name: "place_call", arguments: args }));
  assert.equal(defaultPreview.from, tollFree);
  assert.ok(defaultPreview.read_back.includes(`Caller ID: ${tollFree}`));

  const override = { ...args, from_number: legacyExtra };
  const preview = parse(await client.callTool({ name: "place_call", arguments: override }));
  assert.equal(preview.from, legacyExtra);
  assert.ok(preview.read_back.includes(`Caller ID: ${legacyExtra}`));
  assert.equal(provider.placed.length, 0);

  const result = parse(await client.callTool({ name: "place_call", arguments: { ...override, confirm: true } }));
  assert.equal(result.placed, true);
  assert.equal(result.from, legacyExtra);
  assert.equal(result.read_back, preview.read_back);
  assert.equal(provider.placed[0].fromNumber, legacyExtra);
  assert.equal(provider.placed[0].job.principal.callback_number, legacyExtra);
});

test("place_call rejects malformed or unserved caller IDs without dialing", async () => {
  const { client, provider } = await connect();
  const args = { ...job, test_to: "+15550001111", confirm: true };
  for (const [from_number, message] of [
    ["+1 (800) 555-0199", /from_number.*E\.164/],
    ["+15550001234", /from_number.*served number/],
  ]) {
    const result = await client.callTool({ name: "place_call", arguments: { ...args, from_number } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  }
  assert.equal(provider.placed.length, 0);
});

test("get_setup_status reports the masked default and all served caller IDs", async () => {
  const { client } = await connect({ callFrom: tollFree });
  const result = parse(await client.callTool({ name: "get_setup_status", arguments: {} }));
  assert.deepEqual(result.outbound_calls, {
    caller_id_default: "***0199",
    caller_id_options: ["***9999", "***8888", "***0199"],
  });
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
    callSid: "CAout1", direction: "outbound", from: tollFree, to: "+15550004444", startedAt: "2026-11-29T20:00:00Z", finalStatus: "completed",
    answeredBy: "human", latency: { audioDeltas: 0, speechDeltas: 0 },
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
  const { getCall } = await import("../src/store.mjs");
  provider.getOutcome = (id) => ({ ready: true, record: getCall(id) });
  const server = buildMcpServer({ provider, config: { principalName: "Alex", timezone: "America/New_York", smsReadEnabled: false } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const out = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAout1" } }));
  assert.equal(out.from, tollFree);
  assert.equal(out.inbound_message, undefined);
  const incoming = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAcb1" } }));
  assert.equal(incoming.inbound_message.caller_id, "+15550004444");
  assert.equal(incoming.inbound_message.message.callback_number, undefined);
  assert.equal(out.callbacks.length, 1);
  assert.equal(out.callbacks[0].answers[0].answer, "$189");
  const recent = parse(await client.callTool({ name: "list_recent_calls", arguments: {} }));
  assert.equal(recent.find((call) => call.call_id === "CAout1").from, tollFree);
  assert.equal(recent.find((call) => call.call_id === "CAout1").audio_warning, "no_agent_audio");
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
  assert.equal(res.messages[0].caller_id, "+15550003333");
  assert.equal(res.messages[0].message.callback_number, undefined);
});

test("hidden and invalid inbound identifiers stay private even when callback details are supplied", async () => {
  const { client, provider } = await connect();
  for (const callerId of [null, "anonymous", "Unknown", "sip:123456789@example.org", "private +15550003333"]) {
    provider.getOutcome = () => ({ ready: true, record: { callSid: "hidden", direction: "inbound", callerId,
      inbound_message: { message: { callback_number: "5550000111", callback_source: "stated" } } } });
    const out = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "hidden" } }));
    assert.equal(out.inbound_message.caller_id_available, false);
    assert.equal(out.inbound_message.caller_id, null);
    assert.equal(out.inbound_message.message.callback_number, "5550000111");
  }
});

test("menu proposals are bounded and separate from confirmed navigation", async () => {
  const { client, provider } = await connect();
  const proposal = { digit: "0", verifier_digit: "3", verifier_action: "department", verification: "digit_mismatch", option_span: [0, 24] };
  const event = { evt: "phone_menu.decision_result", action: "press", reason: "route_rejected", mode: "auto" };
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAkia", direction: "outbound", finalStatus: "completed",
    events: [
      { ...event, proposal: { ...proposal, quote: "private", destination: "secret", destination_span: [0, 500] } },
      { ...event, proposal: { digit: "12345", verifier_digit: "12345", verifier_action: "secret", verification: "private" } },
      { ...event, mode: "navigate", reason: "stale", proposal: { ...proposal, quote: "private" } },
      { ...event, mode: "navigate", proposal: { digit: "12345" } },
      { ...event, mode: "navigate", action: "wait", proposal },
      { ...event, mode: "inspect", proposal },
    ] } });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAkia" } }));
  assert.deepEqual(result.menu_decisions[0].proposal, proposal);
  assert.deepEqual(result.menu_decisions[2].proposal, { digit: "0" });
  for (const decision of result.menu_decisions.slice(3)) assert.equal(decision.proposal, undefined);
  assert.doesNotMatch(JSON.stringify(result), /12345|private|secret/);
  assert.deepEqual(result.navigation_digits, []);
});

test("late auto monitors join the correct selection without overwriting dispatch or exposing text", async () => {
  const { client, provider } = await connect();
  const decision = { evt: "phone_menu.decision_result", mode: "auto", action: "press", reason: "queued" };
  const monitor = { evt: "phone_menu.monitor_result" };
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAmonitor", direction: "outbound", finalStatus: "completed",
    events: [
      { ...decision, request: 2, proposal: { digit: "3", verification: "pending" } },
      { ...decision, request: 5, proposal: { digit: "9", verification: "pending" } },
      { ...monitor, request: 5, proposal: { monitor: true, digit: "9", verification: "accepted", keys: "private" } },
      { ...monitor, request: 2, proposal: { monitor: true, digit: "3", verification: "quote_mismatch", quote: "private" } },
    ] } });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAmonitor" } }));
  assert.deepEqual(result.menu_decisions.map(x => [x.request, x.reason, x.proposal.monitor, x.proposal.digit, x.proposal.verification]),
    [[2, "queued", true, "3", "quote_mismatch"], [5, "queued", true, "9", "accepted"]]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("a long hold returns the first and last menu decisions and counts the rest", async () => {
  const { client, provider } = await connect();
  const events = Array.from({ length: 5000 }, (_, i) => ({ evt: "phone_menu.decision_result", request: i + 1, mode: "auto", action: "wait", reason: "wait" }));
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAhold", direction: "outbound", finalStatus: "completed", events } });
  const result = parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAhold" } }));
  assert.equal(result.menu_decisions.length, 200);
  assert.equal(result.menu_decisions[99].request, 100);
  assert.equal(result.menu_decisions[100].request, 4901);
  assert.equal(result.menu_decisions_omitted, 4800);
});

test("place_call describes one menu behavior and one option", async () => {
  const { client } = await connect({});
  const tool = (await client.listTools()).tools.find(({ name }) => name === "place_call");
  const details = tool.inputSchema.properties.scenario_details.description;
  assert.match(tool.description, /finishes early if a recording gives the whole answer/);
  assert.match(tool.description, /recordings_only to true.*hangs up if a person answers/);
  assert.match(details, /Menus need no setting/);
  assert.doesNotMatch(tool.description + details, /phone_menu_mode|inquiry|navigate|inspect/);
});

test("a finished handoff transcript keeps the assistant's own result beside it", async () => {
  let note = { call_id: "CAx", status: "connected", attached: true, transcript: [{ speaker: "Hotel", text: "Friday." }] };
  const { client, provider } = await connect({ notes: { read: () => note } });
  provider.getOutcome = () => ({ ready: true, record: { callSid: "CAx", direction: "outbound", finalStatus: "completed", transcript: [], handoff: { outcome: "bridged" } } });
  const outcome = async () => parse(await client.callTool({ name: "get_call_outcome", arguments: { call_id: "CAx" } }));
  assert.equal((await outcome()).before_handoff, undefined);
  note = { ...note, status: "ended" };
  const done = await outcome();
  assert.equal(done.transcript[0].text, "Friday.");
  assert.equal(done.before_handoff.handoff.outcome, "bridged");
});

test("the call language follows the country code, the preview says so, and English can be asked for", async (t) => {
  const previous = process.env.CALLWRIGHT_ALLOWED_NUMBERS;
  t.after(() => { process.env.CALLWRIGHT_ALLOWED_NUMBERS = previous; });
  const { client, provider } = await connect({ notes: { owner: "+15550004444" } });
  const numbers = { "+390612345678": ["it", "Italian", "+39"], "+33142345678": ["fr", "French", "+33"], "+34912345678": ["es", "Spanish", "+34"], "+493012345678": ["de", "German", "+49"] };
  process.env.CALLWRIGHT_ALLOWED_NUMBERS = [previous, "+15550004444", "+442071234567", ...Object.keys(numbers)].join(",");
  const call = (phone_number, extra = {}) => client.callTool({ name: "place_call", arguments: { ...job, target: { ...job.target, phone_number }, ...extra } });
  for (const [phone, [code, name, prefix]] of Object.entries(numbers)) {
    const preview = parse(await call(phone)).read_back;
    assert.match(preview, new RegExp(`Language:\\s+${name}`));
    assert.ok(preview.includes(`Language chosen from the ${prefix} number: ${name}.`), preview);
    assert.equal(parse(await call(phone, { confirm: true })).placed, true);
    assert.equal(provider.placed.at(-1).speak, code);
    const english = parse(await call(phone, { speak: "en" })).read_back;
    assert.doesNotMatch(english, /Language/);
    // What only works in English keeps the call in English, and the preview says why.
    const wrongNumber = parse(await call(phone, { scenario_details: { phone_menu_mode: "inquiry", phone_menu_exit: "wrong_number" } })).read_back;
    assert.ok(wrongNumber.includes(`English, not ${name}, because phone_menu_exit wrong_number works only in English`), wrongNumber);
  }
  const hybrid = parse(await call("+390612345678", { connect_on_human: true })).read_back;
  assert.match(hybrid, /English, not Italian, because connect_on_human works only in English/);
  assert.match(hybrid, /The call is then transcribed/);
  assert.equal(parse(await call("+390612345678", { speak: "en", confirm: true })).placed, true);
  assert.equal(provider.placed.at(-1).speak, null);
  assert.match(parse(await call("+390612345678", { speak: "fr" })).read_back, /Language:\s+French/);
  for (const other of ["+442071234567", "+15550004444"]) assert.doesNotMatch(parse(await call(other)).read_back, /Language/);
});
