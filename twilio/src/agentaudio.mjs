// Agent-only call audio: saves what OUR agent said (GPT-Live's output audio) as a WAV,
// never the other party. Lets us hear what a transcript fragment like "[press button]"
// actually was, without recording anyone who hasn't consented. Off unless
// CALLWRIGHT_RECORD_AGENT_AUDIO=1.
//
// Exception, for testing: with CALLWRIGHT_RECORD_OWNER_CALLS=1, calls with the owner's own phone
// (CALLWRIGHT_HANDOFF_TARGET) also save the caller's side, as a stereo file. The
// provider checks the number; nobody else is ever recorded.
//
// Audio is G.711 mu-law, 8 kHz, mono (TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE). The file follows
// wall-clock time from when the media session started: gaps between chunks are padded with
// mu-law silence, so a moment in the call log can be found at the same offset in the file.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const RATE = 8000;              // bytes per second (8-bit mu-law, 8 kHz, mono)
const MULAW_SILENCE = 0xff;
const MAX_BYTES = RATE * 60 * 15;   // 15 min cap. Calls that connect the owner can run longer: marked truncated

export function createAgentRecorder({ startMs }) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    add(base64, now = Date.now()) {
      const buf = Buffer.from(String(base64 || ""), "base64");
      if (!buf.length) return;
      if (bytes >= MAX_BYTES) { truncated = true; return; }
      const due = Math.floor(((now - startMs) / 1000) * RATE) - buf.length;   // where this chunk would start in real time
      if (due > bytes) {
        const pad = Math.min(due - bytes, MAX_BYTES - bytes);
        chunks.push(Buffer.alloc(pad, MULAW_SILENCE));
        bytes += pad;
      }
      const take = buf.subarray(0, Math.max(0, MAX_BYTES - bytes));
      chunks.push(take);
      bytes += take.length;
      if (take.length < buf.length) truncated = true;
    },
    get bytes() { return bytes; },
    get truncated() { return truncated; },
    audio() { return Buffer.concat(chunks, bytes); },
  };
}

// WAVE file with WAVE_FORMAT_MULAW (7). Non-PCM formats carry a "fact" chunk.
export function mulawWav(audio) {
  const header = Buffer.alloc(58);
  header.write("RIFF", 0);
  header.writeUInt32LE(50 + audio.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(18, 16);        // fmt chunk size
  header.writeUInt16LE(7, 20);         // mu-law
  header.writeUInt16LE(1, 22);         // mono
  header.writeUInt32LE(RATE, 24);      // sample rate
  header.writeUInt32LE(RATE, 28);      // byte rate
  header.writeUInt16LE(1, 32);         // block align
  header.writeUInt16LE(8, 34);         // bits per sample
  header.writeUInt16LE(0, 36);         // extra format bytes
  header.write("fact", 38);
  header.writeUInt32LE(4, 42);
  header.writeUInt32LE(audio.length, 46);   // samples
  header.write("data", 50);
  header.writeUInt32LE(audio.length, 54);
  return Buffer.concat([header, audio]);
}

// Record the other party only when the setting is on AND they are the owner's own phone.
const digits = (n) => String(n || "").replace(/\D/g, "");
export function shouldRecordOtherSide(call, { enabled, ownerNumber = "" }) {
  if (!enabled || !call) return false;
  const other = digits(call.direction === "inbound" ? call.callerId : call.dialTo);
  return other.length >= 7 && digits(ownerNumber) === other;
}

// Two-channel mu-law WAV: left = agent, right = caller, sample-interleaved, same clock.
export function mulawWavStereo(left, right) {
  const n = Math.max(left.length, right.length);
  const data = Buffer.alloc(n * 2, MULAW_SILENCE);
  for (let i = 0; i < n; i++) {
    if (i < left.length) data[2 * i] = left[i];
    if (i < right.length) data[2 * i + 1] = right[i];
  }
  const wav = mulawWav(data);
  wav.writeUInt16LE(2, 22);          // channels
  wav.writeUInt32LE(RATE * 2, 28);   // byte rate
  wav.writeUInt16LE(2, 32);          // block align
  wav.writeUInt32LE(n, 46);          // samples per channel
  return wav;
}

// Owner test calls only: both sides as <dir>/audio/<callSid>.both.wav (agent left, caller right).
export function saveBothSides(dir, callSid, agentRecorder, callerRecorder) {
  if (!callerRecorder || !callerRecorder.bytes || !callSid) return null;
  const audioDir = path.join(dir, "audio");
  mkdirSync(audioDir, { recursive: true });
  const left = agentRecorder?.bytes ? agentRecorder.audio() : Buffer.alloc(0);
  const right = callerRecorder.audio();
  writeFileSync(path.join(audioDir, `${callSid}.both.wav`), mulawWavStereo(left, right));
  const seconds = Math.round((Math.max(left.length, right.length) / RATE) * 10) / 10;
  return { file: `audio/${callSid}.both.wav`, seconds, channels: "left: agent, right: caller", side: "both (owner test call)",
    ...((agentRecorder?.truncated || callerRecorder.truncated) && { truncated: true }) };
}

// Writes <dir>/audio/<callSid>.wav; returns what to put on the call record (or null).
export function saveAgentAudio(dir, callSid, recorder) {
  if (!recorder || !recorder.bytes || !callSid) return null;
  const audioDir = path.join(dir, "audio");
  mkdirSync(audioDir, { recursive: true });
  const file = path.join(audioDir, `${callSid}.wav`);
  writeFileSync(file, mulawWav(recorder.audio()));
  return { file: `audio/${callSid}.wav`, seconds: Math.round((recorder.bytes / RATE) * 10) / 10, side: "agent only",
    ...(recorder.truncated && { truncated: true }) };
}
