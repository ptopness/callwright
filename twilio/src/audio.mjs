// G.711 mu-law helpers for the spike's probes.
// Finding: GPT-Live streams output_audio deltas continuously, including
// silence, so "an audio delta arrived" does not mean "the agent is speaking".
// We decode each chunk and treat it as speech only if it is loud enough.

const MULAW_TO_LINEAR = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  MULAW_TO_LINEAR[i] = sign ? -sample : sample;
}

// Root-mean-square level of a base64 mu-law chunk, in linear 16-bit units.
export function mulawRms(base64) {
  const buf = Buffer.from(String(base64 || ""), "base64");
  if (buf.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const s = MULAW_TO_LINEAR[buf[i]];
    sum += s * s;
  }
  return Math.sqrt(sum / buf.length);
}

// Speech threshold. Digital silence decodes to ~0-8; quiet speech is in the
// hundreds or more. Tunable via CALLWRIGHT_SPEECH_RMS.
export const SPEECH_RMS = Number(process.env.CALLWRIGHT_SPEECH_RMS || 300);

export function isSpeech(base64, threshold = SPEECH_RMS) {
  return mulawRms(base64) >= threshold;
}

function toMulaw(sample) {
  const sign = sample < 0 ? 0x80 : 0;
  const level = Math.min(Math.abs(sample), 32635) + 0x84;
  const exponent = 24 - Math.clz32(level);   // 0 to 7: the position of the highest bit
  return ~(sign | (exponent << 4) | ((level >> (exponent + 3)) & 0x0f)) & 0xff;
}

// Two people talking at once, as one mu-law stream. The first sets the length.
export function mixMulaw(first, second) {
  return first.map((byte, i) => i < second.length ? toMulaw(MULAW_TO_LINEAR[byte] + MULAW_TO_LINEAR[second[i]]) : byte);
}
