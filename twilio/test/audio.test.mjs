import { test } from "node:test";
import assert from "node:assert/strict";
import { mulawRms, isSpeech } from "../src/audio.mjs";

// mu-law 0xFF and 0x7F are the two encodings of (near) zero.
const silence = Buffer.alloc(160, 0xff).toString("base64");

// A 1 kHz-ish square wave at a speech-like level, mu-law encoded by hand:
// 0x20 / 0xA0 decode to roughly +/- 4000.
const loud = Buffer.from(Array.from({ length: 160 }, (_, i) => (i % 8 < 4 ? 0x20 : 0xa0))).toString("base64");

test("mu-law silence decodes to ~0 RMS", () => {
  assert.ok(mulawRms(silence) < 10);
  assert.equal(isSpeech(silence), false);
});

test("loud mu-law audio counts as speech", () => {
  assert.ok(mulawRms(loud) > 1000);
  assert.equal(isSpeech(loud), true);
});

test("empty input is silence", () => {
  assert.equal(mulawRms(""), 0);
});
