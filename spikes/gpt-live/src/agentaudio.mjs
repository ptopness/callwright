// Agent-only call audio: saves what OUR agent said (GPT-Live's output audio) as a WAV,
// never the other party. Lets us hear what a transcript fragment like "[press button]"
// actually was, without recording anyone who hasn't consented. Off unless
// SPIKE_RECORD_AGENT_AUDIO=1.
//
// Audio is G.711 mu-law, 8 kHz, mono (TWILIO_AUDIO_FORMAT_FOR_GPT_LIVE). The file follows
// wall-clock time from when the media session started: gaps between chunks are padded with
// mu-law silence, so a moment in the call log can be found at the same offset in the file.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const RATE = 8000;              // bytes per second (8-bit mu-law, 8 kHz, mono)
const MULAW_SILENCE = 0xff;
const MAX_BYTES = RATE * 60 * 15;   // 15 min cap, well over the 10 min call limit

export function createAgentRecorder({ startMs }) {
  const chunks = [];
  let bytes = 0;
  return {
    add(base64, now = Date.now()) {
      const buf = Buffer.from(String(base64 || ""), "base64");
      if (!buf.length || bytes >= MAX_BYTES) return;
      const due = Math.floor(((now - startMs) / 1000) * RATE) - buf.length;   // where this chunk would start in real time
      if (due > bytes) {
        const pad = Math.min(due - bytes, MAX_BYTES - bytes);
        chunks.push(Buffer.alloc(pad, MULAW_SILENCE));
        bytes += pad;
      }
      const take = buf.subarray(0, Math.max(0, MAX_BYTES - bytes));
      chunks.push(take);
      bytes += take.length;
    },
    get bytes() { return bytes; },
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

// Writes <dir>/audio/<callSid>.wav; returns what to put on the call record (or null).
export function saveAgentAudio(dir, callSid, recorder) {
  if (!recorder || !recorder.bytes || !callSid) return null;
  const audioDir = path.join(dir, "audio");
  mkdirSync(audioDir, { recursive: true });
  const file = path.join(audioDir, `${callSid}.wav`);
  writeFileSync(file, mulawWav(recorder.audio()));
  return { file: `audio/${callSid}.wav`, seconds: Math.round((recorder.bytes / RATE) * 10) / 10, side: "agent only" };
}
