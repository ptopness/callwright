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
