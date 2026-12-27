// Agent-only audio recording. Pure plus a temp dir; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgentRecorder, mulawWav, saveAgentAudio } from "../src/agentaudio.mjs";

const chunk = (n, byte = 0x10) => Buffer.alloc(n, byte).toString("base64");

test("follows wall-clock time: gaps are padded with mu-law silence", () => {
  const r = createAgentRecorder({ startMs: 0 });
  r.add(chunk(160), 20);          // 20 ms in: 160 bytes = 20 ms, starts at 0
  r.add(chunk(160), 1020);        // 1 s later: pad to 860 bytes, then the chunk
  const a = r.audio();
  assert.equal(a.length, 1020 * 8);
  assert.equal(a[200], 0xff);     // silence in the gap
  assert.equal(a[a.length - 1], 0x10);
});

test("bursts faster than real time are kept in order, not dropped", () => {
  const r = createAgentRecorder({ startMs: 0 });
  r.add(chunk(800), 10); r.add(chunk(800, 0x20), 11);
  assert.equal(r.bytes, 1600);
  assert.equal(r.audio()[1599], 0x20);
});

test("writes a valid mu-law WAV (format 7, 8 kHz mono) only when there's audio", () => {
  const wav = mulawWav(Buffer.alloc(8000, 0xff));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(20), 7);
  assert.equal(wav.readUInt32LE(24), 8000);
  assert.equal(wav.readUInt32LE(54), 8000);
  assert.equal(wav.length, 58 + 8000);

  const dir = mkdtempSync(path.join(tmpdir(), "aa-"));
  assert.equal(saveAgentAudio(dir, "CA1", createAgentRecorder({ startMs: 0 })), null);   // nothing said
  const r = createAgentRecorder({ startMs: 0 });
  r.add(chunk(8000), 1000);
  const meta = saveAgentAudio(dir, "CA1", r);
  assert.deepEqual(meta, { file: "audio/CA1.wav", seconds: 1, side: "agent only" });
  assert.equal(readFileSync(path.join(dir, "audio", "CA1.wav")).length, 58 + 8000);
});

test("records the other side only for the owner's own phone, and only when enabled", async () => {
  const { shouldRecordOtherSide } = await import("../src/agentaudio.mjs");
  const ownerNumber = "+15550001673";
  const on = { enabled: true, ownerNumber };
  assert.equal(shouldRecordOtherSide({ direction: "inbound", callerId: "+15550001673" }, on), true);
  assert.equal(shouldRecordOtherSide({ direction: "outbound", dialTo: "+1 (555) 000-1673" }, on), true);
  assert.equal(shouldRecordOtherSide({ direction: "inbound", callerId: "+14255551313" }, on), false);   // anyone else
  assert.equal(shouldRecordOtherSide({ direction: "outbound", dialTo: "+14254551313" }, on), false);  // a business
  assert.equal(shouldRecordOtherSide({ direction: "inbound", callerId: "anonymous" }, on), false);
  assert.equal(shouldRecordOtherSide({ direction: "inbound", callerId: "+15550001673" }, { enabled: false, ownerNumber }), false);
  assert.equal(shouldRecordOtherSide({ direction: "inbound", callerId: "+15550001673" }, { enabled: true, ownerNumber: null }), false);
});

test("stereo file: agent left, caller right, same clock", async () => {
  const { mulawWavStereo, saveBothSides } = await import("../src/agentaudio.mjs");
  const wav = mulawWavStereo(Buffer.from([1, 2, 3]), Buffer.from([9]));
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(28), 16000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.deepEqual([...wav.subarray(58)], [1, 9, 2, 0xff, 3, 0xff]);
  const dir = mkdtempSync(path.join(tmpdir(), "aa2-"));
  const agent = createAgentRecorder({ startMs: 0 }); agent.add(chunk(8000), 1000);
  const caller = createAgentRecorder({ startMs: 0 }); caller.add(chunk(16000), 2000);
  assert.deepEqual(saveBothSides(dir, "CA2", agent, caller), {
    file: "audio/CA2.both.wav", seconds: 2, channels: "left: agent, right: caller", side: "both (owner test call)",
  });
  assert.equal(saveBothSides(dir, "CA3", agent, null), null);   // not an owner call: nothing written
});

test("marks a recording that ran past the 15 minute cap", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agentaudio-"));
  const r = createAgentRecorder({ startMs: 0 });
  r.add(chunk(160), 20);
  assert.equal(saveAgentAudio(dir, "CAshort", r).truncated, undefined);
  r.add(chunk(160), 16 * 60000);
  const saved = saveAgentAudio(dir, "CAlong", r);
  assert.equal(saved.truncated, true);
  assert.equal(saved.seconds, 900);
});
