import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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
async function fixture(t, create) {
  const parent = "CA" + String(++n).padStart(32, "0"), child = "CA" + "d".repeat(32);
  const tid = "GT" + "f".repeat(32);
  const app = Fastify();
  t.after(() => app.close());
  let dial, starts = 0, stops = 0, failStop = false;
  const transcriptions = Object.assign(sid => ({ update: async args => {
    assert.equal(sid, tid);
    assert.deepEqual(args, { status: "stopped" });
    stops++;
    if (failStop) throw Error("offline");
    return { status: "stopped" };
  } }), { async create(args) {
    assert.equal(args.track, "both_tracks");
    starts++;
    return create ? create(tid) : { sid: tid };
  } });
  const calls = Object.assign(id => {
    assert.equal(id, parent);
    return { transcriptions };
  }, { async create(args) { dial = args; return { sid: parent }; } });
  const build = app => createNotetaker({ app, config, getClient: () => ({ calls }), busy: () => false });
  const notes = build(app);
  const start = () => notes.start({ to, from, party: "Cathy", client: "grok" });
  const { call_id: id } = await start();
  assert.equal(dial.to, owner);
  assert.equal(dial.machineDetection, "Enable");
  assert.equal(dial.timeLimit, 600);
  assert.equal(dial.record, false);
  const request = async (step, body = {}, valid = true) => {
    const url = new URL(step, dial.url).href;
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
  return { notes, start, id, request, answer, connect, speech, hangup,
    restart() {
      const fresh = Fastify();
      t.after(() => fresh.close());
      return build(fresh);
    },
    read: () => notes.read(id, "grok"), stop: () => notes.stop(id, "grok"),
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
  assert.equal(listCalls({ client: "other" }).length, 0);
});
