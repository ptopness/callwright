import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import twilio from "twilio";
import Fastify from "fastify";

process.env.CALLWRIGHT_RESULTS_DIR = mkdtempSync(path.join(tmpdir(), "notes-"));
const { createNotetaker } = await import("../src/notetaker.mjs");
const { dialHistory, findRecentOutboundTo } = await import("../src/store.mjs");
const owner = "+15550001111", to = "+15550002222", from = "+15550003333";
const config = { principalName: "Phil", handoffTarget: owner, twilio: {
  authToken: "test-token", publicDomain: "test.invalid", callerIdOptions: [from],
} };
let n = 0;
async function fixture(t, create, options = {}) {
  const parent = "CA" + String(++n).padStart(32, "0"), child = "CA" + "d".repeat(32);
  const tid = "GT" + "f".repeat(32);
  let app = Fastify();
  t.after(() => app.close());
  let dial, starts = 0, stops = 0, failStop = false, speechUrl;
  const transcriptions = Object.assign(sid => ({ update: async args => {
    assert.equal(sid, tid);
    assert.deepEqual(args, { status: "stopped" });
    stops++;
    if (failStop) throw Error("offline");
    return { status: "stopped" };
  } }), { async create(args) {
    assert.equal(args.track, "both_tracks");
    speechUrl = args.statusCallbackUrl;
    starts++;
    return create ? create(tid) : { sid: tid };
  } });
  const legChecks = [];
  const calls = Object.assign(id => {
    assert.equal(id, parent);
    return { transcriptions, async fetch() { legChecks.push(id); return { status: "in-progress" }; } };
  }, { async create(args) { dial = args; return { sid: parent }; } });
  const build = app => createNotetaker({ app, config: { ...config, notesClients: ["grok"] }, getClient: () => ({ calls }), busy: () => false, ...options });
  const notes = build(app);
  const start = () => notes.start({ to, from, party: "Cathy", client: "grok" });
  const { call_id: id } = await start();
  assert.equal(dial.to, owner);
  assert.equal(dial.machineDetection, "Enable");
  assert.equal(dial.timeLimit, 600);
  assert.equal(dial.record, false);
  const request = async (step, body = {}, valid = true) => {
    const url = new URL(step, step === "speech" && speechUrl ? speechUrl : dial.url).href;
    const payload = { CallSid: parent, ...body };
    const sig = twilio.getExpectedTwilioSignature("test-token", url, payload);
    return app.inject({ method: "POST", url: new URL(url).pathname, payload,
      headers: { "x-twilio-signature": valid ? sig : "bad" } });
  };
  const answer = () => request("owner", { AnsweredBy: "human" });
  const connect = () => request("leg", { CallSid: child, ParentCallSid: parent, CallStatus: "in-progress" });
  const speech = (i, track, text, final = true, start = i) => request("speech", {
    TranscriptionEvent: "transcription-content", TranscriptionSid: tid, SequenceId: String(i),
    Track: track + "_track", Final: String(final), TranscriptionData: JSON.stringify({ transcript: text }),
    TranscriptionProviderData: JSON.stringify({ ProviderData: { start } }),
  });
  const hangup = () => request("end", { CallStatus: "completed" });
  return { notes, start, id, request, answer, connect, speech, hangup, legChecks,
    restart() {
      const fresh = Fastify();
      t.after(() => fresh.close());
      app = fresh;
      return build(fresh);
    },
    read: () => notes.read(id, "grok"), watch: () => notes.read(id, "grok", { watching: true }), stop: () => notes.stop(id, "grok"),
    fail: flag => { failStop = flag; }, counts: () => [starts, stops] };
}

test("signed human owner answer dials once, reserves the slot and accounts for both legs", async t => {
  const f = await fixture(t);
  assert.ok(f.notes.busy());
  await assert.rejects(f.start);
  assert.equal((await f.request("owner", { AnsweredBy: "human" }, false)).statusCode, 403);
  assert.doesNotMatch((await f.request("owner", { AnsweredBy: "human", CallSid: "wrong" })).body, /<Dial/);
  assert.match((await f.answer()).body, /<Dial.*15550002222/);
  assert.doesNotMatch((await f.answer()).body, /<Dial/);
  await f.connect(); await f.connect();
  assert.deepEqual(f.counts(), [1, 0]);
  assert.ok(dialHistory().some(x => x.to === owner));
  assert.ok(dialHistory().some(x => x.to === to));
  assert.equal(findRecentOutboundTo(to), null);
  await f.hangup();
  assert.equal(f.notes.busy(), false);
});

test("attach uses the owner leg once without redial or pre-consent speech", async t => {
  const f = await fixture(t);
  await f.hangup();
  const root = "CA" + "a".repeat(32);
  const bridge = { callSid: root, ownerSid: f.id, party: "Reception", direction: "inbound" };
  f.notes.attach(bridge);
  assert.equal(f.notes.read(root, "other"), null);
  assert.equal(f.notes.read(root, "grok").can_start, true);
  assert.deepEqual(f.counts(), [0, 0]);
  await assert.rejects(f.notes.activate(root, "other"));
  await Promise.all([f.notes.activate(root, "grok"), f.notes.activate(root, "grok")]);
  assert.deepEqual(f.counts(), [1, 0]);
  assert.equal((await f.notes.stop(root, "grok")).discarded, true);
  await assert.rejects(f.notes.activate(root, "grok"));
  assert.deepEqual(f.counts(), [1, 1]);
  f.notes.detach(root);
  assert.equal(f.notes.busy(), false);
  assert.equal(f.notes.read(root, "grok").discarded, true);
  assert.equal(f.notes.read(root, "other"), null);
  f.notes.attach(bridge);
  assert.equal(f.notes.busy(), false);
});

test("hybrid uses owner track labels and private notes survive a separate ordinary outcome", async t => {
  const f = await fixture(t);
  await f.hangup();
  const root = "CA" + "c".repeat(32);
  const { saveCall, getCall } = await import("../src/store.mjs");
  f.notes.attach({ callSid: root, ownerSid: f.id, party: "Hotel", direction: "outbound", client: "assistant" });
  assert.equal(f.notes.read(root, "grok"), null);
  await assert.rejects(f.notes.activate(root, "grok"));
  await f.notes.activate(root, "assistant");
  await f.speech(1, "outbound", "Could you do Friday?");
  await f.speech(2, "inbound", "Yes.");
  saveCall({ callSid: root, transcript: ["navigation"], endedAt: new Date().toISOString() });
  f.notes.detach(root);
  assert.equal(f.notes.read(root, "assistant").status, "wrapping_up");
  assert.deepEqual([f.notes.busy(), f.notes.saving()], [false, true]);
  await f.speech(3, "inbound", "Actually, Monday.");
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  assert.deepEqual(f.notes.read(root, "assistant").transcript, [
    { speaker: "Hotel", text: "Could you do Friday?" },
    { speaker: "Phil", text: "Yes." },
    { speaker: "Phil", text: "Actually, Monday." },
  ]);
  assert.equal(f.notes.read(root, "grok"), null);
  await f.notes.stop(root, "assistant");
  assert.deepEqual(f.notes.read(root, "assistant").transcript, []);
  assert.deepEqual(getCall(root).transcript, ["navigation"]);
});

test("long inbound handoff recovery checks the owner and keeps Stop & Discard live", async t => {
  const f = await fixture(t);
  await f.hangup();
  const root = "CA" + "b".repeat(32);
  f.notes.attach({ callSid: root, ownerSid: f.id, direction: "inbound", party: "Guest" });
  await f.notes.activate(root, "grok");
  const { privateNote, saveCall } = await import("../src/store.mjs");
  const prior = privateNote(root, "grok");
  saveCall({ ...prior, startedAt: new Date(Date.now() - 720000).toISOString() });
  const fresh = f.restart();
  await new Promise(setImmediate);
  const state = fresh.read(root, "grok");
  await fresh.stop(root, "grok");
  fresh.detach(root);
  assert.equal(state.status, "connected");
  assert.equal(state.interrupted, true);
  assert.deepEqual(f.legChecks, [f.id]);
  assert.deepEqual(f.counts(), [1, 1]);
});

test("owner voicemail never dials the destination", async t => {
  const f = await fixture(t);
  assert.doesNotMatch((await f.request("owner", { AnsweredBy: "machine_start" })).body, /<Dial/);
  assert.doesNotMatch((await f.answer()).body, /<Dial/);
  await f.hangup();
  assert.deepEqual(f.counts(), [0, 0]);
});

test("separate-room interruption preserves phone sides, ignores stale partials, persists final only", async t => {
  const f = await fixture(t);
  await f.answer(); await f.connect();
  await f.speech(2, "inbound", "I'll call insurance", false);
  await f.speech(5, "outbound", "Wait, I'll handle insurance", true, 16);
  await f.speech(4, "inbound", "I'll call insurance tomorrow", true, 13);
  await f.speech(4, "inbound", "duplicate");
  await f.speech(3, "inbound", "stale", false);
  assert.deepEqual(f.read().transcript, [
    { speaker: "Phil", text: "I'll call insurance tomorrow" },
    { speaker: "Cathy", text: "Wait, I'll handle insurance" },
  ]);
  assert.equal(f.notes.read(f.id, "other"), null);
  await f.speech(6, "outbound", "unfinished", false);
  await f.hangup();
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  assert.equal(f.read().status, "ended");
  assert.equal(f.read().transcript.length, 2);
  assert.equal(f.notes.read(f.id, "other"), null);
  await f.stop();
  assert.deepEqual(f.read().transcript, []);
});

test("discard survives late callbacks and failed stop without ending the bridge", async t => {
  const f = await fixture(t);
  await f.answer(); await f.connect();
  await f.speech(1, "inbound", "purple bicycle");
  await assert.rejects(f.notes.stop(f.id, "other"));
  await assert.rejects(f.notes.stop("wrong", "grok"));
  assert.equal(f.read().transcript.length, 1);
  f.fail(true);
  assert.equal((await f.stop()).transcription, "stop_failed");
  await f.speech(2, "outbound", "green umbrella");
  assert.deepEqual(f.read().transcript, []);
  f.fail(false);
  assert.equal((await f.stop()).transcription, "stopped");
  await f.stop();
  assert.deepEqual(f.counts(), [1, 2]);
  assert.ok(f.notes.busy());
  await f.hangup();
  assert.equal(f.notes.busy(), false);
  assert.deepEqual(f.read().transcript, []);
});

test("stop during transcription startup stops the late session and never restarts", async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = await fixture(t, async sid => { entered.resolve(); await gate.promise; return { sid }; });
  await f.answer();
  const connected = f.connect();
  await entered.promise;
  assert.equal((await f.stop()).discarded, true);
  gate.resolve(); await connected; await f.connect();
  assert.deepEqual(f.counts(), [1, 1]);
  await f.hangup();
});

test("late start after a lost creation response still triggers stop", async t => {
  const f = await fixture(t, async () => { throw Error("timeout"); });
  await f.answer(); await f.connect();
  assert.equal((await f.stop()).transcription, "stop_failed");
  await f.request("speech", { TranscriptionEvent: "transcription-started", TranscriptionSid: "GT" + "f".repeat(32) });
  assert.deepEqual(f.counts(), [1, 1]);
  assert.equal(f.read().transcription, "stopped");
  await f.hangup();
});

test("a restarted provider can stop the real stream and history contains a single record", async t => {
  const f = await fixture(t);
  await f.answer(); await f.connect();
  const fresh = f.restart();
  assert.ok(fresh.busy());
  assert.equal((await fresh.stop(f.id, "grok")).transcription, "stopped");
  assert.deepEqual(f.counts(), [1, 1]);
  await f.hangup();
  const { listCalls } = await import("../src/store.mjs");
  assert.equal(listCalls({ client: "grok" }).filter(r => r.callSid === f.id).length, 1);
  assert.equal(listCalls({ client: "other" }).some(r => r.notetaker), false);
});

test("a restart while ringing permits the first human answer exactly once", async t => {
  const f = await fixture(t);
  f.restart();
  const first = await f.answer();
  f.restart();
  const second = await f.answer();
  await f.hangup();
  assert.match(first.body, /<Dial/);
  assert.doesNotMatch(second.body, /<Dial/);
});

test("discard confirms stopped on archived failed transcription", async t => {
  const f = await fixture(t, async () => { throw Error("timeout"); });
  await f.answer(); await f.connect(); await f.hangup();
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  const { saveCall, getCall } = await import("../src/store.mjs");
  saveCall({ ...getCall(f.id, "grok"), transcription: "failed" });
  assert.equal((await f.stop()).transcription, "stopped");
});

test("discard stops on callback even before a lost create response", async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = await fixture(t, async () => { entered.resolve(); await gate.promise; throw Error("timeout"); });
  await f.answer();
  const connected = f.connect();
  await entered.promise;
  await f.stop();
  await f.request("speech", { TranscriptionEvent: "transcription-started", TranscriptionSid: "GT" + "f".repeat(32) });
  gate.resolve(); await connected;
  const state = f.read();
  await f.hangup();
  assert.deepEqual(f.counts(), [1, 1]);
  assert.equal(state.transcription, "stopped");
});

test("independent track origins and event timestamps share one timeline", async t => {
  const f = await fixture(t);
  await f.answer(); await f.connect();
  const send = (seq, track, text, seconds, start) => f.request("speech", {
    TranscriptionEvent: "transcription-content", TranscriptionSid: "GT" + "f".repeat(32),
    SequenceId: String(seq), Track: track + "_track", Final: "true",
    TranscriptionData: JSON.stringify({ transcript: text }),
    Timestamp: new Date(seconds * 1000).toISOString(),
    TranscriptionProviderData: JSON.stringify({ ProviderConnectTime: new Date(seconds * 1000).toISOString(), ProviderData: { start } }),
  });
  await send(1, "outbound", "answer", 10, 1);
  await send(2, "inbound", "question", 5, 3);
  await send(3, "inbound", "clarification", 9);
  assert.deepEqual(f.read().transcript.map(x => x.text), ["question", "clarification", "answer"]);
  await f.hangup();
});

test("a transcript the owner chose starts once and only eligible assistants can read or discard it", async t => {
  const f = await fixture(t);
  await f.hangup();
  const root = "CA" + "e".repeat(32);
  await f.notes.startForOwner(root);
  assert.deepEqual(f.counts(), [0, 0], "nothing starts before the two people are connected");
  f.notes.attach({ callSid: root, ownerSid: f.id, party: "Caller", direction: "inbound" });
  await Promise.all([f.notes.startForOwner(root), f.notes.startForOwner(root)]);
  assert.deepEqual(f.counts(), [1, 0]);
  await f.speech(1, "outbound", "Friday works.");
  assert.equal(f.notes.read(root, "other"), null);
  assert.equal(f.notes.read(root, undefined), null);
  assert.equal(f.notes.read(root, "grok").transcription, "active");
  f.notes.detach(root);
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  assert.deepEqual(f.notes.read(root, "grok").transcript, [{ speaker: "Caller", text: "Friday works." }]);
  assert.equal(f.notes.read(root, "other"), null);
  // Every listed client can read it, not only the first.
  const { mayReadNote } = await import("../src/store.mjs");
  assert.deepEqual(["a", "b", "c", undefined].map(x => mayReadNote({ placedBy: "a", readers: ["a", "b"] }, x)), [true, true, false, false]);
  await assert.rejects(f.notes.stop(root, "other"));
  assert.equal((await f.notes.stop(root, "grok")).discarded, true);
});

const H = "[number hidden]";
const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(check()); };
const saved = (id) => readdirSync(process.env.CALLWRIGHT_RESULTS_DIR, { recursive: true }).filter(n => n.includes(id))
  .map(n => readFileSync(path.join(process.env.CALLWRIGHT_RESULTS_DIR, n), "utf8")).join("");
const said = (f) => f.read().transcript.map(x => x.text);
// Stands in for the model: keep the numbers whose line holds one of these.
const keeping = (...ok) => async (entries) => new Map(entries.flatMap(e => [0, 1].map(i => [e.key + ":" + i, ok.some(x => e.text.includes(x))])));

test("owner numbers stay hidden until the model clears them, live and in the saved notes", async t => {
  const asked = [], final = Promise.withResolvers();
  const f = await fixture(t, null, { judge: async (entries, options) => { asked.push(options.live); if (!options.live) await final.promise; return keeping("90210", "8842")(entries); } });
  await f.answer(); await f.connect();
  await f.speech(1, "outbound", "Member number and ZIP?");
  await f.speech(2, "inbound", "It's 447", false);
  assert.deepEqual(said(f), ["Member number and ZIP?", `It's ${H}`]);
  f.watch();
  assert.deepEqual(asked, [], "partial speech is not judged");
  await f.speech(3, "inbound", "It's 4471902");
  await f.speech(4, "inbound", "90210");
  await f.speech(5, "outbound", "My direct line is 555-010-8842.");
  assert.deepEqual(said(f), ["Member number and ZIP?", `It's ${H}`, H, "My direct line is 555-010-8842."]);
  assert.deepEqual(asked, [], "a status read sends nothing");
  await until(() => f.watch().transcript[2].text === "90210");
  assert.deepEqual(asked, [true]);
  const wanted = ["Member number and ZIP?", `It's ${H}`, "90210", "My direct line is 555-010-8842."];
  await f.hangup();
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  assert.ok(f.notes.saving());
  assert.equal(f.read().status, "wrapping_up");
  assert.doesNotMatch(saved(f.id), /4471902/);
  final.resolve();
  await until(() => f.read().status === "ended");
  assert.deepEqual(asked, [true, undefined]);
  assert.deepEqual(said(f), wanted);
  assert.equal(f.read().number_check, "done");
  assert.equal(f.notes.saving(), false);
  assert.doesNotMatch(saved(f.id), /4471902/);
});

test("a failing number check is retried, then hides even what the live view had cleared", async t => {
  let calls = 0;
  const f = await fixture(t, null, { retryMs: [1, 1], judge: async (entries, { live }) => {
    if (live) return keeping("90210")(entries);
    calls++;
    throw Error("offline");
  } });
  await f.answer(); await f.connect();
  await f.speech(1, "inbound", "Two of us, 90210");
  await until(() => f.watch().transcript[0].text === "Two of us, 90210");
  await f.speech(2, "outbound", "Case 7712");
  await f.hangup();
  assert.doesNotMatch(saved(f.id), /90210/);
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  await until(() => f.read().status === "ended");
  assert.equal(calls, 3);
  assert.equal(f.read().number_check, "failed");
  assert.deepEqual(said(f), [`${H} of us, ${H}`, "Case 7712"]);
});

test("discard during the final number check leaves no notes", async t => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, null, { judge: async (entries) => { await gate.promise; return keeping("90210")(entries); } });
  await f.answer(); await f.connect();
  await f.speech(1, "inbound", "90210");
  await f.hangup();
  await f.request("speech", { TranscriptionEvent: "transcription-stopped", TranscriptionSid: "GT" + "f".repeat(32) });
  assert.equal((await f.stop()).discarded, true);
  gate.resolve();
  await until(() => !f.notes.saving());
  assert.deepEqual(f.read().transcript, []);
  assert.doesNotMatch(saved(f.id), /90210/);
});
