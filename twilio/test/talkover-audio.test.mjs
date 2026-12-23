// Language-neutral talk-over from audio timing. Synthetic mu-law chunks; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSegmentTrack, computeOverlaps, createAudioTalkOver } from "../src/talkover-audio.mjs";

const LOUD = 0x10, QUIET = 0xff;            // 0x10 decodes loud; 0xff is mu-law silence
const chunk = (ms, byte) => Buffer.alloc(ms * 8, byte).toString("base64");

test("silent IVR: separate quiet frames, missing media and audio without transcript text", () => {
  const m = createAudioTalkOver({ startMs: 10000, timeline: true });
  for (let t = 20; t <= 5000; t += 20) m.callerChunk(chunk(20, LOUD), 10000 + t);
  m.transcriptDelta(14999);
  m.transcriptDelta(15000);
  for (let t = 5020; t <= 10000; t += 20) m.callerChunk(chunk(20, QUIET), 10000 + t);
  m.agentChunk(chunk(20, LOUD), 22000);
  m.callerChunk(chunk(20, LOUD), 25020);
  m.callerChunk(chunk(20, LOUD), 610020);
  assert.deepEqual(m.result().callerTimeline, [
    { startMs: 0, receivedMs: 5000, nearSilentMs: 0, loudMs: 5000, transcriptDeltas: 1 },
    { startMs: 5000, receivedMs: 5000, nearSilentMs: 5000, loudMs: 0, transcriptDeltas: 1 },
    { startMs: 10000, receivedMs: 0, nearSilentMs: 0, loudMs: 0, transcriptDeltas: 0 },
    { startMs: 15000, receivedMs: 20, nearSilentMs: 0, loudMs: 20, transcriptDeltas: 0 },
  ]);
  assert.equal(createAudioTalkOver({startMs:0}).result().callerTimeline, undefined);
});

test("silent IVR: trailing media loss is visible up to the ten minute cap", () => {
  const m = createAudioTalkOver({ startMs: 1000, timeline: true });
  m.callerChunk(chunk(20, LOUD), 1020);
  const snapshot = m.result(11000).callerTimeline;
  assert.equal(snapshot.length, 2);
  assert.equal(snapshot[1].receivedMs, 0);
  assert.equal(m.result(800000).callerTimeline.length, 120);
  assert.equal(snapshot.length, 2);
});

test("segments merge across short gaps and split on long ones", () => {
  const t = createSegmentTrack({ gapMs: 250 });
  t.add(0, 100, true); t.add(200, 100, true);     // 100 ms gap: same segment
  t.add(700, 100, true);                          // 400 ms gap: new segment
  t.add(900, 100, false);                         // quiet: ignored
  assert.deepEqual(t.segments, [{ start: 0, end: 300 }, { start: 700, end: 800 }]);
});

test("agent starting mid-caller-speech is a talk-over; caller starting mid-agent is a barge-in", () => {
  // 13 Coins opener: caller "…how can I help you" 0-2000 ms; agent "Hi," starts at 1500.
  const r = computeOverlaps([{ start: 1500, end: 2600 }], [{ start: 0, end: 2000 }]);
  assert.equal(r.talkOvers, 1);
  assert.equal(r.talkOverMs, 500);
  assert.equal(r.bargeIns, 0);
  assert.deepEqual(r.events, [{ atMs: 1500, overlapMs: 500 }]);
  const b = computeOverlaps([{ start: 0, end: 3000 }], [{ start: 2000, end: 2600 }]);
  assert.equal(b.talkOvers, 0);
  assert.equal(b.bargeIns, 1);
  // A clean turn (agent starts 300 ms after the caller stops) counts nothing; nor does a 50 ms graze.
  assert.equal(computeOverlaps([{ start: 2300, end: 4000 }], [{ start: 0, end: 2000 }]).talkOvers, 0);
  assert.equal(computeOverlaps([{ start: 1950, end: 4000 }], [{ start: 0, end: 2000 }]).talkOvers, 0);
});

test("agent audio arriving in a burst is placed on Twilio's playback timeline", () => {
  const m = createAudioTalkOver({ startMs: 0 });
  // Caller speaks 0-1000 ms (real time, 20 ms chunks).
  for (let t = 20; t <= 1000; t += 20) m.callerChunk(chunk(20, LOUD), t);
  // At 900 ms GPT-Live sends 600 ms of agent speech at once: it PLAYS 900-1500, overlapping 100 ms.
  m.agentChunk(chunk(600, LOUD), 900);
  // A second 600 ms burst sent at 950 ms queues after the first: plays 1500-2100, after the caller.
  m.agentChunk(chunk(600, LOUD), 950);
  for (let t = 1020; t <= 3000; t += 20) m.callerChunk(chunk(20, QUIET), t);
  const r = m.result();
  assert.equal(r.agentSegments, 1);          // the two bursts play back to back
  assert.equal(r.talkOvers, 0);              // 100 ms overlap is under the 150 ms floor
  assert.equal(r.callerSegments, 1);
  assert.ok(r.callerLevels.p90 > r.callerLevels.p10);
});

test("replays the owner's two test calls (segments from the two-sided recordings)", () => {
  const seg = (a, b) => ({ start: a * 1000, end: b * 1000 });
  // Outbound test: one real agent talk-over at 56.4 s ("Yeah, that's perfect!" over "…good for you").
  const outA = [seg(2.18, 5.34), seg(5.64, 7.42), seg(10.56, 13.3), seg(15.18, 17.1), seg(32.4, 32.68), seg(40.12, 40.36),
    seg(40.7, 42.46), seg(45.92, 46.4), seg(46.68, 49), seg(53.54, 54.72), seg(56.38, 57.24), seg(57.94, 59.12)];
  const outC = [seg(0.64, 0.94), seg(7.54, 9.28), seg(12.18, 13.84), seg(18.74, 20.42), seg(20.7, 21.66), seg(22.08, 22.12),
    seg(30.3, 31.26), seg(34.68, 37.42), seg(37.86, 38.3), seg(43.68, 44.28), seg(50.16, 52.18), seg(53.92, 55.4),
    seg(56, 56.84), seg(61.54, 61.84)];
  const o = computeOverlaps(outA, outC);
  assert.equal(o.talkOvers, 1);
  assert.equal(o.events[0].atMs, 56380);
  assert.equal(o.bargeIns, 2);          // the owner talking over the agent at 12.2 s and 53.9 s
  // Inbound test: the agent's 0.3 s pause inside "…How can I help?" is NOT a talk-over.
  const inA = [seg(2, 2.36), seg(2.7, 4.38), seg(7.1, 8.3), seg(8.62, 9.08), seg(10.48, 11.84), seg(21.64, 24.16),
    seg(25.54, 27.46), seg(27.72, 29.44), seg(31.74, 35.18), seg(36.62, 36.86), seg(37.14, 38.48), seg(38.74, 40.32), seg(43.66, 44.44)];
  const inC = [seg(3.68, 4.72), seg(5.22, 6.04), seg(8.5, 9.34), seg(10.94, 12.04), seg(13.52, 13.54), seg(13.8, 14.62),
    seg(16.88, 17.54), seg(19.44, 20.38), seg(23.32, 24.2), seg(28.78, 30.3), seg(34.28, 35.9), seg(41.58, 42.7)];
  const i = computeOverlaps(inA, inC);
  assert.equal(i.talkOvers, 0);
  assert.ok(i.bargeIns >= 4);           // the owner's deliberate interruptions
});
